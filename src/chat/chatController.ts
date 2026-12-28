import { selectedWorkspace } from '../project/active';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  extractUserMessageText,
  selectActiveBranchMessages,
} from '../api/chatApiHelpers';
import type { LlmProvider } from '../api/provider';
import type { ThreadStore } from '../api/history';
import { ModelRouter } from '../api/modelRouter';
import {
  AssistantMessageContent,
  ChatWorkMode,
  ContextTokensResponse,
  ConversationMessage,
  ConversationSource,
  ConversationSummary,
  NaparnikApiError,
  SendMessageRequest,
  ToolApprovalMode,
  ToolCall,
  ToolContent,
} from '../api/types';
import { TokenManager } from '../auth/tokenManager';
import { getConfig } from '../config';
import {
  getActiveDiagnosticsContextBlock,
  getActiveEditorContextBlock,
  getActiveSelectionContextBlock,
} from '../context/editorContext';
import { DiffPreviewManager } from '../editor/diffPreview';
import { SkillRegistry } from '../skills/skillRegistry';
import { EditRollbackStack, FileModificationTracker } from '../tools/fileTracker';
import { resolveWorkspacePath } from '../tools/pathSafety';
import { ToolExecutionMeta, ToolRegistry } from '../tools/registry';
import { isContainer } from '../unwrapper/engine';
import { privateFile } from '../project/model';
import { beforeEmptyToolCode, shouldAutoContinue } from './autoContinuePolicy';
import { externalWebUrl } from './links';
import {
  ChatStateSnapshot,
  HostToWebviewMessage,
  UiAttachment,
  UiMessage,
  UiSkillSummary,
  UiToolExecution,
  UiWorkmateRuleSummary,
  WebviewToHostMessage,
} from './protocol';
import {
  getDefaultGlobalRulesPath,
  getDefaultWorkspaceRulesPath,
  loadWorkmateRules,
} from './workmateRules';

interface PendingApprovalResolver {
  requestId: string;
  resolve: (decision: { approved: boolean; comment?: string }) => void;
}

export class ChatController {
  private conversations: ConversationSummary[] = [];
  private archivedConversations: ConversationSummary[] = [];
  private isLoadingConversations = false;
  private isLoadingArchived = false;
  private archivedLoaded = false;
  private activeConversationId: string | null = null;
  private activeConversationSource: ConversationSource | undefined = undefined;
  private activeTitle: string | null = null;
  private lastMessageUuid: string | null = null;
  private messages: UiMessage[] = [];
  private isStreaming = false;
  private localConversation = false;
  private changing = false;
  private activeTools?: Promise<ToolContent[]>;
  private toolApprovalMode: ToolApprovalMode = 'changes';
  private chatAutoApproved = false;
  private workMode: ChatWorkMode = 'build';
  private toolProgress: { toolCallId: string; name: string } | null = null;
  private contextTokens: ContextTokensResponse | null = null;
  private error: string | null = null;
  private pendingApproval: ChatStateSnapshot['pendingApproval'] = null;

  private activeAbortController: AbortController | null = null;
  private approvalResolver: PendingApprovalResolver | null = null;
  private hasToken = false;
  private postMessageFn: ((msg: HostToWebviewMessage) => void) | null = null;
  private workmateRules: UiWorkmateRuleSummary[] = [];
  private skills: UiSkillSummary[] = [];
  private lastUserSubmission: { text: string; attachments: UiAttachment[]; allowedTools?: ReadonlySet<string> } | null = null;
  private readonly toolRestrictions = new WeakMap<UiMessage, ReadonlySet<string>>();
  private skillInvoker: ((name: string, extraInput?: string) => Promise<void>) | null = null;

  constructor(
    private readonly client: ModelRouter,
    private readonly tokenManager: TokenManager,
    private readonly toolRegistry: ToolRegistry,
    private readonly diffPreview: DiffPreviewManager,
    private readonly onTurnCompleted?: () => void,
    private readonly extras?: {
      rollbackStack?: EditRollbackStack;
      fileTracker?: FileModificationTracker;
      skillRegistry?: SkillRegistry;
    },
  ) {
    this.toolApprovalMode = getConfig().toolApprovalMode;
    this.tokenManager.onDidChangeToken(async (hasToken) => {
      this.hasToken = hasToken;
      if (!hasToken) {
        this.cancelGeneration();
        this.archivedConversations = [];
        this.archivedLoaded = false;
      }
      await this.refreshConversations();
    });
  }

  public async changeModel(provider: LlmProvider, nextStore?: ThreadStore): Promise<void> {
    this.changing = true;
    const changed = this.client.profile.id !== provider.profile.id ||
      this.client.profile.baseUrl !== provider.profile.baseUrl;
    this.client.stop();
    this.cancelGeneration();
    try {
      // A running local edit may finish after cancellation. Preserve its result before switching stores.
      await this.activeTools;
      await this.client.switchTo(provider, this.activeConversationId, nextStore);
      this.tokenManager.profile = provider.profile;
      this.chatAutoApproved = false;
      this.lastUserSubmission = null;
      this.contextTokens = null;
      this.error = null;
      this.conversations = [];
      this.archivedConversations = [];
      this.archivedLoaded = false;
      this.isLoadingArchived = false;
      this.isLoadingConversations = false;
      if (nextStore) {
        this.startNewConversation();
        this.post({ type: 'projectChanged' });
      } else if (this.activeConversationId && changed) {
        this.localConversation = true;
      }
      this.hasToken = await this.tokenManager.hasToken();
    } finally {
      this.changing = false;
      this.emitState();
    }
    void this.refreshConversations();
  }

  public attachWebview(postMessage: (msg: HostToWebviewMessage) => void): void {
    this.postMessageFn = postMessage;
  }

  public detachWebview(): void {
    this.postMessageFn = null;
  }

  private post(msg: HostToWebviewMessage): void {
    this.postMessageFn?.(msg);
  }

  public setSkillInvoker(fn: (name: string, extraInput?: string) => Promise<void>): void {
    this.skillInvoker = fn;
  }

  public syncConfig(): void {
    this.toolApprovalMode = getConfig().toolApprovalMode;
    this.emitState();
  }

  public async setToolApprovalMode(mode: ToolApprovalMode): Promise<void> {
    this.toolApprovalMode = mode;
    if (mode !== 'auto') {
      this.chatAutoApproved = false;
    }
    try {
      const cfg = vscode.workspace.getConfiguration('mate1c');
      await cfg.update('toolApprovalMode', mode, vscode.ConfigurationTarget.Global);
      await cfg.update('autoApproveAllTools', mode === 'auto', vscode.ConfigurationTarget.Global);
    } catch {
      // Keep in-memory state even if settings update fails
    }
    if (mode === 'auto' && this.pendingApproval && this.workMode !== 'plan') {
      this.resolveToolApproval(this.pendingApproval.requestId, true);
      return;
    }
    this.emitState();
  }

  public setWorkMode(mode: ChatWorkMode): void {
    this.workMode = mode;
    this.emitState();
  }

