import { componentPath, selectedWorkspace } from '../project/active';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as vscode from 'vscode';
import type { TalksResume } from '../api/talksView';
import { isActiveSubagent } from '../api/talksSubagents';
import { historyAttachments } from '../api/talksAttachments';
import { startedChild, type ChildTurn } from '../api/talksRuns';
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
import { EditRollbackStack, FileModificationTracker, ReadOnlyPathGuard } from '../tools/fileTracker';
import { resolveWorkspacePath } from '../tools/pathSafety';
import { edtPath } from '../tools/edtWorkspace';
import { EdtDialogs } from '../tools/edtDialog';
import { debugDenied } from '../tools/edtProjectTools';
import { planTools, planPath, planInstruction } from '../tools/edtPlan';
import { getEdtGitDecision } from '../tools/edtGit';
import { allowedEdtTool, edtRegistry, edtResult, edtServerTool } from '../tools/edtTools';
import type { NavigationHistoryTracker } from '../tools/ideTools';
import { ToolExecutionMeta, ToolRegistry } from '../tools/registry';
import { isContainer } from '../unwrapper/engine';
import { privateFile } from '../project/model';
import { beforeEmptyToolCode, shouldAutoContinue } from './autoContinuePolicy';
import { talksCompactResult, waitForTalksCompact } from './compact';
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
  talksRules,
} from './workmateRules';

interface PendingApprovalResolver {
  requestId: string;
  resolve: (decision: { approved: boolean; comment?: string }) => void;
}

interface BackgroundTurn {
  turn: ChildTurn;
  current(): boolean;
  permission(): ToolApprovalMode;
}

export class ChatController {
  private conversations: ConversationSummary[] = [];
  private archivedConversations: ConversationSummary[] = [];
  private isLoadingConversations = false;
  private historyError?: string;
  private isLoadingArchived = false;
  private archivedLoaded = false;
  private activeConversationId: string | null = null;
  private activeConversationSource: ConversationSource | undefined = undefined;
  private titleMode: 'smart' | 'always' | 'manual' = 'smart';
  private conversationCreated?: string;
  private planFields: Pick<SendMessageRequest, 'plan_file_path' | 'plan_file_exists'> = {};
  private get talks() {
    return this.client.native && (this.activeConversationSource ?? this.client.defaultSource) === 'chat_api';
  }
  private activeTitle: string | null = null;
  private lastMessageUuid: string | null = null;
  private messages: UiMessage[] = [];
  private isStreaming = false;
  private localConversation = false;
  private changing = false;
  private readonly edtDialogs = new EdtDialogs();
  private turnRegistry?: ToolRegistry;
  private turnRoot?: string;
  private activeTools?: Promise<ToolContent[]>;
  private readonly stopAfterReceipt = new WeakSet<ToolContent>();
  private toolApprovalMode: ToolApprovalMode = 'changes';
  private chatAutoApproved = false;
  private workMode: ChatWorkMode = 'build';
  private toolProgress: { toolCallId: string; name: string } | null = null;
  private contextTokens: ContextTokensResponse | null = null;
  private compactStatus: ChatStateSnapshot['compactStatus'] = null;
  private compactOperation?: AbortController;
  private error: string | null = null;
  private pendingApproval: ChatStateSnapshot['pendingApproval'] = null;

