import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { NaparnikClient } from '../api/client';
import {
  AssistantMessageContent,
  ContextTokensResponse,
  ConversationMessage,
  ConversationSummary,
  NaparnikApiError,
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
import { resolveWorkspacePath } from '../tools/pathSafety';
import { ToolRegistry } from '../tools/registry';
import {
  ChatStateSnapshot,
  HostToWebviewMessage,
  UiAttachment,
  UiMessage,
  UiToolExecution,
  WebviewToHostMessage,
} from './protocol';

interface PendingApprovalResolver {
  requestId: string;
  resolve: (decision: { approved: boolean; comment?: string }) => void;
}

export class ChatController {
  private conversations: ConversationSummary[] = [];
  private activeConversationId: string | null = null;
  private activeTitle: string | null = null;
  private lastMessageUuid: string | null = null;
  private messages: UiMessage[] = [];
  private isStreaming = false;
  private toolProgress: { toolCallId: string; name: string } | null = null;
  private contextTokens: ContextTokensResponse | null = null;
  private error: string | null = null;
  private pendingApproval: ChatStateSnapshot['pendingApproval'] = null;

  private activeAbortController: AbortController | null = null;
  private approvalResolver: PendingApprovalResolver | null = null;
  private hasToken = false;
  private postMessageFn: ((msg: HostToWebviewMessage) => void) | null = null;

  constructor(
    private readonly client: NaparnikClient,
    private readonly tokenManager: TokenManager,
    private readonly toolRegistry: ToolRegistry,
    private readonly diffPreview: DiffPreviewManager,
    private readonly onTurnCompleted?: () => void,
  ) {
    this.tokenManager.onDidChangeToken(async (hasToken) => {
      this.hasToken = hasToken;
      if (hasToken) {
        await this.refreshConversations();
      } else {
        this.conversations = [];
        this.activeConversationId = null;
        this.activeTitle = null;
        this.lastMessageUuid = null;
        this.messages = [];
        this.contextTokens = null;
      }
      this.emitState();
    });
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

  public emitState(): void {
    this.post({
      type: 'state',
      state: {
        hasToken: this.hasToken,
        conversations: this.conversations,
        activeConversationId: this.activeConversationId,
        activeTitle: this.activeTitle,
        messages: this.messages,
        isStreaming: this.isStreaming,
        toolProgress: this.toolProgress,
        contextTokens: this.contextTokens,
        error: this.error,
        pendingApproval: this.pendingApproval,
      },
    });
  }

  public async initialize(): Promise<void> {
    this.hasToken = await this.tokenManager.hasToken();
    this.emitState();
    if (this.hasToken) {
      await this.refreshConversations();
    }
  }

  public async handleWebviewMessage(msg: WebviewToHostMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
        await this.initialize();
        break;
      case 'setApiKey':
        await vscode.commands.executeCommand('naparnik.setApiKey');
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
      case 'renameConversation':
        await this.renameConversation(msg.uuid, msg.title);
        break;
      case 'refreshConversations':
        await this.refreshConversations();
        break;
      case 'sendMessage':
        await this.sendUserMessage(msg.text, msg.attachments);
        break;
      case 'cancelGeneration':
        this.cancelGeneration();
        break;
      case 'compactConversation':
        await this.compactActiveConversation(msg.instruction);
        break;
      case 'resolveToolApproval':
        this.resolveToolApproval(msg.requestId, msg.approved, msg.comment);
        break;
      case 'requestAttachment':
        this.attachContextFromEditor(msg.kind);
        break;
      case 'attachWorkspaceFile':
        await this.attachWorkspaceFile(msg.path);
        break;
      case 'searchWorkspaceFiles':
        await this.searchWorkspaceFiles(msg.query);
        break;
      case 'codeAction':
        await this.handleCodeAction(msg.action, msg.code, msg.language);
        break;
    }
  }

  public startNewConversation(): void {
    this.cancelGeneration();
    this.activeConversationId = null;
    this.activeTitle = null;
    this.lastMessageUuid = null;
    this.messages = [];
    this.contextTokens = null;
    this.error = null;
    this.emitState();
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
      allowedTools: options.allowedTools ? new Set(options.allowedTools) : undefined,
    });
  }

  public async refreshConversations(): Promise<void> {
    if (!(await this.tokenManager.hasToken())) {
      this.hasToken = false;
      this.emitState();
      return;
    }
    this.hasToken = true;
    try {
      const res = await this.client.listConversations(40, 0);
      this.conversations = res.conversations ?? [];
      this.error = null;
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    }
    this.emitState();
  }

  public async loadConversation(uuid: string): Promise<void> {
    this.cancelGeneration();
    this.error = null;
    try {
      const details = await this.client.getConversation(uuid);
      this.activeConversationId = details.uuid;
      this.activeTitle = details.title ?? null;
      this.messages = this.convertHistoryToUiMessages(details.messages ?? []);
      const last = details.messages?.[details.messages.length - 1];
      this.lastMessageUuid = last?.uuid ?? null;
      this.emitState();
      await this.refreshContextTokens();
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.emitState();
    }
  }

  public async deleteConversation(uuid: string): Promise<void> {
    try {
      await this.client.deleteConversation(uuid);
      this.conversations = this.conversations.filter((c) => c.uuid !== uuid);
      if (this.activeConversationId === uuid) {
        this.startNewConversation();
      } else {
        this.emitState();
      }
    } catch (err) {
      this.post({
        type: 'toast',
        level: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  public async renameConversation(uuid: string, title: string): Promise<void> {
    const trimmed = title.trim();
    if (!trimmed) {
      return;
    }
    try {
      const res = await this.client.updateTitle(uuid, trimmed);
      if (this.activeConversationId === uuid) {
        this.activeTitle = res.title;
      }
      const item = this.conversations.find((c) => c.uuid === uuid);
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
      const res = await this.client.compactConversation(this.activeConversationId, {
        instruction: instruction?.trim() || '',
      });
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
    this.emitState();

    return new Promise((resolve) => {
      this.approvalResolver = { requestId, resolve };
    });
  }

  private async sendUserMessage(
    text: string,
    attachments: UiAttachment[],
    options?: {
      displayTextOverride?: string;
      allowedTools?: ReadonlySet<string>;
    },
  ): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) {
      return;
    }
    if (this.isStreaming) {
      return;
    }

    if (!(await this.tokenManager.hasToken())) {
      this.hasToken = false;
      this.error = 'Сначала задайте API-ключ 1С:Напарник.';
      this.emitState();
      return;
    }

    const cfg = getConfig();
    this.error = null;
    this.isStreaming = true;
    this.activeAbortController = new AbortController();
    const signal = this.activeAbortController.signal;

    const attachmentBlocks = attachments.map((a) => a.content).join('\n\n');
    const fullPrompt = attachmentBlocks
      ? `${attachmentBlocks}\n\n${trimmed}`
      : trimmed;

    const displayUserText =
      options?.displayTextOverride ??
      (attachments.length > 0
        ? `${attachments.map((a) => `[${a.label}]`).join(' ')}\n\n${trimmed}`
        : trimmed);

    const isFirstMessage = this.activeConversationId === null;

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
        this.activeConversationId = created.uuid;
        this.lastMessageUuid = null;
      }

      const rawClientTools = cfg.enableTools
        ? this.toolRegistry.getClientToolDefinitions(options?.allowedTools)
        : undefined;
      const clientTools = rawClientTools && rawClientTools.length > 0 ? rawClientTools : undefined;

      let pendingToolCalls = await this.consumeStream(
        this.activeConversationId,
        {
          parent_uuid: this.lastMessageUuid,
          role: 'user',
          content: fullPrompt,
          tools: clientTools,
        },
        signal,
      );

      // Agentic tool call loop
      let loopGuard = 0;
      while (pendingToolCalls.length > 0 && !signal.aborted && loopGuard < 15) {
        loopGuard += 1;
        const toolResults = await this.executeToolCalls(pendingToolCalls, signal);
        if (signal.aborted) {
          break;
        }
        pendingToolCalls = await this.consumeStream(
          this.activeConversationId,
          {
            parent_uuid: this.lastMessageUuid,
            role: 'tool',
            content: toolResults,
          },
          signal,
        );
      }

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
      this.isStreaming = false;
      this.toolProgress = null;
      this.activeAbortController = null;
      for (const m of this.messages) {
        m.streaming = false;
      }
      this.emitState();
    }
  }

  private async consumeStream(
    conversationUuid: string,
    request: Parameters<NaparnikClient['streamMessage']>[1],
    signal: AbortSignal,
  ): Promise<ToolCall[]> {
    let pendingToolCalls: ToolCall[] = [];
    const streamingByUuid = new Map<string, UiMessage>();

    for await (const event of this.client.streamMessage(conversationUuid, request, signal)) {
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
        msg.id = event.uuid || msg.id;
        msg.content = event.content;
        msg.reasoningContent = event.reasoningContent || undefined;
        msg.toolCalls = event.toolCalls.length > 0 ? event.toolCalls : undefined;
        msg.streaming = false;

        if (event.toolCalls.length > 0) {
          msg.toolExecutions = event.toolCalls.map((tc) => ({
            toolCallId: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments,
            isServerTool: !this.toolRegistry.has(tc.function.name),
            status: 'pending_approval',
          }));
          pendingToolCalls = event.toolCalls;
        } else {
          pendingToolCalls = [];
        }

        this.emitState();
      }
    }

    return pendingToolCalls;
  }

  private async executeToolCalls(
    calls: ToolCall[],
    signal: AbortSignal,
  ): Promise<ToolContent[]> {
    const cfg = getConfig();
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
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

      const isClientTool = this.toolRegistry.has(call.function.name);

      if (!isClientTool) {
        // Server tool (MCP / system) — requires user confirmation: accepted | rejected
        this.updateToolExecutionStatus(call.id, 'pending_approval');
        const decision = await this.requestUserApproval(call, true);
        if (decision.approved) {
          this.updateToolExecutionStatus(call.id, 'accepted', 'Одобрено для выполнения на сервере');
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

      const isReadOnly = this.toolRegistry.isCallReadOnly(call);
      const isSelfConfirming = this.toolRegistry.isSelfConfirming(call.function.name);
      const needsConfirmation = !(isReadOnly && cfg.autoApproveReadOnlyTools);

      if (needsConfirmation && !isSelfConfirming) {
        // Self-confirming tools (edit_file, write_file, delete_file, propose_edit) show their own diff/modal dialog
        this.updateToolExecutionStatus(call.id, 'pending_approval');
        const decision = await this.requestUserApproval(call, false);
        if (!decision.approved) {
          this.updateToolExecutionStatus(call.id, 'rejected', decision.comment ?? 'Отклонено');
          results.push({
            tool_call_id: call.id,
            status: 'rejected',
            content: decision.comment?.trim() || null,
          });
          continue;
        }
      }

      this.updateToolExecutionStatus(call.id, 'running');
      const result = await this.toolRegistry.executeToolCall(call, {
        workspaceRoot,
        signal,
      });
      this.updateToolExecutionStatus(call.id, result.status, result.content ?? undefined);
      results.push(result);
    }

    return results;
  }

  private updateToolExecutionStatus(
    toolCallId: string,
    status: UiToolExecution['status'],
    result?: string | null,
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
      const res = await this.client.generateTitle(conversationUuid);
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
    if (!this.activeConversationId) {
      this.contextTokens = null;
      return;
    }
    try {
      this.contextTokens = await this.client.getContextTokens(this.activeConversationId);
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
        result.push({
          id: m.uuid,
          role: 'user',
          content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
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
            isServerTool: !this.toolRegistry.has(tc.function.name),
            status: 'ok',
          };
          execByToolCallId.set(tc.id, exec);
          return exec;
        });

        result.push({
          id: m.uuid,
          role: 'assistant',
          content: contentObj.content ?? '',
          reasoningContent: contentObj.reasoning_content ?? undefined,
          toolCalls,
          toolExecutions,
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

  private attachContextFromEditor(kind: 'file' | 'selection' | 'diagnostics'): void {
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
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceRoot) {
      return;
    }
    try {
      const fullPath = resolveWorkspacePath(workspaceRoot, relPath);
      const raw = await fs.readFile(fullPath, 'utf8');
      const truncated = raw.length > 16000 ? `${raw.slice(0, 16000)}\n// ... (файл обрезан)` : raw;
      const ext = path.extname(relPath).replace('.', '') || 'bsl';
      this.post({
        type: 'attachmentAdded',
        attachment: {
          id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          label: `@${relPath}`,
          kind: 'file',
          content: `Файл \`${relPath}\`:\n\`\`\`${ext}\n${truncated}\n\`\`\``,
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
    const pattern = query.trim() ? `**/*${query.trim()}*` : '**/*.{bsl,os,xml,mdo,md,json,ts,js}';
    const uris = await vscode.workspace.findFiles(
      pattern,
      '**/{node_modules,.git,dist,out}/**',
      25,
    );
    const files = uris
      .map((u) => vscode.workspace.asRelativePath(u, false).replace(/\\/g, '/'))
      .sort((a, b) => a.localeCompare(b, 'ru'));
    this.post({ type: 'workspaceFiles', files });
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
        `1С:Напарник — Сравнение с ${fileName}`,
      );
    }
  }
}