  private getEffectiveToolMode(): ToolApprovalMode {
    if (this.workMode === 'plan') {
      return 'readonly';
    }
    if (this.chatAutoApproved) {
      return 'auto';
    }
    return this.toolApprovalMode;
  }

  private computeActivityStatus(): string | null {
    if (!this.isStreaming) {
      return null;
    }
    if (this.pendingApproval) {
      return `Ожидает подтверждения: ${this.pendingApproval.name}…`;
    }
    if (this.toolProgress) {
      return `Выполняется серверный инструмент: ${this.toolProgress.name}…`;
    }
    const lastMsg = this.messages[this.messages.length - 1];
    const runningTool = lastMsg?.toolExecutions?.find((t) => t.status === 'running');
    if (runningTool) {
      return `Выполняется инструмент: ${runningTool.name}…`;
    }
    if (lastMsg?.role === 'assistant' && lastMsg.streaming) {
      if (lastMsg.reasoningContent && !lastMsg.content) {
        return 'Размышляет…';
      }
      if (lastMsg.content) {
        return 'Готовит ответ…';
      }
    }
    return 'Думает…';
  }

  public emitState(): void {
    this.post({
      type: 'state',
      state: {
        hasToken: this.hasToken,
        modelLabel: this.client.label,
        nativeModel: this.client.native,
        textOnly: this.client.profile?.tools === false,
        localConversation: this.localConversation,
        conversations: this.conversations,
        archivedConversations: this.archivedConversations,
        isLoadingConversations: this.isLoadingConversations,
        isLoadingArchived: this.isLoadingArchived,
        archivedLoaded: this.archivedLoaded,
        activeConversationId: this.activeConversationId,
        activeTitle: this.activeTitle,
        messages: this.messages,
        isStreaming: this.isStreaming,
        activityStatus: this.computeActivityStatus(),
        toolApprovalMode: this.toolApprovalMode,
        chatAutoApproved: this.chatAutoApproved,
        workMode: this.workMode,
        toolProgress: this.toolProgress,
        contextTokens: this.contextTokens,
        error: this.error,
        workmateRules: this.workmateRules,
        skills: this.skills,
        supportsFeedback: this.client.native && !this.localConversation && this.activeConversationSource !== 'public_v1',
        canRetryError: !this.isStreaming && Boolean(this.error) && this.lastUserSubmission !== null,
        pendingApproval: this.pendingApproval,
      },
    });
  }

  public async refreshWorkspaceMeta(): Promise<void> {
    const workspaceRoot = selectedWorkspace(vscode.workspace.workspaceFolders);
    try {
      const loaded = await loadWorkmateRules(workspaceRoot);
      this.workmateRules = loaded.files.map((f) => ({ scope: f.scope, path: f.path }));
    } catch {
      this.workmateRules = [];
    }
    if (this.extras?.skillRegistry) {
      try {
        const list = await this.extras.skillRegistry.listSkills(workspaceRoot);
        this.skills = list.map((s) => ({
          name: s.name,
          description: s.description,
          source: s.source,
        }));
      } catch {
        this.skills = [];
      }
    }
    this.emitState();
  }

  public async initialize(): Promise<void> {
    this.hasToken = await this.tokenManager.hasToken();
    await this.refreshWorkspaceMeta();
    await this.refreshConversations();
  }