  private activeAbortController: AbortController | null = null;
  private historyLoad?: AbortController;
  private historyRetry?: { uuid: string; message: string; signal: AbortSignal };
  private approvalResolver: PendingApprovalResolver | null = null;
  private hasToken = false;
  private pageReady = false;
  private pageVisible = true;
  private historyVisible = false;
  private activeSubagents = 0;
  private postMessageFn: ((msg: HostToWebviewMessage) => void) | null = null;
  private workmateRules: UiWorkmateRuleSummary[] = [];
  private skills: UiSkillSummary[] = [];
  private lastUserSubmission: { text: string; attachments: UiAttachment[]; allowedTools?: ReadonlySet<string>; commandName?: string; commandArgs?: string } | null = null;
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
      readOnlyGuard?: ReadOnlyPathGuard;
      fileTracker?: FileModificationTracker;
      skillRegistry?: SkillRegistry;
      navTracker?: NavigationHistoryTracker;
      aiMarkers?: import('../analysis/aiMarkersManager').AiMarkersManager;
      infobases?: import('../project/infobases').Infobases;
      historyFilters?: vscode.Memento;
    },
    private readonly background?: BackgroundTurn,
  ) {
    this.toolApprovalMode = getConfig().toolApprovalMode;
    // A child has no separate view, token listener, account or project history.
    if (background) return;
    this.tokenManager.onDidChangeToken(async (hasToken) => {
      this.resetCompact();
      this.edtDialogs.clear();
      this.client.closeTalksView();
      this.activeSubagents = 0;
      this.hasToken = hasToken;
      this.archivedConversations = [];
      this.archivedLoaded = this.isLoadingArchived = false;
      if (!hasToken) {
        this.cancelGeneration();
      }
      await this.refreshConversations();
    });
  }

  public async changeModel(provider: LlmProvider, nextStore?: ThreadStore): Promise<void> {
    this.changing = true;
    const changed = this.client.profile.id !== provider.profile.id ||
      this.client.profile.baseUrl !== provider.profile.baseUrl;
    const resume = changed ? undefined : this.client.talksView?.checkpoint();
    this.client.stop();
    this.activeSubagents = 0;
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
    void this.refreshConversations(false, resume);
  }

  public attachWebview(postMessage: (msg: HostToWebviewMessage) => void): void {
    this.postMessageFn = postMessage;
  }

  public setViewVisible(visible: boolean) {
    this.pageVisible = visible;
    if (this.client.talksView) this.client.talksView.visible = visible;
  }

  public detachWebview(): void {
    this.resetCompact();
    this.pageReady = false;
    this.pageVisible = true;
    this.historyVisible = false;
    this.client.closeTalksView();
    this.activeSubagents = 0;
    this.postMessageFn = null;
  }

  private post(msg: HostToWebviewMessage): void {
    this.postMessageFn?.(msg);
  }

  public setSkillInvoker(fn: (name: string, extraInput?: string) => Promise<void>): void {
    this.skillInvoker = fn;
  }

  private get talksReadOnlySetting(): boolean {
    return this.toolApprovalMode === 'readonly' && this.talks;
  }

  public syncConfig(): void {
    this.toolApprovalMode = getConfig().toolApprovalMode;
    if (this.talksReadOnlySetting) this.chatAutoApproved = false;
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
    if (mode === 'auto' && this.pendingApproval && this.workMode !== 'plan' &&
        !(this.talks && ['Delete', 'DeletePlanFile', 'Execute'].includes(this.pendingApproval.name))) {
      this.resolveToolApproval(this.pendingApproval.requestId, true);
      return;
    }
    this.emitState();
  }

  public setWorkMode(mode: ChatWorkMode): void {
    const leavingPlan = this.workMode === 'plan' && mode === 'build';
    this.workMode = mode;
    this.emitState();
    if (leavingPlan && this.talksReadOnlySetting) {
      this.post({ type: 'toast', level: 'info',
        message: 'Включено «Только чтение». Для правок с подтверждением выберите «При изменении».' });
    }
  }

  private getEffectiveToolMode(): ToolApprovalMode {
    if (this.background) return this.background.current() ? this.background.permission() : 'readonly';
    if (this.workMode === 'plan' || this.talksReadOnlySetting) {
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
        talks: this.talks,
        textOnly: this.client.profile?.tools === false,
        localConversation: this.localConversation,
        conversations: this.conversations,
        archivedConversations: this.archivedConversations,
        isLoadingConversations: this.isLoadingConversations,
        workspaceFilterCount: this.client.talksView?.workspaces.count,
        hasMoreChats: this.client.talksView?.hasMore,
        isLoadingArchived: this.isLoadingArchived,
        archivedLoaded: this.archivedLoaded,
        activeConversationId: this.activeConversationId,
        activeSubagents: this.activeSubagents,
        activeTitle: this.activeTitle,
        messages: this.messages,
        isStreaming: this.isStreaming,
        activityStatus: this.computeActivityStatus(),
        toolApprovalMode: this.toolApprovalMode,
        chatAutoApproved: this.chatAutoApproved,
        workMode: this.workMode,
        toolProgress: this.toolProgress,
        contextTokens: this.contextTokens,
        compactStatus: this.compactStatus,
        error: this.error,
        workmateRules: this.workmateRules,
        skills: this.skills,
        supportsFeedback: this.client.native && !this.localConversation && this.activeConversationSource !== 'public_v1',
        canRetryError: !this.isStreaming && !this.compactOperation && Boolean(this.error) &&
          (this.historyRetry ? !this.historyRetry.signal.aborted && this.historyRetry.message === this.error
            : this.lastUserSubmission !== null && this.historyError !== this.error),
        pendingApproval: this.pendingApproval,
      },
    });
  }

  private async chatRules(workspaceRoot?: string) {
    const talks = this.talks;
    const root = talks && vscode.workspace.isTrusted === false ? undefined : workspaceRoot;
    const loaded = await loadWorkmateRules(root, undefined, talks);
    if (!talks) return { ...loaded, rules: undefined };
    const rules = await talksRules(loaded, root, root && componentPath(root),
      vscode.workspace.workspaceFolders?.find(f => f.uri.fsPath === root)?.name);
    return {
      rules, combinedPromptBlock: '',
      files: [
        ...(rules.common_rules ? [{ ...rules.common_rules, scope: 'global' as const }] : []),
        ...[rules.workspace_rules, ...Object.values(rules.projects_rules)]
          .flatMap(f => f ? [{ ...f, scope: 'workspace' as const }] : []),
      ],
    };
  }

  public async refreshWorkspaceMeta(): Promise<void> {
    const workspaceRoot = selectedWorkspace(vscode.workspace.workspaceFolders);
    try {
      const loaded = await this.chatRules(workspaceRoot);
      this.workmateRules = loaded.files.map((f) => ({ scope: f.scope, path: f.path }));
    } catch {
      this.workmateRules = [];
    }
    if (this.extras?.skillRegistry) {
      try {
        const list = await this.extras.skillRegistry.listSkills(
          this.talks && vscode.workspace.isTrusted === false ? undefined : workspaceRoot, this.talks);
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
    this.pageReady = true;
    this.hasToken = await this.tokenManager.hasToken();
    await this.refreshWorkspaceMeta();
    if (this.pageReady) await this.refreshConversations();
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
      case 'filterWorkspaces':
        await this.filterWorkspaces(msg.archived === true);
        break;
      case 'moreConversations':
        if (this.client.talksView?.hasMore && !this.isLoadingConversations) await this.refreshConversations(false, undefined, true);
        break;
      case 'historyVisibility':
        this.historyVisible = msg.visible === true;
        this.client.talksView?.setListAttached(this.historyVisible);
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
      case 'cancelCompact':
        if (this.compactStatus?.phase === 'pending') {
          this.resetCompact();
          this.emitState();
        }
        break;
      case 'resolveToolApproval':
        if (msg.approved && msg.dontAskInChat && !this.talksReadOnlySetting &&
            this.approvalResolver?.requestId === msg.requestId) {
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
      case 'uploadTalksAttachment':
        await this.uploadTalksAttachment();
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
    this.client.talksView?.info();
    this.client.talksView?.agents.open();
    this.activeSubagents = 0;
    this.activeConversationId = null;
    this.lastUserSubmission = null;
    this.localConversation = false;
    this.activeConversationSource = undefined;
    this.titleMode = 'smart';
    this.conversationCreated = undefined;
    this.planFields = {};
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
    commandName?: string;
    commandArgs?: string;
    allowedTools?: string[];
    startFresh?: boolean;
  }): Promise<void> {
    if (options.startFresh) {
      this.startNewConversation();
    }
    await this.sendUserMessage(options.prompt, [], {
      displayTextOverride: options.displayLabel,
      commandName: options.commandName, commandArgs: options.commandArgs,
      allowedTools: options.allowedTools ? new Set(options.allowedTools.map(name => name.toLowerCase())) : undefined,
    });
  }

  private async filterWorkspaces(archived: boolean) {
    const view = this.client.talksView;
    if (!view || !this.historyVisible || this.isLoadingConversations) return;
    const selection = view.workspaces.selection;
    const stale = () => view !== this.client.talksView || view.signal.aborted || selection !== view.workspaces.selection;
    try {
      const data = await view.workspaceOptions();
      if (stale()) return;
      const items = data.workspaces.filter(w => typeof w?.uuid === 'string' && w.uuid).map(w => ({
        label: w.name?.trim() || 'Без имени',
        description: (w.uuid === data.current_workspace_uuid ? 'Текущая · ' : '') + (w.conversations_total ?? 0),
        detail: w.path ?? undefined, picked: selection.uuids.includes(w.uuid), uuid: w.uuid,
      }));
      if (data.no_workspace_total || selection.noWorkspace) {
        items.push({ label: 'Без рабочей области', description: String(data.no_workspace_total ?? 0),
          detail: undefined, picked: selection.noWorkspace, uuid: '' });
      }
      if (!items.length && !view.workspaces.count) {
        this.post({ type: 'toast', level: 'info', message: 'Нет рабочих областей с диалогами.' });
        return;
      }
      const picked = items.length ? await vscode.window.showQuickPick(items, {
        title: 'Рабочие области Напарника', canPickMany: true, matchOnDetail: true,
        placeHolder: 'Снимите все отметки, чтобы увидеть все диалоги',
      }) : [];
      if (!picked || stale()) return;
      // Keep the original order of existing selections. A workspace removed
      // by the server also disappears from the saved filter.
      const chosen = new Set(picked.map(item => item.uuid));
      const noWorkspace = chosen.delete('');
      const uuids = selection.uuids.filter(id => chosen.delete(id)).concat([...chosen]);
      if (!view.selectWorkspaces({ uuids, noWorkspace })) return;
      this.archivedConversations = [];
      this.archivedLoaded = this.isLoadingArchived = false;
      await this.refreshConversations();
      if (archived && view === this.client.talksView && !view.signal.aborted) await this.loadArchivedConversations();
    } catch (err) {
      if (!stale()) this.post({ type: 'toast', level: 'error', message: 'Не удалось загрузить рабочие области.' });
    }
  }

  public async refreshConversations(quiet = false, resume?: TalksResume, more = false): Promise<void> {
    const selection = this.client.signal;
    const ready = await this.tokenManager.hasToken();
    if (selection?.aborted || (quiet && (!this.client.talksView || !this.historyVisible || !this.pageVisible))) return;
    this.hasToken = ready;
    if (!ready || this.client.defaultSource !== 'chat_api') {
      if (this.client.talksView) this.client.closeTalksView();
      this.activeSubagents = 0;
    } else if (this.pageReady) {
      this.client.openTalksView({
        filters: this.extras?.historyFilters,
        refresh: revalidate => { if (!this.isLoadingConversations) void this.refreshConversations(!revalidate); },
        children: (_, children) => {
          const count = children.filter(isActiveSubagent).length;
          if (count === this.activeSubagents) return;
          this.activeSubagents = count;
          this.emitState();
        },
      }, resume);
      this.setViewVisible(this.pageVisible);
      this.client.talksView?.setListAttached(this.historyVisible);
    }
    const view = this.client.talksView;
    const stale = () => selection?.aborted || view?.signal.aborted;
    if (!quiet) {
      this.isLoadingConversations = true;
      this.emitState();
    }
    try {
      const res = await this.client.listConversations(100, 0, undefined, !ready, quiet, more);
      if (stale()) return;
      const list = Array.isArray(res)
        ? (res as unknown as ConversationSummary[])
        : Array.isArray(res?.conversations)
          ? res.conversations
          : [];
      this.conversations = list;
      if (view && this.historyError === this.error) this.error = null;
      this.historyError = undefined;
    } catch (err) {
      if (!stale() && !quiet) {
        this.error = err instanceof Error ? err.message : String(err);
        this.historyError = view ? this.error : undefined;
      }
    } finally {
      if (!stale() && !quiet) this.isLoadingConversations = false;
    }
    this.emitState();
  }

  public async loadArchivedConversations(): Promise<void> {
    if (!this.client.native) return;
    const view = this.client.talksView;
    const filter = view?.workspaces.selection;
    const signal = this.client.signal;
    const stale = () => signal?.aborted || view?.signal.aborted || view !== this.client.talksView ||
      filter !== view?.workspaces.selection;
    if (!(await this.tokenManager.hasToken()) || stale()) {
      return;
    }
    this.isLoadingArchived = true;
    this.emitState();
    try {
      const rows = await this.client.listArchivedConversations();
      if (stale()) return;
      this.archivedConversations = rows;
      this.archivedLoaded = true;
    } catch (err) {
      if (stale()) return;
      this.post({
        type: 'toast',
        level: 'error',
        message: `Не удалось загрузить архив: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      if (!stale()) this.isLoadingArchived = false;
    }
    this.emitState();
  }

  public async loadConversation(uuid: string): Promise<void> {
    if (this.changing) return;
    const selection = this.client.signal;
    this.cancelGeneration();
    this.error = null;
    const knownSource = this.resolveConversationSource(uuid);
    const page = this.client.talksView;
    const load = page && knownSource !== 'public_v1' ? new AbortController() : undefined;
    this.historyLoad = load;
    if (load) this.lastUserSubmission = null;
    const signal = load && page ? AbortSignal.any([page.signal, load.signal]) : undefined;
    const stale = () => selection.aborted || signal?.aborted || page?.signal.aborted;
    const failed = (err: unknown) => {
      if (stale()) return;
      this.error = err instanceof Error ? err.message : String(err);
      if (signal) this.historyRetry = { uuid, message: this.error, signal };
      this.emitState();
    };
    try {
      const details = await this.client.getConversation(uuid, signal, knownSource, load ? failed : undefined);
      if (stale()) return;
      if (load) {
        this.error = null;
        this.historyRetry = undefined;
      }
      this.resetCompact();
      this.localConversation = details.local;
      this.lastUserSubmission = null;
      this.activeConversationId = details.uuid;
      this.activeConversationSource = details.source ?? knownSource;
      this.activeSubagents = 0;
      if (this.talks && !details.local) {
        page?.info();
        if (details.is_subagent) page?.agents.open(details.parent_uuid ?? undefined, details.uuid);
        else page?.agents.open(details.uuid);
      } else page?.agents.open();
      this.activeTitle = details.title ?? null;
      this.titleMode = details.details?.title_mode ?? 'smart';
      this.conversationCreated = details.create_time;
      this.planFields = details.details?.plan_file_path ? {
        plan_file_path: details.details.plan_file_path, plan_file_exists: details.details.plan_file_exists,
      } : {};
      this.chatAutoApproved = false;
      const linearMessages = selectActiveBranchMessages(
        details.messages ?? [],
        details.current_branch_uuid,
      );
      this.messages = this.convertHistoryToUiMessages(linearMessages);
      const last = linearMessages[linearMessages.length - 1];
      this.lastMessageUuid = last?.uuid ?? details.current_branch_uuid ?? null;
      this.contextTokens = details.context_tokens ?? null;
      this.emitState();
      if (!this.talks) await this.refreshContextTokens();
    } catch (err) {
      failed(err);
    } finally {
      if (this.historyLoad === load) this.historyLoad = undefined;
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
    const loaded = await this.chatRules(workspaceRoot);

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
    if (!this.activeConversationId || this.isStreaming || this.compactOperation) {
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

    this.cancelHistoryLoad();
    this.compactStatus = null;
    this.error = null;
    this.isStreaming = true;
    this.activeAbortController = new AbortController();
    const signal = this.activeAbortController.signal;

    // Trim the regenerated message and everything after it, mirroring EDT branching
    this.client.talksView?.agents.stopRuns();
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
      if (!this.talks) {
        await this.refreshContextTokens();
        this.onTurnCompleted?.();
      }
    } catch (err) {
      if (!signal.aborted) {
        if (this.talks) this.client.talksView?.agents.nudge();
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
    // A failed history load owns the retry button. Never resend the last
    // user turn from the conversation that was open before navigation.
    if (this.historyRetry) {
      if (!this.isStreaming && !this.compactOperation && !this.historyRetry.signal.aborted &&
        this.historyRetry.message === this.error) await this.loadConversation(this.historyRetry.uuid);
      return;
    }
    if (!this.lastUserSubmission || this.isStreaming) {
      return;
    }
    await this.sendUserMessage(
      this.lastUserSubmission.text,
      this.lastUserSubmission.attachments,
      { skipRememberRetry: true, allowedTools: this.lastUserSubmission.allowedTools,
        commandName: this.lastUserSubmission.commandName, commandArgs: this.lastUserSubmission.commandArgs },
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

  private resetCompact(): void {
    this.compactOperation?.abort();
    this.compactOperation = undefined;
    this.compactStatus = null;
  }

  public async compactActiveConversation(instruction?: string): Promise<void> {
    const id = this.activeConversationId;
    if (!id || this.changing || this.isStreaming || this.compactOperation) return;

    this.cancelHistoryLoad();
    const local = this.localConversation;
    const talks = this.talks && !local;
    const operation = new AbortController();
    this.compactOperation = operation;
    const { signal } = operation;
    try {
      if (talks) {
        // The manual /compact command in EDT can be cancelled only before POST.
        this.compactStatus = { phase: 'pending', message: 'Сжатие начнётся через 3 секунды.' };
        this.emitState();
        await sleep(3000, undefined, { signal });
        signal.throwIfAborted();
      } else if (local) {
        this.compactStatus = { phase: 'running', message: 'Ожидаю сводку диалога…' };
        this.emitState();
        instruction = await vscode.window.showInputBox({
          title: 'Сводка заменит прежний контекст в запросах. Исходная переписка сохранится.',
          prompt: this.client.native ? 'Введите краткую сводку вручную' :
            'Введите сводку или оставьте поле пустым, чтобы её подготовила выбранная модель',
          validateInput: value => this.client.native && !value.trim() ? 'Введите сводку' : undefined,
        });
        signal.throwIfAborted();
        if (instruction === undefined) {
          this.compactStatus = null;
          return;
        }
      }
      this.compactStatus = { phase: 'running', message: 'Сжимаю контекст…' };
      this.emitState();
      const request = this.client.compactConversation(
        id, { instruction: talks ? instruction ?? '' : instruction?.trim() ?? '' },
        signal, this.activeConversationSource,
      );
      const res = talks ? await waitForTalksCompact(request, operation) : await request;
      signal.throwIfAborted();
      if (talks) {
        const { tokenCount, ...status } = talksCompactResult(res);
        if (tokenCount !== undefined && this.contextTokens) {
          this.contextTokens = { ...this.contextTokens, token_count: tokenCount };
        }
        this.compactStatus = status;
      } else {
        if (!local) await this.refreshContextTokens(signal);
        signal.throwIfAborted();
        this.compactStatus = res?.success && res.result?.status === 'compact_finished'
          ? { phase: 'done', message: local ? 'Сводка сохранена. Переписка осталась в истории.' : 'Контекст диалога сжат.' }
          : { phase: 'warning', message: 'Сервис не подтвердил сжатие контекста.' };
      }
    } catch (err) {
      if (this.compactOperation !== operation) return;
      this.compactStatus = signal.aborted
        ? { phase: 'warning', message: 'Сервер не ответил за 4 минуты. Откройте диалог позже, чтобы проверить результат.' }
        : { phase: 'error', message: `Не удалось сжать контекст. ${err instanceof Error ? err.message : String(err)}` };
    } finally {
      if (this.compactOperation === operation) {
        this.compactOperation = undefined;
        this.emitState();
      }
    }
  }

  private cancelHistoryLoad() {
    this.historyLoad?.abort();
    this.historyRetry = undefined;
  }

  public cancelGeneration(): void {
    this.cancelHistoryLoad();
    this.client.talksView?.agents.stopRuns(true);
    this.resetCompact();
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
      if (this.talks) this.client.talksView?.agents.nudge();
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
    if (this.background) return { approved: false };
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
      commandName?: string;
      commandArgs?: string;
      allowedTools?: ReadonlySet<string>;
      skipRememberRetry?: boolean;
    },
  ): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed && (this.talks ? !attachments.some(a => a.uuid) : attachments.length === 0)) {
      return;
    }
    if (this.isStreaming || this.changing || this.compactOperation) return;
    this.cancelHistoryLoad();
    const selection = this.client.signal;
    const ready = await this.tokenManager.hasToken();
    if (selection?.aborted || this.isStreaming || this.changing || this.compactOperation) return;
    if (!ready) {
      this.hasToken = false;
      this.error = 'Сначала задайте API-ключ выбранного подключения.';
      this.emitState();
      return;
    }

    const cfg = getConfig();
    const workspaceRoot = selectedWorkspace(vscode.workspace.workspaceFolders);
    this.compactStatus = null;
    this.error = null;
    this.isStreaming = true;
    this.activeAbortController = new AbortController();
    const signal = this.activeAbortController.signal;

    if (!options?.skipRememberRetry) {
      this.lastUserSubmission = { text: this.talks ? text : trimmed, attachments: [...attachments], allowedTools: options?.allowedTools,
        commandName: options?.commandName, commandArgs: options?.commandArgs };
    }

    const attachmentBlocks = attachments.map((a) => a.content).join('\n\n');
    let fullPrompt = attachmentBlocks ? `${attachmentBlocks}\n\n${trimmed}` : trimmed;

    const displayUserText =
      options?.displayTextOverride ??
      (attachments.length > 0
        ? `${attachments.map((a) => `[${a.label}]`).join(' ')}\n\n${trimmed}`
        : trimmed);

    const isFirstMessage = this.activeConversationId === null;
    const talks = this.talks;
    let rules;

    if (isFirstMessage) {
      try {
        const loadedRules = await this.chatRules(workspaceRoot);
        this.workmateRules = loadedRules.files.map((f) => ({ scope: f.scope, path: f.path }));
        if (talks) {
          rules = loadedRules.rules;
        } else if (loadedRules.combinedPromptBlock) {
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
          talks ? { ui_language: cfg.uiLanguage, user_instruct: rules } : {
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
        if (this.talks) {
          this.conversationCreated = created.create_time;
          this.client.talksView?.agents.created(created.uuid);
          this.conversations.unshift({ ...created, title: null, last_activity: created.create_time });
        }
      }

      if (talks && this.workMode === 'plan') this.planFields.plan_file_path ??= planPath(this.conversationCreated);
      await this.runChatTurn(this.activeConversationId, {
        parent_uuid: this.lastMessageUuid,
        role: 'user',
        content: talks ? (trimmed ? text : cfg.uiLanguage === 'ru' ? 'Вложение' : 'Attachment') : fullPrompt,
        ...(talks && {
          ...this.planFields,
          code: attachments.filter(a => !a.uuid).map(a => a.code ?? { content: a.content }),
          attachments: [...new Set(attachments.flatMap(a => a.uuid ? [a.uuid] : []))].map(uuid => ({ uuid })),
          ...(options?.commandName && {
            command_name: options.commandName, command_args: options.commandArgs ?? '', send_method: 'command' as const,
          }),
        }),
        displayText: displayUserText,
      }, signal, options?.allowedTools);

      signal.throwIfAborted();
      if (talks) return;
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
        if (this.talks && this.activeConversationId) this.client.talksView?.agents.nudge();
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

  private acceptSubagent(parent: string, receipts: ToolContent[], echo: ToolContent, allowed?: ReadonlySet<string>) {
    const view = this.client.talksView;
    if (this.background || !view || this.localConversation || !this.turnRegistry) return;
    const start = startedChild(receipts, echo);
    if (!start) return;
    const identity = this.client.talksIdentity;
    const root = this.turnRoot;
    if (!identity || !root || root !== identity.root) return;
    const granted = this.getEffectiveToolMode();
    const current = () => this.talks && !this.changing && this.activeConversationId === parent &&
      this.client.talksView === view && !view.signal.aborted && this.client.talksIdentity === identity &&
      selectedWorkspace(vscode.workspace.workspaceFolders) === root && vscode.workspace.isTrusted && getConfig().enableTools;
    const permission = () => {
      const mode = this.getEffectiveToolMode();
      const order: ToolApprovalMode[] = ['readonly', 'confirm', 'changes', 'auto'];
      return order.indexOf(mode) < order.indexOf(granted) ? mode : granted;
    };
    const advertised = this.turnRegistry.getClientToolDefinitions().map(t => t.name);
    view.agents.allowChild(parent, start.child, {
      router: this.client, run: start.run, current, allowed, tip: () => this.lastMessageUuid,
      busy: () => this.isStreaming || !!this.compactOperation,
      execute: async (router, chat, turn) => {
        const nested = new ChatController(router, this.tokenManager, this.toolRegistry, this.diffPreview,
          undefined, this.extras, { turn, current, permission });
        nested.activeConversationId = chat.uuid;
        nested.activeConversationSource = 'chat_api';
        nested.lastMessageUuid = turn.request.parent_uuid;
        nested.titleMode = 'manual';
        nested.planFields = { plan_file_path: chat.details?.plan_file_path, plan_file_exists: chat.details?.plan_file_exists };
        // Filter the registry itself, including nested Code calls. A child's
        // profile can narrow the initiating skill's permissions, never widen them.
        const permitted = [...advertised, 'TodoWrite', 'WebSearch', 'WebFetch', 'ReadResource', 'GrepResources',
          'mcp__knowledge-hub__Search_ITS'].filter(name => !turn.denied.has(name) && allowedEdtTool(name, allowed));
        await nested.runChatTurn(chat.uuid, turn.request, turn.signal, new Set(permitted.map(n => n.toLowerCase())));
      },
      deliver: (request, signal) => this.deliverSubagent(parent, request, signal, allowed),
    });
  }

  private async deliverSubagent(parent: string, request: SendMessageRequest, signal: AbortSignal, allowed?: ReadonlySet<string>) {
    if (this.isStreaming || this.compactOperation || this.lastMessageUuid !== request.parent_uuid ||
        this.activeConversationId !== parent || !this.talks || this.localConversation) throw Error('Диалог изменился.');
    signal.throwIfAborted();
    const op = this.activeAbortController = new AbortController();
    const msg: UiMessage = { role: 'user', id: 'local-user-' + Date.now(), content: String(request.content) };
    this.messages.push(msg);
    this.isStreaming = true;
    this.emitState();
    try {
      await this.runChatTurn(parent, { ...this.planFields, ...request }, AbortSignal.any([op.signal, signal]), allowed);
    } catch (error) {
      if (this.lastMessageUuid === request.parent_uuid) {
        this.messages = this.messages.filter(m => m !== msg);
        throw error;
      }
      // The wake was already acknowledged. Repeating it could repeat tool calls.
      if (!op.signal.aborted && !signal.aborted) this.error = 'Не удалось продолжить ответ после результата подагента.';
    } finally {
      if (this.activeAbortController === op) {
        this.activeAbortController = null;
        this.isStreaming = false;
        this.toolProgress = null;
        this.emitState();
      }
    }
  }

  private async runChatTurn(
    conversationUuid: string,
    initial: SendMessageRequest,
    signal: AbortSignal,
    allowedTools?: ReadonlySet<string>,
  ): Promise<void> {
    const cfg = getConfig();
    const enabled = cfg.enableTools && this.client.profile?.tools !== false;
    this.turnRoot = selectedWorkspace(vscode.workspace.workspaceFolders);
    const root = this.turnRoot;
    const active = () => !signal.aborted && (!this.background || this.background.current()) && this.talks && this.activeConversationId === conversationUuid &&
      selectedWorkspace(vscode.workspace.workspaceFolders) === root && vscode.workspace.isTrusted !== false && getConfig().enableTools;
    let approvedMode: ChatWorkMode | undefined;
    this.turnRegistry = this.talks && enabled && vscode.workspace.isTrusted !== false ? await edtRegistry(this.toolRegistry, {
      ...this.extras, root, identity: this.client.talksIdentity,
      chatVisible: () => !!this.postMessageFn && this.pageVisible,
      dialog: this.extras && {
        state: this.edtDialogs.get(conversationUuid, root), mode: () => this.workMode,
        infobases: this.extras.infobases,
        platformVersion: this.client.talksIdentity?.configuration?.platform_version,
        planPath: () => this.planFields.plan_file_path, language: cfg.uiLanguage,
        instruction: typeof initial.content === 'string' ? initial.content : undefined,
        permitExternal: () => !this.background && active() && this.getEffectiveToolMode() !== 'readonly',
        conversationTools: () => this.client.getConversationToolNames(conversationUuid, signal),
        permitNested: () => active() && this.getEffectiveToolMode() !== 'confirm',
      },
      readOnly: () => this.getEffectiveToolMode() === 'readonly',
      canWrite: () => this.talks && this.getEffectiveToolMode() !== 'readonly' && getConfig().enableTools &&
        selectedWorkspace(vscode.workspace.workspaceFolders) === this.turnRoot && vscode.workspace.isTrusted !== false,
      changeMode: mode => {
        if (!active()) throw Error('Диалог или рабочая область изменились.');
        if (mode === 'plan') this.planFields.plan_file_path ??= planPath(this.conversationCreated);
        this.setWorkMode(mode);
        approvedMode = mode;
      },
    }, allowedTools) : undefined;
    signal.throwIfAborted();
    const definitions = !enabled || (this.talks && !this.turnRegistry) ? [] : this.turnRegistry?.getClientToolDefinitions() ??
      this.toolRegistry.getClientToolDefinitions(allowedTools);
    const tools = definitions.length ? definitions : undefined;
    let request = initial.regenerate ? initial : { ...initial, tools, mode: this.workMode };
    let autoContinues = 0;
    let toolRounds = 0;
    const completed = new Map<string, ToolContent>();
    const commands = new Map<string, ToolCall['function']>();

    while (!signal.aborted) {
      if (this.background && !active()) throw Error('Изменилась сессия родительского диалога.');
      if (this.background) this.background.turn.sendingResults = request.role === 'tool';
      const reply = await this.consumeStream(conversationUuid, request, signal, allowedTools);
      if (!reply || signal.aborted) return;
      if (this.talks && !this.activeTitle && this.titleMode !== 'manual') {
        void this.tryGenerateTitle(conversationUuid, signal);
      }
      if (reply.toolCalls?.length) {
        this.background?.turn.enterTools();
        if (toolRounds >= 15 && !this.talks) return;
        toolRounds += 1;
        if (this.talks) {
          for (const call of reply.toolCalls) {
            const prior = commands.get(call.id);
            if (prior && (prior.name !== call.function.name || prior.arguments !== call.function.arguments)) {
              throw new Error('Сервис повторно использовал ID вызова с другой командой или аргументами.');
            }
            commands.set(call.id, call.function);
          }
        }
        const calls = this.talks ? [...new Map(reply.toolCalls.map(call => [call.id, call])).values()] : reply.toolCalls;
        const pending = this.talks ? calls.filter(call => !completed.has(call.id)) : calls;
        const fresh = pending.length ? await this.executeToolCalls(pending, signal, allowedTools) : [];
        signal.throwIfAborted();
        for (const result of fresh) completed.set(result.tool_call_id, result);
        const results = this.talks ? calls.map(call => completed.get(call.id)!) : fresh;
        request = { parent_uuid: this.lastMessageUuid, role: 'tool', content: results };
        if (this.background?.turn.steer.length) {
          const content = this.background.turn.steer.splice(0).map(s => s.trim()).filter(Boolean).join('\n\n');
          if (content) request.user_content = { ...this.planFields, content, steer: true };
        }
        if (this.talks && approvedMode) {
          // The modal showed this instruction before the user approved it.
          request.user_content = { ...this.planFields, content: planInstruction(approvedMode, cfg.uiLanguage),
            mode: approvedMode, modeSwitch: true };
          approvedMode = undefined;
        }
        if (this.talks && results.some(r => this.stopAfterReceipt.has(r))) request.no_generate = true;
        continue;
      }

      if (this.talks) return;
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
      if (event.type === 'discard_deltas') {
        this.messages = this.messages.filter(m => !m.streaming || !streamingByUuid.has(m.id));
        streamingByUuid.clear();
        this.toolProgress = null;
        this.emitState();
        continue;
      }

      if (event.type === 'echo') {
        if (event.uuid) {
          this.lastMessageUuid = event.uuid;
          if (this.talks && event.role === 'user' && !request.regenerate) {
            const user = [...this.messages].reverse().find(m => m.role === 'user' && m.id.startsWith('local-user-'));
            if (user) { user.id = event.uuid; user.parentUuid = event.parentUuid; }
          }
        }
        continue;
      }

      if (event.type === 'tool_progress') {
        this.toolProgress = { toolCallId: event.toolCallId, name: event.name };
        this.emitState();
        continue;
      }

      if (event.type === 'tool_render') {
        this.client.talksView?.agents.nudge();
        continue;
      }

      if (event.type === 'tool_result') {
        if (this.talks && request.role === 'tool' && Array.isArray(request.content) &&
            event.parentUuid === this.lastMessageUuid)
          this.acceptSubagent(conversationUuid, request.content, event.toolContent, allowedTools);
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
          if (this.talks) this.client.talksView?.agents.nudge();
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
        if (this.talks) this.client.talksView?.agents.nudge();
        this.toolProgress = null;
        if (event.uuid) {
          this.lastMessageUuid = event.uuid;
        }
        let msg = streamingByUuid.get(event.uuid);
        if (!msg) {
          // Sometimes final arrives with a real uuid while delta used an anonymous key
          const lastMsg = this.messages[this.messages.length - 1];
          if (!this.talks && lastMsg && lastMsg.role === 'assistant' && lastMsg.streaming) {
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
        const count = event.usage?.total_tokens ?? event.usage?.prompt_tokens;
        const limit = event.details?.max_context_length ?? this.contextTokens?.max_context_length;
        if (count !== undefined && limit) this.contextTokens = { token_count: count, max_context_length: limit };
        msg.content = event.content;
        msg.reasoningContent = event.reasoningContent || undefined;
        msg.toolCalls = event.toolCalls.length > 0 ? event.toolCalls : undefined;
        msg.streaming = false;

        if (event.toolCalls.length > 0) {
          msg.toolExecutions = event.toolCalls.map((tc) => ({
            toolCallId: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments,
            isServerTool: this.talks ? edtServerTool(tc.function.name) : this.client.native && !this.toolRegistry.has(tc.function.name),
            status: 'pending_approval',
          }));
        }
        finalReply = event.cancelled ? undefined : msg;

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
    let declined = false;
    let amended = false;
    const reject = (call: ToolCall, comment?: string) => {
      const name = call.function.name;
      const reason = comment?.trim();
      amended ||= !!reason;
      declined = !amended;
      const content = reason || (getConfig().uiLanguage === 'ru'
        ? 'Пользователь отменил выполнение инструмента "' + name + '". Следует запросить у пользователя что делать дальше.'
        : 'User cancelled execution of tool "' + name + '". You should ask the user what to do next.');
      this.updateToolExecutionStatus(call.id, 'rejected', content);
      const receipt: ToolContent = { tool_call_id: call.id, status: 'rejected', content };
      if (declined) this.stopAfterReceipt.add(receipt);
      results.push(receipt);
    };

    for (const call of calls) {
      if (this.background && !this.background.current()) throw Error('Сессия подагента изменилась.');
      if (signal.aborted) {
        results.push({
          tool_call_id: call.id,
          status: 'ignored',
          content: null,
        });
        continue;
      }

      if (declined) {
        reject(call);
        continue;
      }
      // The draft lives only in this dialog. Planning never grants workspace writes.
      const draft = this.talks && this.workMode === 'plan' && planTools.has(call.function.name);
      const mode = draft ? this.toolApprovalMode : this.getEffectiveToolMode();
      const registry = this.talks && this.turnRegistry ? this.turnRegistry : this.toolRegistry;
      const isClientTool = registry.has(call.function.name);
      const foreignTarget = this.talks && ['stopsubagent', 'sendsubagentmessage'].includes(call.function.name.toLowerCase()) &&
        !this.client.talksView?.agents.ownsTarget(call.function.arguments);
      if (this.talks && (!this.turnRegistry || !getConfig().enableTools ||
          foreignTarget ||
          !allowedEdtTool(call.function.name, allowedTools) || (!isClientTool && !edtServerTool(call.function.name)) ||
          workspaceRoot !== this.turnRoot || vscode.workspace.isTrusted === false)) {
        const reason = 'Инструмент недоступен для выбранного проекта или навыка.';
        this.updateToolExecutionStatus(call.id, 'rejected', reason);
        results.push({ tool_call_id: call.id, name: call.function.name, status: 'rejected', content: reason });
        continue;
      }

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
        } else if (this.talks) {
          reject(call, decision.comment);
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

      if (!getConfig().enableTools || (!this.talks && allowedTools && !allowedTools.has(call.function.name.toLowerCase()))) {
        const reason = 'Вызов инструмента отключён настройками или ограничениями навыка.';
        this.updateToolExecutionStatus(call.id, 'rejected', reason);
        results.push({ tool_call_id: call.id, status: 'rejected', content: reason });
        continue;
      }
      if (this.talks && call.function.name === '1c_debug' && !getConfig().debugAccess) {
        const denial = debugDenied(call.function.arguments);
        if (denial) {
          this.updateToolExecutionStatus(call.id, 'error', denial);
          results.push({ tool_call_id: call.id, name: call.function.name, status: 'error', content: denial });
          continue;
        }
      }
      const isReadOnly = registry.isCallReadOnly(call);
      const isSelfConfirming = registry.isSelfConfirming(call.function.name) &&
        !(this.talks && isReadOnly && ['1c_debug', 'ImportProjects'].includes(call.function.name));

      // Interactive calls need a visible approval surface. Do not grant a
      // background agent direct edits or process execution through Auto.
      if (this.background && (isSelfConfirming || !isReadOnly || mode === 'confirm')) {
        const reason = 'Подагенту доступны только операции чтения без интерактивных подтверждений.';
        this.updateToolExecutionStatus(call.id, 'rejected', reason);
        results.push({ tool_call_id: call.id, status: 'rejected', content: reason });
        continue;
      }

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

      const git = this.talks && call.function.name === 'JGit'
        ? getEdtGitDecision(call.function.arguments, getConfig().uiLanguage === 'ru') : undefined;
      if (git && git !== 'ask') {
        this.updateToolExecutionStatus(call.id, 'rejected', git.denial);
        results.push({ tool_call_id: call.id, status: 'rejected', content: git.denial });
        continue;
      }
      const needsConfirmation =
        mode === 'confirm' || (mode === 'changes' && !isReadOnly) || git === 'ask';

      // EDT confirms deletion and execution before validating arguments, even in Auto.
      // In manual mode the existing file preview still owns the confirmation.
      const confirmInAuto = this.talks && mode === 'auto' && ['Delete', 'DeletePlanFile', 'Execute'].includes(call.function.name);
      if (confirmInAuto || (needsConfirmation && !isSelfConfirming)) {
        this.updateToolExecutionStatus(call.id, 'pending_approval');
        const decision = await this.requestUserApproval(call, false);
        const currentMode = draft && this.workMode === 'plan' ? this.toolApprovalMode : this.getEffectiveToolMode();
        const blocked = !getConfig().enableTools || (currentMode === 'readonly' && !isReadOnly);
        if (this.talks && !decision.approved && !blocked && !signal.aborted) {
          reject(call, decision.comment);
          continue;
        }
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
      if (this.talks && selectedWorkspace(vscode.workspace.workspaceFolders) !== this.turnRoot) {
        throw new Error('Выбранный проект изменился.');
      }
      const started = performance.now();
      const { toolContent, meta } = await registry.executeToolCallWithMeta(call, {
        workspaceRoot,
        signal,
        autoApprove: mode === 'auto',
      });
      this.updateToolExecutionStatus(
        call.id,
        toolContent.status,
        (this.talks ? toolContent.plain_content ?? toolContent.content : toolContent.content) ?? undefined,
        meta,
      );
      const receipt = this.talks ? edtResult(call.function.name, toolContent, Math.floor(performance.now() - started),
        call.function.arguments, getConfig().uiLanguage, meta) : toolContent;
      if (this.talks && receipt.status === 'rejected' &&
          ['AskUser', 'MetaDataEdit', 'FormEdit', 'PlanExit', 'JGit'].includes(call.function.name)) {
        declined = true;
        this.stopAfterReceipt.add(receipt);
      }
      results.push(receipt);
    }

    if (this.talks) results.forEach((result, index) => {
      if (result.status === 'accepted' || result.status === 'rejected') {
        result.name = calls[index].function.name;
        if (result.status === 'accepted') result.details = { auto_call: true };
      }
    });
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

  private async tryGenerateTitle(conversationUuid: string, signal?: AbortSignal): Promise<void> {
    try {
      const res = await this.client.generateTitle(
        conversationUuid,
        signal,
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

  private async refreshContextTokens(signal?: AbortSignal): Promise<void> {
    if (!this.activeConversationId || !this.client.native || this.localConversation) {
      this.contextTokens = null;
      return;
    }
    try {
      const id = this.activeConversationId;
      const tokens = await this.client.getContextTokens(id, 'latest', signal, this.activeConversationSource);
      if (signal?.aborted || id !== this.activeConversationId) return;
      this.contextTokens = tokens;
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
        const user: UiMessage = {
          id: m.uuid,
          parentUuid: m.parent_uuid,
          role: 'user',
          content: m.displayText ?? (cleanedText || rawText),
        };
        result.push(user);
        // The attachment lookup must not delay opening or change the prompt.
        if (this.talks && m.displayText === undefined) void historyAttachments(m)?.then(names => {
          if (!this.messages.includes(user)) return;
          const labels = names.filter(name => name && !user.content.includes('[' + name + ']'))
            .map(name => '[' + name + ']').join(' ');
          if (!labels) return;
          user.content = [labels, user.content].filter(Boolean).join('\n\n');
          this.emitState();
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
            isServerTool: this.talks ? edtServerTool(tc.function.name) : this.client.native && !this.toolRegistry.has(tc.function.name),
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

  private async uploadTalksAttachment(): Promise<void> {
    const root = selectedWorkspace(vscode.workspace.workspaceFolders);
    if (!this.talks || !vscode.workspace.isTrusted || !root) {
      this.post({ type: 'toast', level: 'info', message: 'Выберите доверенный проект для загрузки вложения.' });
      return;
    }
    const signal = this.client.signal;
    const chat = this.activeConversationId;
    const current = () => this.talks && !signal.aborted && chat === this.activeConversationId &&
      vscode.workspace.isTrusted && root === selectedWorkspace(vscode.workspace.workspaceFolders);
    try {
      const mime = new Map([['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['gif', 'image/gif'],
        ['pdf', 'application/pdf'], ['txt', 'text/plain'], ['md', 'text/markdown'], ['csv', 'text/csv']]);
      const chosen = await vscode.window.showOpenDialog({
        defaultUri: vscode.Uri.file(root), canSelectFiles: true, canSelectMany: false,
        title: 'Отправить файл проекта в 1С:Напарник', openLabel: 'Загрузить в Напарник',
        filters: { 'Вложения': [...mime.keys()] },
      });
      if (!chosen?.length || chosen[0].scheme !== 'file' || !current()) return;
      const file = await edtPath(root, chosen[0].fsPath);
      const type = mime.get(path.extname(file).slice(1).toLowerCase());
      const stat = await fs.stat(file);
      if (!type || !stat.isFile() || stat.size > 512 * 1024) throw new Error('Выберите поддерживаемый файл до 512 КБ.');
      const data = await fs.readFile(file);
      if (!current()) return;
      const label = path.basename(file);
      const uuid = await this.client.uploadTalksAttachment(label, new Blob([new Uint8Array(data)], { type }), signal);
      if (current()) this.post({ type: 'attachmentAdded', attachment: { id: uuid, uuid, label, kind: 'file', content: '' } });
    } catch (error) {
      if (current()) this.post({ type: 'toast', level: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }

  private async attachContextFromEditor(kind: 'file' | 'selection' | 'diagnostics'): Promise<void> {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (uri && privateFile(uri.fsPath)) return;
    if (this.talks && uri) {
      const root = selectedWorkspace(vscode.workspace.workspaceFolders);
      if (!root || !vscode.workspace.isTrusted || uri.scheme !== 'file' ||
          !await edtPath(root, uri.fsPath).catch(() => undefined) ||
          uri !== vscode.window.activeTextEditor?.document.uri) return;
    }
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
        code: { path: uri?.fsPath, content: kind === 'diagnostics' ? content :
          vscode.window.activeTextEditor?.document.getText(kind === 'selection' ?
            vscode.window.activeTextEditor.selection : undefined).slice(0, 16000) ?? content },
      },
    });
  }

  private async attachWorkspaceFile(relPath: string): Promise<void> {
    const workspaceRoot = selectedWorkspace(vscode.workspace.workspaceFolders);
    if (!workspaceRoot) {
      return;
    }
    try {
      if (this.talks && !vscode.workspace.isTrusted) return;
      const fullPath = this.talks ? await edtPath(workspaceRoot, relPath) : resolveWorkspacePath(workspaceRoot, relPath);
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
          code: { path: fullPath, content: truncated },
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