  public async handleWebviewMessage(msg: WebviewToHostMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
        await this.initialize();
        break;
      case 'selectModel':
        await vscode.commands.executeCommand('mate1c.selectModel');
        break;
      case 'setApiKey':
        await vscode.commands.executeCommand('mate1c.setApiKey');
        break;
      case 'newConversation':
        this.startNewConversation();
        break;
      case 'selectConversation':
        await this.loadConversation(msg.uuid);
        break;
      case 'deleteConversation':
        await this.deleteConversation(msg.uuid);
        break;
      case 'requestRenameConversation':
        await this.promptRenameConversation(msg.uuid);
        break;
      case 'renameConversation':
        await this.renameConversation(msg.uuid, msg.title);
        break;
      case 'refreshConversations':
        await this.refreshConversations();
        break;
      case 'loadArchivedConversations':
        await this.loadArchivedConversations();
        break;
      case 'sendMessage':
        await this.sendUserMessage(msg.text, msg.attachments);
        break;
      case 'cancelGeneration':
        this.cancelGeneration();
        break;
      case 'regenerateMessage':
        await this.regenerateMessage(msg.messageId);
        break;
      case 'likeMessage':
        await this.likeMessage(msg.messageId, msg.score);
        break;
      case 'retryLastMessage':
        await this.retryLastMessage();
        break;
      case 'copyMessage':
        await vscode.env.clipboard.writeText(msg.text);
        this.post({ type: 'toast', level: 'info', message: 'Скопировано' });
        break;
      case 'compactConversation':
        await this.compactActiveConversation(msg.instruction);
        break;
      case 'resolveToolApproval':
        if (msg.approved && msg.dontAskInChat && this.approvalResolver?.requestId === msg.requestId) {
          this.chatAutoApproved = true;
        }
        this.resolveToolApproval(msg.requestId, msg.approved, msg.comment);
        break;
      case 'setToolApprovalMode':
        await this.setToolApprovalMode(msg.mode);
        break;
      case 'setWorkMode':
        this.setWorkMode(msg.mode);
        break;
      case 'requestAttachment':
        await this.attachContextFromEditor(msg.kind);
        break;
      case 'attachWorkspaceFile':
        await this.attachWorkspaceFile(msg.path);
        break;
      case 'searchWorkspaceFiles':
        await this.searchWorkspaceFiles(msg.query);
        break;
      case 'openFileLink':
        await this.openFileLink(msg.path, msg.line, msg.endLine);
        break;
      case 'openExternalLink': {
        const url = externalWebUrl(msg.url);
        if (!url) break;
        try {
          if (await vscode.env.openExternal(vscode.Uri.parse(url, true))) break;
        } catch {
          // Keep the conversation open even if no browser is available.
        }
        this.post({ type: 'toast', level: 'error', message: 'Не удалось открыть ссылку в браузере.' });
        break;
      }
      case 'openToolDiff':
        await this.openToolDiff(msg.rollbackId);
        break;
      case 'rollbackToolEdit':
        await this.rollbackToolEdit(msg.rollbackId);
        break;
      case 'openWorkmateRules':
        await this.openWorkmateRules();
        break;
      case 'runSkillFromChat':
        if (this.skillInvoker) {
          await this.skillInvoker(msg.name, msg.extraInput);
        }
        break;
      case 'codeAction':
        await this.handleCodeAction(msg.action, msg.code, msg.language);
        break;
    }
  }

  public startNewConversation(): void {
    this.cancelGeneration();
    this.activeConversationId = null;
    this.lastUserSubmission = null;
    this.localConversation = false;
    this.activeConversationSource = undefined;
    this.activeTitle = null;
    this.lastMessageUuid = null;
    this.chatAutoApproved = false;
    this.messages = [];
    this.contextTokens = null;
    this.error = null;
    this.emitState();
  }

  private resolveConversationSource(uuid: string): ConversationSource | undefined {
    if (this.activeConversationId === uuid && this.activeConversationSource) {
      return this.activeConversationSource;
    }
    const found =
      this.conversations.find((c) => c.uuid === uuid) ??
      this.archivedConversations.find((c) => c.uuid === uuid);
    return found?.source;
  }

  /**
   * Public entry point for editor commands (e.g. Explain Code, Code Review) to open chat and send a prompt.
   */
  public async sendPromptFromCommand(promptText: string, startFresh = false): Promise<void> {
    if (startFresh) {
      this.startNewConversation();
    }
    await this.sendUserMessage(promptText, []);
  }

  /**
   * Executes a rendered SKILL.md prompt in the chat panel, optionally restricting tools to `allowedTools`
   * and showing a concise user-facing label in the chat bubble.
   */
  public async sendSkillPrompt(options: {
    prompt: string;
    displayLabel?: string;
    allowedTools?: string[];
    startFresh?: boolean;
  }): Promise<void> {
    if (options.startFresh) {
      this.startNewConversation();
    }
    await this.sendUserMessage(options.prompt, [], {
      displayTextOverride: options.displayLabel,
      allowedTools: options.allowedTools ? new Set(options.allowedTools.map(name => name.toLowerCase())) : undefined,
    });
  }

  public async refreshConversations(): Promise<void> {
    const selection = this.client.signal;
    const ready = await this.tokenManager.hasToken();
    if (selection?.aborted) return;
    this.hasToken = ready;
    this.isLoadingConversations = true;
    this.emitState();
    try {
      const res = await this.client.listConversations(100, 0, undefined, !ready);
      if (selection?.aborted) return;
      const list = Array.isArray(res)
        ? (res as unknown as ConversationSummary[])
        : Array.isArray(res?.conversations)
          ? res.conversations
          : [];
      this.conversations = list;
    } catch (err) {
      if (!selection?.aborted) this.error = err instanceof Error ? err.message : String(err);
    } finally {
      if (!selection?.aborted) this.isLoadingConversations = false;
    }
    this.emitState();
  }

  public async loadArchivedConversations(): Promise<void> {
    if (!this.client.native) return;
    if (!(await this.tokenManager.hasToken())) {
      return;
    }
    this.isLoadingArchived = true;
    this.emitState();
    try {
      this.archivedConversations = await this.client.listArchivedConversations();
      this.archivedLoaded = true;
    } catch (err) {
      this.post({
        type: 'toast',
        level: 'error',
        message: `Не удалось загрузить архив: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      this.isLoadingArchived = false;
    }
    this.emitState();
  }

  public async loadConversation(uuid: string): Promise<void> {
    if (this.changing) return;
    const selection = this.client.signal;
    this.cancelGeneration();
    this.error = null;
    const knownSource = this.resolveConversationSource(uuid);
    try {
      const details = await this.client.getConversation(uuid, undefined, knownSource);
      if (selection.aborted) return;
      this.localConversation = details.local;
      this.lastUserSubmission = null;
      this.activeConversationId = details.uuid;
      this.activeConversationSource = details.source ?? knownSource;
      this.activeTitle = details.title ?? null;
      this.chatAutoApproved = false;
      const linearMessages = selectActiveBranchMessages(
        details.messages ?? [],
        details.current_branch_uuid,
      );
      this.messages = this.convertHistoryToUiMessages(linearMessages);
      const last = linearMessages[linearMessages.length - 1];
      this.lastMessageUuid = last?.uuid ?? details.current_branch_uuid ?? null;
      this.emitState();
      await this.refreshContextTokens();
    } catch (err) {
      if (selection.aborted) return;
      this.error = err instanceof Error ? err.message : String(err);
      this.emitState();
    }
  }

  public async deleteConversation(uuid: string): Promise<void> {
    const knownSource = this.resolveConversationSource(uuid);
    try {
      const selection = this.client.signal;
      const item = this.conversations.find(c => c.uuid === uuid);
      const local = item?.local || (this.activeConversationId === uuid && this.localConversation);
      const action = await vscode.window.showWarningMessage(
        local ? 'Удалить локальную историю вместе с кодом и результатами инструментов?'
          : 'Удалить диалог с сервера Напарника?',
        { modal: true }, ...(local ? ['Удалить на компьютере'] : []),
        ...(!local || (item?.linked && this.client.native) ? ['Удалить на сервере'] : []),
      );
      if (!action || selection.aborted) return;
      const serverOnly = !!local && action === 'Удалить на сервере';
      if (this.activeConversationId === uuid) this.cancelGeneration();
      await this.client.deleteConversation(uuid, undefined, knownSource, serverOnly);
      if (serverOnly) return this.refreshConversations();
      this.conversations = this.conversations.filter((c) => c.uuid !== uuid);
      this.archivedConversations = this.archivedConversations.filter((c) => c.uuid !== uuid);
      if (this.activeConversationId === uuid) {
        this.startNewConversation();
      } else {
        this.emitState();
      }
      if (item?.linked && this.client.native) await this.refreshConversations();
    } catch (err) {
      this.post({
        type: 'toast',
        level: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  public async promptRenameConversation(uuid: string): Promise<void> {
    const current =
      this.conversations.find((c) => c.uuid === uuid)?.title ??
      (this.activeConversationId === uuid ? this.activeTitle : '') ??
      '';
    const next = await vscode.window.showInputBox({
      title: 'Кент — Переименовать диалог',
      prompt: 'Введите новое название диалога',
      value: current,
      ignoreFocusOut: true,
    });
    if (next && next.trim()) {
      await this.renameConversation(uuid, next.trim());
    }
  }

  public async openWorkmateRules(): Promise<void> {
    const workspaceRoot = selectedWorkspace(vscode.workspace.workspaceFolders);
    const loaded = await loadWorkmateRules(workspaceRoot);

    if (loaded.files.length === 1) {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(loaded.files[0].path));
      await vscode.window.showTextDocument(doc, { preview: false });
      return;
    }

    const items: Array<{ label: string; description: string; targetPath: string; create?: boolean }> =
      loaded.files.map((f) => ({
        label: f.scope === 'workspace' ? 'Правила проекта (WORKMATE.md)' : 'Глобальные правила (WORKMATE.md)',
        description: f.path,
        targetPath: f.path,
      }));

    if (workspaceRoot && !loaded.files.some((f) => f.scope === 'workspace')) {
      items.push({
        label: '+ Создать WORKMATE.md в проекте',
        description: getDefaultWorkspaceRulesPath(workspaceRoot),
        targetPath: getDefaultWorkspaceRulesPath(workspaceRoot),
        create: true,
      });
    }
    if (!loaded.files.some((f) => f.scope === 'global')) {
      items.push({
        label: '+ Создать глобальный ~/.mate/WORKMATE.md',
        description: getDefaultGlobalRulesPath(),
        targetPath: getDefaultGlobalRulesPath(),
        create: true,
      });
    }

    const picked = await vscode.window.showQuickPick(items, {
      title: 'Кент — Правила WORKMATE.md',
      placeHolder: 'Выберите существующий файл правил или создайте новый',
    });
    if (!picked) {
      return;
    }

    if (picked.create) {
      await fs.mkdir(path.dirname(picked.targetPath), { recursive: true });
      const template = [
        '# Правила Кента (WORKMATE.md)',
        '',
        'Эти правила автоматически передаются ассистенту в начале каждого нового диалога.',
        '',
        '- Язык кода: 1С (BSL), соблюдай стандарты разработки 1С и БСП.',
        '- Не используй запросы в циклах, указывай директивы компиляции (`&НаСервере`, `&НаКлиенте`).',
        '- Перед крупными правками кратко описывай план изменений.',
        '',
      ].join('\n');
      await fs.writeFile(picked.targetPath, template, 'utf8');
      await this.refreshWorkspaceMeta();
    }

    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(picked.targetPath));
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  public async addSelectionToChat(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage('Откройте файл в редакторе, чтобы добавить код в чат.');
      return;
    }
    const kind = editor.selection.isEmpty ? 'file' : 'selection';
    await this.attachContextFromEditor(kind);
  }

  public async addFilesToChat(uris: vscode.Uri[]): Promise<void> {
    const workspaceRoot = selectedWorkspace(vscode.workspace.workspaceFolders);
    if (!workspaceRoot || uris.length === 0) {
      return;
    }

    const collected: string[] = [];
    const collect = async (fullPath: string, depth: number): Promise<void> => {
      if (privateFile(fullPath)) return;
      if (collected.length >= 10 || depth > 3) {
        return;
      }
      try {
        const stat = await fs.stat(fullPath);
        if (stat.isDirectory()) {
          const entries = await fs.readdir(fullPath, { withFileTypes: true });
          for (const entry of entries) {
            if (collected.length >= 10) {
              break;
            }
            if (entry.name === '.git' || entry.name === 'node_modules') {
              continue;
            }
            await collect(path.join(fullPath, entry.name), depth + 1);
          }
        } else if (stat.size <= 512 * 1024 || isContainer(fullPath)) {
          const rel = path.relative(workspaceRoot, fullPath).replace(/\\/g, '/');
          if (!rel.startsWith('..') && !path.isAbsolute(rel) && !collected.includes(rel)) {
            collected.push(rel);
          }
        }
      } catch {
        // skip unreadable
      }
    };

    for (const uri of uris) {
      if (uri.scheme === 'file') {
        await collect(uri.fsPath, 0);
      }
    }

    for (const relPath of collected) {
      await this.attachWorkspaceFile(relPath);
    }
  }

  public async regenerateMessage(messageId: string): Promise<void> {
    if (!this.activeConversationId || this.isStreaming) {
      return;
    }
    const idx = this.messages.findIndex((m) => m.id === messageId && m.role === 'assistant');
    if (idx < 0) {
      return;
    }
    const target = this.messages[idx];
    const allowedTools = this.toolRestrictions.get(target);
    const parentUuid = target.parentUuid;
    if (!parentUuid) {
      this.post({
        type: 'toast',
        level: 'error',
        message: 'Невозможно перегенерировать ответ: отсутствует ссылка на исходное сообщение.',
      });
      return;
    }

    if (this.localConversation || !this.client.native || this.activeConversationSource === 'public_v1') {
      this.post({
        type: 'toast',
        level: 'info',
        message: 'Перегенерация «Заново» доступна для диалогов 1C:EDT / chat_api.',
      });
      return;
    }

    this.error = null;
    this.isStreaming = true;
    this.activeAbortController = new AbortController();
    const signal = this.activeAbortController.signal;

    // Trim the regenerated message and everything after it, mirroring EDT branching
    this.messages = this.messages.slice(0, idx);
    this.lastMessageUuid = parentUuid;
    this.emitState();

    try {
      await this.runChatTurn(
        this.activeConversationId,
        {
          parent_uuid: parentUuid,
          regenerate: true,
        },
        signal,
        allowedTools,
      );

      signal.throwIfAborted();
      await this.refreshContextTokens();
      this.onTurnCompleted?.();
    } catch (err) {
      if (!signal.aborted) {
        this.error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (this.activeAbortController?.signal !== signal) return;
      this.isStreaming = false;
      this.toolProgress = null;
      this.activeAbortController = null;
      for (const m of this.messages) {
        m.streaming = false;
      }
      this.emitState();
    }
  }

  public async likeMessage(messageId: string, score: 1 | -1 | 0): Promise<void> {
    if (!this.activeConversationId || this.localConversation || !this.client.native || this.activeConversationSource === 'public_v1') {
      return;
    }
    const msg = this.messages.find((m) => m.id === messageId && m.role === 'assistant');
    if (!msg) {
      return;
    }
    const prev = msg.like;
    msg.like = score === 1 ? true : score === -1 ? false : null;
    this.emitState();
    try {
      await this.client.likeMessage(this.activeConversationId, messageId, score);
    } catch (err) {
      msg.like = prev;
      this.emitState();
      this.post({
        type: 'toast',
        level: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  public async retryLastMessage(): Promise<void> {
    if (!this.lastUserSubmission || this.isStreaming) {
      return;
    }
    await this.sendUserMessage(
      this.lastUserSubmission.text,
      this.lastUserSubmission.attachments,
      { skipRememberRetry: true, allowedTools: this.lastUserSubmission.allowedTools },
    );
  }

  public async renameConversation(uuid: string, title: string): Promise<void> {
    const trimmed = title.trim();
    if (!trimmed) {
      return;
    }
    const knownSource = this.resolveConversationSource(uuid);
    try {
      const res = await this.client.updateTitle(uuid, trimmed, undefined, knownSource);
      if (this.activeConversationId === uuid) {
        this.activeTitle = res.title;
      }
      const item =
        this.conversations.find((c) => c.uuid === uuid) ??
        this.archivedConversations.find((c) => c.uuid === uuid);
      if (item) {
        item.title = res.title;
      }
      this.emitState();
    } catch (err) {
      this.post({
        type: 'toast',
        level: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  public async compactActiveConversation(instruction?: string): Promise<void> {
    if (!this.activeConversationId || this.isStreaming) {
      return;
    }
    try {
      if (this.localConversation) {
        const selection = this.client.signal;
        const id = this.activeConversationId;
        instruction = await vscode.window.showInputBox({
          title: 'Сводка заменит прежний контекст в запросах. Исходная переписка сохранится.',
          prompt: this.client.native ? 'Введите краткую сводку вручную' :
            'Введите сводку или оставьте поле пустым, чтобы её подготовила выбранная модель',
          validateInput: value => this.client.native && !value.trim() ? 'Введите сводку' : undefined,
        });
        if (selection.aborted || instruction === undefined || id !== this.activeConversationId || this.isStreaming) return;
      }
      const res = await this.client.compactConversation(
        this.activeConversationId,
        {
          instruction: instruction?.trim() || '',
        },
        undefined,
        this.activeConversationSource,
      );
      await this.refreshContextTokens();
      this.post({
        type: 'toast',
        level: 'info',
        message:
          res.result?.status === 'compact_finished'
            ? 'Контекст диалога успешно сжат.'
            : 'Сжатие контекста выполнено с ограничениями (compact_limited).',
      });
    } catch (err) {
      this.post({
        type: 'toast',
        level: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  public cancelGeneration(): void {
    if (this.approvalResolver) {
      this.approvalResolver.resolve({ approved: false, comment: 'Операция отменена пользователем.' });
      this.approvalResolver = null;
      this.pendingApproval = null;
    }
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
    if (this.isStreaming) {
      this.isStreaming = false;
      this.toolProgress = null;
      for (const m of this.messages) {
        m.streaming = false;
      }
      this.emitState();
    }
  }

  private resolveToolApproval(requestId: string, approved: boolean, comment?: string): void {
    if (this.approvalResolver && this.approvalResolver.requestId === requestId) {
      const resolver = this.approvalResolver;
      this.approvalResolver = null;
      this.pendingApproval = null;
      this.emitState();
      resolver.resolve({ approved, comment });
    }
  }

  private async requestUserApproval(
    call: ToolCall,
    isServerTool: boolean,
  ): Promise<{ approved: boolean; comment?: string }> {
    const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    this.pendingApproval = {
      requestId,
      toolCallId: call.id,
      name: call.function.name,
      arguments: call.function.arguments,
      isServerTool,
    };
    return new Promise((resolve) => {
      this.approvalResolver = { requestId, resolve };
      this.emitState();
    });
  }

  private async sendUserMessage(
    text: string,
    attachments: UiAttachment[],
    options?: {
      displayTextOverride?: string;
      allowedTools?: ReadonlySet<string>;
      skipRememberRetry?: boolean;
    },
  ): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) {
      return;
    }
    if (this.isStreaming || this.changing) return;
    const selection = this.client.signal;
    const ready = await this.tokenManager.hasToken();
    if (selection?.aborted || this.isStreaming || this.changing) return;
    if (!ready) {
      this.hasToken = false;
      this.error = 'Сначала задайте API-ключ выбранного подключения.';
      this.emitState();
      return;
    }

    const cfg = getConfig();
    const workspaceRoot = selectedWorkspace(vscode.workspace.workspaceFolders);
    this.error = null;
    this.isStreaming = true;
    this.activeAbortController = new AbortController();
    const signal = this.activeAbortController.signal;

    if (!options?.skipRememberRetry) {
      this.lastUserSubmission = { text: trimmed, attachments: [...attachments], allowedTools: options?.allowedTools };
    }

    const attachmentBlocks = attachments.map((a) => a.content).join('\n\n');
    let fullPrompt = attachmentBlocks ? `${attachmentBlocks}\n\n${trimmed}` : trimmed;

    const displayUserText =
      options?.displayTextOverride ??
      (attachments.length > 0
        ? `${attachments.map((a) => `[${a.label}]`).join(' ')}\n\n${trimmed}`
        : trimmed);

    const isFirstMessage = this.activeConversationId === null;

    if (isFirstMessage) {
      try {
        const loadedRules = await loadWorkmateRules(workspaceRoot);
        this.workmateRules = loadedRules.files.map((f) => ({ scope: f.scope, path: f.path }));
        if (loadedRules.combinedPromptBlock) {
          fullPrompt = `${loadedRules.combinedPromptBlock}\n\n${fullPrompt}`;
        }
      } catch {
        // Ignore rule read failures
      }
    }

    if (signal.aborted) return;
    this.messages.push({
      id: `local-user-${Date.now()}`,
      role: 'user',
      content: displayUserText,
    });
    this.emitState();

    try {
      if (!this.activeConversationId) {
        const created = await this.client.createConversation(
          {
            ui_language: cfg.uiLanguage,
            programming_language: cfg.programmingLanguage,
            script_language: cfg.scriptLanguage,
            title: null,
          },
          signal,
        );
        signal.throwIfAborted();
        this.localConversation = !this.client.native;
        this.activeConversationId = created.uuid;
        this.activeConversationSource = created.source;
        this.lastMessageUuid = null;
      }

      await this.runChatTurn(this.activeConversationId, {
        parent_uuid: this.lastMessageUuid,
        role: 'user',
        content: fullPrompt,
        displayText: displayUserText,
      }, signal, options?.allowedTools);

      signal.throwIfAborted();
      if (isFirstMessage && this.activeConversationId && !this.activeTitle) {
        void this.tryGenerateTitle(this.activeConversationId);
      }
      await this.refreshContextTokens();
      await this.refreshConversations();
      this.onTurnCompleted?.();
    } catch (err) {
      if (signal.aborted) {
        // User cancelled cleanly
      } else {
        this.error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (this.activeAbortController?.signal !== signal) return;
      this.isStreaming = false;
      this.toolProgress = null;
      this.activeAbortController = null;
      for (const m of this.messages) {
        m.streaming = false;
      }
      this.emitState();
    }
  }

  private async runChatTurn(
    conversationUuid: string,
    initial: SendMessageRequest,
    signal: AbortSignal,
    allowedTools?: ReadonlySet<string>,
  ): Promise<void> {
    const cfg = getConfig();
    const definitions = cfg.enableTools && this.client.profile?.tools !== false
      ? this.toolRegistry.getClientToolDefinitions(allowedTools)
      : [];
    const tools = definitions.length ? definitions : undefined;
    let request = initial.regenerate ? initial : { ...initial, tools, mode: this.workMode };
    let autoContinues = 0;
    let toolRounds = 0;

    while (!signal.aborted) {
      const reply = await this.consumeStream(conversationUuid, request, signal, allowedTools);
      if (!reply || signal.aborted) return;
      if (reply.toolCalls?.length) {
        if (toolRounds >= 15) return;
        toolRounds += 1;
        const results = await this.executeToolCalls(reply.toolCalls, signal, allowedTools);
        request = { parent_uuid: this.lastMessageUuid, role: 'tool', content: results };
        continue;
      }

      const emptyBlock = beforeEmptyToolCode(reply.content) !== undefined;
      const retry = shouldAutoContinue(reply.content, false, autoContinues, cfg.maxAutoContinues);
      const available = tools && getConfig().enableTools;
      if (!retry || (emptyBlock && !available)) {
        if (emptyBlock) {
          // Retrying the original submission could repeat a write from an earlier tool round.
          this.lastUserSubmission = null;
          this.error = 'Модель вернула пустой блок tool_code. ' +
            (available
              ? 'Проверьте предыдущие действия и укажите следующий шаг в чате.'
              : 'В этом запросе инструменты Кента недоступны. Проверьте настройки модели и чата.');
        }
        return;
      }

      autoContinues += 1;
      toolRounds = 0;
      request = {
        parent_uuid: this.lastMessageUuid,
        role: 'user',
        content: emptyBlock
          ? 'В прошлом ответе был пустой блок tool_code. Вызов инструмента не поступил. ' +
            'Продолжи с первого невыполненного шага в рамках запроса пользователя. ' +
            'Учитывай результаты предыдущих вызовов и отказы пользователя. ' +
            'Используй структурированный вызов доступного инструмента (tool_calls) без текстовых тегов. ' +
            'Если не хватает данных, задай вопрос. Если вызов недоступен, объясни причину остановки.' +
            (this.getEffectiveToolMode() === 'readonly' ? ' Разрешено только чтение.' : '')
          : 'Продолжай выполнение задачи. Если нужен инструмент — вызови его.',
        tools: available ? tools : undefined,
        mode: this.workMode,
      };
    }
  }

  private async consumeStream(
    conversationUuid: string,
    request: SendMessageRequest,
    signal: AbortSignal,
    allowedTools?: ReadonlySet<string>,
  ): Promise<UiMessage | undefined> {
    let finalReply: UiMessage | undefined;
    const streamingByUuid = new Map<string, UiMessage>();

    for await (const event of this.client.streamMessage(
      conversationUuid,
      request,
      signal,
    )) {
      signal.throwIfAborted();
      if (event.type === 'echo') {
        if (event.uuid) {
          this.lastMessageUuid = event.uuid;
        }
        continue;
      }

      if (event.type === 'tool_progress') {
        this.toolProgress = { toolCallId: event.toolCallId, name: event.name };
        this.emitState();
        continue;
      }

      if (event.type === 'tool_result') {
        if (event.uuid) {
          this.lastMessageUuid = event.uuid;
        }
        this.toolProgress = null;
        this.attachToolResultToLastAssistant(event.toolContent);
        this.emitState();
        continue;
      }

      if (event.type === 'assistant_delta') {
        this.toolProgress = null;
        let msg = streamingByUuid.get(event.uuid);
        if (!msg) {
          msg = {
            id: event.uuid || `stream-${Date.now()}`,
            role: 'assistant',
            content: '',
            modelLabel: this.client.label,
            reasoningContent: '',
            streaming: true,
          };
          streamingByUuid.set(event.uuid, msg);
          this.messages.push(msg);
        }
        msg.content = event.content;
        msg.reasoningContent = event.reasoningContent;
        if (event.toolCalls.length > 0) {
          msg.toolCalls = event.toolCalls;
        }
        this.emitState();
        continue;
      }

      if (event.type === 'assistant_final') {
        this.toolProgress = null;
        if (event.uuid) {
          this.lastMessageUuid = event.uuid;
        }
        let msg = streamingByUuid.get(event.uuid);
        if (!msg) {
          // Sometimes final arrives with a real uuid while delta used an anonymous key
          const lastMsg = this.messages[this.messages.length - 1];
          if (lastMsg && lastMsg.role === 'assistant' && lastMsg.streaming) {
            msg = lastMsg;
          } else {
            msg = {
              id: event.uuid || `final-${Date.now()}`,
              role: 'assistant',
              content: '',
              streaming: false,
            };
            this.messages.push(msg);
          }
        }
        if (allowedTools) this.toolRestrictions.set(msg, allowedTools);
        msg.modelLabel = this.client.label;
        msg.id = event.uuid || msg.id;
        msg.parentUuid = event.parentUuid ?? msg.parentUuid;
        msg.content = event.content;
        msg.reasoningContent = event.reasoningContent || undefined;
        msg.toolCalls = event.toolCalls.length > 0 ? event.toolCalls : undefined;
        msg.streaming = false;

        if (event.toolCalls.length > 0) {
          msg.toolExecutions = event.toolCalls.map((tc) => ({
            toolCallId: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments,
            isServerTool: this.client.native && !this.toolRegistry.has(tc.function.name),
            status: 'pending_approval',
          }));
        }
        finalReply = msg;

        this.emitState();
      }
    }

    return finalReply;
  }

  private async executeToolCalls(
    calls: ToolCall[], signal: AbortSignal, allowedTools?: ReadonlySet<string>,
  ): Promise<ToolContent[]> {
    const id = this.activeConversationId;
    const task = this.runTools(calls, signal, allowedTools).then(async results => {
      if (signal.aborted && id) await this.client.rememberResults(id, results);
      return results;
    });
    this.activeTools = task;
    try { return await task; }
    finally { if (this.activeTools === task) this.activeTools = undefined; }
  }

  private async runTools(
    calls: ToolCall[],
    signal: AbortSignal,
    allowedTools?: ReadonlySet<string>,
  ): Promise<ToolContent[]> {
    const workspaceRoot = selectedWorkspace(vscode.workspace.workspaceFolders);
    const results: ToolContent[] = [];

    for (const call of calls) {
      if (signal.aborted) {
        results.push({
          tool_call_id: call.id,
          status: 'ignored',
          content: null,
        });
        continue;
      }

      const mode = this.getEffectiveToolMode();
      const isClientTool = this.toolRegistry.has(call.function.name);

      if (this.client.native === false && (!isClientTool || !this.client.profile.tools)) {
        const reason = 'Инструмент недоступен для этого подключения.';
        this.updateToolExecutionStatus(call.id, 'rejected', reason);
        results.push({ tool_call_id: call.id, status: 'rejected', content: reason });
        continue;
      }
      if (!isClientTool) {
        if (mode === 'readonly') {
          const reason =
            this.workMode === 'plan'
              ? 'В режиме «Планирование» разрешено только чтение.'
              : 'В режиме «Разрешать только чтение» вызов серверных инструментов отключён.';
          this.updateToolExecutionStatus(call.id, 'rejected', reason);
          results.push({
            tool_call_id: call.id,
            status: 'rejected',
            content: reason,
          });
          continue;
        }
        if (mode === 'auto') {
          this.updateToolExecutionStatus(
            call.id,
            'accepted',
            'Выполнено автоматически (режим «Не спрашивать»)',
          );
          this.lastUserSubmission = null;
          results.push({
            tool_call_id: call.id,
            status: 'accepted',
            content: null,
          });
          continue;
        }
        // Server tool (MCP / system) — requires user confirmation: accepted | rejected
        this.updateToolExecutionStatus(call.id, 'pending_approval');
        const decision = await this.requestUserApproval(call, true);
        if (decision.approved) {
          this.updateToolExecutionStatus(call.id, 'accepted', 'Одобрено для выполнения на сервере');
          this.lastUserSubmission = null;
          results.push({
            tool_call_id: call.id,
            status: 'accepted',
            content: null,
          });
        } else {
          this.updateToolExecutionStatus(call.id, 'rejected', decision.comment ?? 'Отклонено');
          results.push({
            tool_call_id: call.id,
            status: 'rejected',
            content: decision.comment?.trim() || null,
          });
        }
        continue;
      }

      if (!getConfig().enableTools || (allowedTools && !allowedTools.has(call.function.name.toLowerCase()))) {
        const reason = 'Вызов инструмента отключён настройками или ограничениями навыка.';
        this.updateToolExecutionStatus(call.id, 'rejected', reason);
        results.push({ tool_call_id: call.id, status: 'rejected', content: reason });
        continue;
      }
      const isReadOnly = this.toolRegistry.isCallReadOnly(call);
      const isSelfConfirming = this.toolRegistry.isSelfConfirming(call.function.name);

      if (mode === 'readonly' && !isReadOnly) {
        const reason =
          this.workMode === 'plan'
            ? 'В режиме «Планирование» разрешено только чтение. Изменяющие действия заблокированы.'
            : 'В режиме «Разрешать только чтение» изменяющие действия заблокированы.';
        this.updateToolExecutionStatus(call.id, 'rejected', reason);
        results.push({
          tool_call_id: call.id,
          status: 'rejected',
          content: reason,
        });
        continue;
      }

      const needsConfirmation =
        mode === 'confirm' || (mode === 'changes' && !isReadOnly);

      if (needsConfirmation && !isSelfConfirming) {
        this.updateToolExecutionStatus(call.id, 'pending_approval');
        const decision = await this.requestUserApproval(call, false);
        const blocked = !getConfig().enableTools || (this.getEffectiveToolMode() === 'readonly' && !isReadOnly);
        if (!decision.approved || blocked || signal.aborted) {
          const reason = blocked ? 'Вызов запрещён текущим режимом.' : decision.comment?.trim();
          this.updateToolExecutionStatus(call.id, 'rejected', reason || 'Отклонено');
          results.push({
            tool_call_id: call.id,
            status: 'rejected',
            content: reason || null,
          });
          continue;
        }
      }

      if (!isReadOnly) this.lastUserSubmission = null;
      this.updateToolExecutionStatus(call.id, 'running');
      const { toolContent, meta } = await this.toolRegistry.executeToolCallWithMeta(call, {
        workspaceRoot,
        signal,
        autoApprove: mode === 'auto',
      });
      this.updateToolExecutionStatus(
        call.id,
        toolContent.status,
        toolContent.content ?? undefined,
        meta,
      );
      results.push(toolContent);
    }

    return results;
  }

  private updateToolExecutionStatus(
    toolCallId: string,
    status: UiToolExecution['status'],
    result?: string | null,
    meta?: ToolExecutionMeta,
  ): void {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const execs = this.messages[i].toolExecutions;
      if (!execs) {
        continue;
      }
      const target = execs.find((e) => e.toolCallId === toolCallId);
      if (target) {
        target.status = status;
        if (result !== undefined) {
          target.result = result;
        }
        if (meta) {
          target.filePath = meta.filePath;
          target.startLine = meta.startLine;
          target.endLine = meta.endLine;
          target.rollbackId = meta.rollbackId;
          target.hasDiff = meta.hasDiff;
        }
        this.emitState();
        return;
      }
    }
  }

  private attachToolResultToLastAssistant(toolContent: ToolContent): void {
    this.updateToolExecutionStatus(
      toolContent.tool_call_id,
      toolContent.status,
      toolContent.content ?? null,
    );
  }

  private async tryGenerateTitle(conversationUuid: string): Promise<void> {
    try {
      const res = await this.client.generateTitle(
        conversationUuid,
        undefined,
        this.resolveConversationSource(conversationUuid),
      );
      if (this.activeConversationId === conversationUuid) {
        this.activeTitle = res.title;
      }
      const item = this.conversations.find((c) => c.uuid === conversationUuid);
      if (item) {
        item.title = res.title;
      }
      this.emitState();
    } catch (err) {
      if (err instanceof NaparnikApiError && err.errorType === 'insufficient_context') {
        return;
      }
    }
  }

  private async refreshContextTokens(): Promise<void> {
    if (!this.activeConversationId || !this.client.native || this.localConversation) {
      this.contextTokens = null;
      return;
    }
    try {
      this.contextTokens = await this.client.getContextTokens(
        this.activeConversationId,
        'latest',
        undefined,
        this.activeConversationSource,
      );
      this.emitState();
    } catch {
      // Ignore transient errors
    }
  }

  private convertHistoryToUiMessages(rawMessages: ConversationMessage[]): UiMessage[] {
    const result: UiMessage[] = [];
    const execByToolCallId = new Map<string, UiToolExecution>();

    for (const m of rawMessages) {
      if (m.role === 'user') {
        const rawText = extractUserMessageText(m.content);
        const cleanedText = rawText
          .replace(/<!-- WORKMATE_RULES -->[\s\S]*?<!-- \/WORKMATE_RULES -->\s*/g, '')
          .trim();
        result.push({
          id: m.uuid,
          parentUuid: m.parent_uuid,
          role: 'user',
          content: m.displayText ?? (cleanedText || rawText),
        });
      } else if (m.role === 'assistant') {
        const contentObj =
          typeof m.content === 'object' && m.content !== null
            ? (m.content as AssistantMessageContent)
            : { content: typeof m.content === 'string' ? m.content : '' };

        const toolCalls = Array.isArray(contentObj.tool_calls) ? contentObj.tool_calls : undefined;
        const toolExecutions: UiToolExecution[] | undefined = toolCalls?.map((tc) => {
          const exec: UiToolExecution = {
            toolCallId: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments,
            isServerTool: this.client.native && !this.toolRegistry.has(tc.function.name),
            status: 'ok',
          };
          execByToolCallId.set(tc.id, exec);
          return exec;
        });

        const likeFeedback = (m.feedbacks ?? []).find((f) => f.type === 'like');
        const likeVal =
          likeFeedback?.content?.score === 1
            ? true
            : likeFeedback?.content?.score === -1
              ? false
              : undefined;

        result.push({
          id: m.uuid,
          parentUuid: m.parent_uuid,
          role: 'assistant',
          modelLabel: m.modelLabel,
          content: contentObj.content ?? '',
          reasoningContent: contentObj.reasoning_content ?? undefined,
          toolCalls,
          toolExecutions,
          like: likeVal,
        });
      } else if (m.role === 'tool') {
        const toolItems: ToolContent[] = Array.isArray(m.content)
          ? (m.content as ToolContent[])
          : m.content && typeof m.content === 'object'
            ? [m.content as ToolContent]
            : [];
        for (const item of toolItems) {
          const exec = execByToolCallId.get(item.tool_call_id);
          if (exec) {
            exec.status = item.status;
            exec.result = item.content ?? null;
          }
        }
      }
    }

    return result;
  }

  private async attachContextFromEditor(kind: 'file' | 'selection' | 'diagnostics'): Promise<void> {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (uri && privateFile(uri.fsPath)) return;
    if (kind !== 'diagnostics' && uri?.scheme === 'file' && isContainer(uri.fsPath)) {
      await this.addFilesToChat([uri]);
      return;
    }
    let content: string | undefined;
    let label = '';

    if (kind === 'file') {
      content = getActiveEditorContextBlock();
      const editor = vscode.window.activeTextEditor;
      label = editor ? `Файл: ${path.basename(editor.document.fileName)}` : 'Текущий файл';
    } else if (kind === 'selection') {
      content = getActiveSelectionContextBlock();
      label = 'Выделение';
    } else {
      content = getActiveDiagnosticsContextBlock();
      label = 'Диагностики';
    }

    if (!content) {
      const msgMap = {
        file: 'Нет открытого файла в редакторе.',
        selection: 'В редакторе ничего не выделено.',
        diagnostics: 'Ошибок и предупреждений не найдено.',
      };
      this.post({ type: 'toast', level: 'info', message: msgMap[kind] });
      return;
    }

    this.post({
      type: 'attachmentAdded',
      attachment: {
        id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        label,
        kind,
        content,
      },
    });
  }

  private async attachWorkspaceFile(relPath: string): Promise<void> {
    const workspaceRoot = selectedWorkspace(vscode.workspace.workspaceFolders);
    if (!workspaceRoot) {
      return;
    }
    try {
      const fullPath = resolveWorkspacePath(workspaceRoot, relPath);
      const container = isContainer(fullPath);
      let raw: string;
      if (container) {
        const result = await this.toolRegistry.executeReadOnlyDirect(
          'cf_read', { path: relPath, action: 'info' }, { workspaceRoot },
        );
        if (result.status !== 'ok') throw new Error(result.content);
        raw = result.content;
      } else {
        raw = await fs.readFile(fullPath, 'utf8');
      }
      const truncated = raw.length > 16000 ? `${raw.slice(0, 16000)}\n// ... (файл обрезан)` : raw;
      const ext = path.extname(relPath).replace('.', '') || 'bsl';
      this.post({
        type: 'attachmentAdded',
        attachment: {
          id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          label: container ? `Сводка · ${relPath}` : `@${relPath}`,
          kind: 'file',
          content: container
            ? `Сводка Развертки по файлу \`${relPath}\`\n\`\`\`text\n${truncated}\n\`\`\``
            : `Файл \`${relPath}\`:\n\`\`\`${ext}\n${truncated}\n\`\`\``,
        },
      });
    } catch (err) {
      this.post({
        type: 'toast',
        level: 'error',
        message: `Не удалось прочитать файл: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  private async searchWorkspaceFiles(query: string): Promise<void> {
    const pattern = query.trim() ? `**/*${query.trim()}*` : '**/*.{bsl,os,xml,mdo,cf,cfe,epf,md,json,ts,js}';
    const root = selectedWorkspace(vscode.workspace.workspaceFolders);
    if (!root) return;
    const uris = await vscode.workspace.findFiles(
      new vscode.RelativePattern(root, pattern),
      '**/{node_modules,.git,.kent,dist,out}/**',
      25,
    );
    const files = uris.filter(u=>!privateFile(u.fsPath))
      .map((u) => vscode.workspace.asRelativePath(u, false).replace(/\\/g, '/'))
      .sort((a, b) => a.localeCompare(b, 'ru'));
    this.post({ type: 'workspaceFiles', files });
  }

  private async openFileLink(
    rawPath: string,
    line?: number,
    endLine?: number,
  ): Promise<void> {
    const workspaceRoot = selectedWorkspace(vscode.workspace.workspaceFolders);
    if (!workspaceRoot) {
      return;
    }
    try {
      const fullPath = resolveWorkspacePath(workspaceRoot, rawPath);
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(fullPath));
      const editor = await vscode.window.showTextDocument(doc, { preview: false });
      if (line && line > 0) {
        const startIdx = Math.min(Math.max(0, line - 1), Math.max(0, doc.lineCount - 1));
        const endIdx =
          endLine && endLine >= line
            ? Math.min(endLine - 1, Math.max(0, doc.lineCount - 1))
            : startIdx;
        const range = new vscode.Range(
          new vscode.Position(startIdx, 0),
          new vscode.Position(endIdx, doc.lineAt(endIdx).text.length),
        );
        editor.selection = new vscode.Selection(range.start, range.start);
        editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
      }
    } catch (err) {
      this.post({
        type: 'toast',
        level: 'error',
        message: `Не удалось открыть "${rawPath}": ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  private async openToolDiff(rollbackId: string): Promise<void> {
    const entry = this.extras?.rollbackStack?.getById(rollbackId);
    if (!entry) {
      this.post({
        type: 'toast',
        level: 'info',
        message: 'Снимок Diff доступен только в рамках текущей сессии VS Code.',
      });
      return;
    }
    const fileName = path.basename(entry.fullPath) || 'file.bsl';
    await this.diffPreview.openReadOnlyDiff(
      entry.previousContent ?? '',
      entry.newContent ?? '',
      fileName,
      `Кент — ${entry.description} (${entry.relativePath})`,
    );
  }

  private async rollbackToolEdit(rollbackId: string): Promise<void> {
    const stack = this.extras?.rollbackStack;
    if (!stack) {
      return;
    }
    const entry = stack.getById(rollbackId);
    if (!entry) {
      this.post({
        type: 'toast',
        level: 'info',
        message: 'Запись об этой правке не найдена в текущей сессии.',
      });
      return;
    }
    const confirm = await vscode.window.showWarningMessage(
      `Откатить правку "${entry.description}" для файла ${entry.relativePath}?`,
      { modal: true },
      'Откатить',
    );
    if (confirm !== 'Откатить') {
      return;
    }
    const res = await stack.rollbackById(rollbackId, this.extras?.fileTracker);
    if (res.ok) {
      for (const msg of this.messages) {
        for (const exec of msg.toolExecutions ?? []) {
          if (exec.rollbackId === rollbackId) {
            exec.rolledBack = true;
          }
        }
      }
      this.emitState();
      this.post({ type: 'toast', level: 'info', message: res.message });
    } else {
      this.post({ type: 'toast', level: 'error', message: res.message });
    }
  }

  private async handleCodeAction(
    action: 'copy' | 'insert' | 'diff',
    code: string,
    _language?: string,
  ): Promise<void> {
    if (action === 'copy') {
      await vscode.env.clipboard.writeText(code);
      this.post({ type: 'toast', level: 'info', message: 'Код скопирован в буфер обмена.' });
      return;
    }

    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      this.post({ type: 'toast', level: 'info', message: 'Откройте файл в редакторе.' });
      return;
    }

    if (action === 'insert') {
      await editor.edit((editBuilder) => {
        if (!editor.selection.isEmpty) {
          editBuilder.replace(editor.selection, code);
        } else {
          editBuilder.insert(editor.selection.active, code);
        }
      });
      return;
    }

    if (action === 'diff') {
      const original = !editor.selection.isEmpty
        ? editor.document.getText(editor.selection)
        : editor.document.getText();
      const fileName = path.basename(editor.document.fileName) || 'module.bsl';
      await this.diffPreview.openReadOnlyDiff(
        original,
        code,
        fileName,
        `Кент — Сравнение с ${fileName}`,
      );
    }
  }
}
