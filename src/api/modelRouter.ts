import { randomUUID } from 'node:crypto';
import { selectActiveBranchMessages, selectTalksBranchMessages } from './chatApiHelpers';
import { contextFrom, preview, Thread, ThreadStore } from './history';
import { CompletionOptions, LlmProvider, modelLabel, NaparnikProvider, providerIdentity } from './provider';
import { continuation, transcript } from './transcript';
import type { TalksResume, TalksView, TalksViewEvents } from './talksView';
import type { StreamEvent } from './sse';
import { NaparnikApiError } from './types';
import type {
  ClientTool, CompactRequest, CompactResponse, ConversationMessage,
  ConversationSource, ConversationSummary, CreateConversationRequest, CreateConversationResponse,
  SendMessageRequest, ToolContent,
} from './types';

export type BranchChoice = 'original' | 'new' | 'cancel';
type ResolveBranch = (canBranch: boolean) => Promise<BranchChoice>;

// GetProjects reports the session to its own talks service. Never copy that
// value into a transcript which may be persisted or shared across providers.
function historyResult(result: ToolContent): ToolContent {
  const raw = result.content;
  if (typeof raw !== 'string' || !raw.includes('"session_id"')) return result;
  let projects;
  try { projects = JSON.parse(raw); } catch { return result; }
  if (!Array.isArray(projects) || !projects.some(p => typeof p?.path === 'string' &&
      typeof p?.session_id === 'string' && typeof p?.is_current === 'boolean')) return result;
  for (const project of projects) if (project && typeof project === 'object') delete project.session_id;
  return { ...result, content: JSON.stringify(projects) };
}

function historyContent(content: ConversationMessage['content']) {
  if (Array.isArray(content)) return content.map(historyResult);
  return content && typeof content === 'object' && 'tool_call_id' in content ? historyResult(content) : content;
}

function now() { return new Date().toISOString(); }

export class ModelRouter {
  private lifetime = new AbortController();
  private view?: TalksView;
  get talksView() { return this.view; }
  private tools = new Map<string, ClientTool[]>();

  constructor(
    private provider: LlmProvider,
    private store: ThreadStore,
    private readonly resolveBranch: ResolveBranch = async () => 'cancel',
    private readonly parent?: AbortSignal,
  ) {}

  get profile() { return this.provider.profile; }
  get label() { return modelLabel(this.profile); }
  private get providerId() { return providerIdentity(this.profile); }
  get talksIdentity() { return this.native ? this.server.talksIdentity : undefined; }
  get defaultSource() { return this.native ? this.server.defaultSource : undefined; }
  get native() { return this.provider instanceof NaparnikProvider; }
  get signal() { return this.parent ?? this.lifetime.signal; }

  private get server(): NaparnikProvider {
    if (!(this.provider instanceof NaparnikProvider)) throw new Error('Функция доступна только для Напарника.');
    return this.provider;
  }

  private scoped(other?: AbortSignal) {
    const signal = other ? AbortSignal.any([this.signal, other]) : this.signal;
    signal.throwIfAborted();
    return signal;
  }

  /** Headless skills share credentials and cancellation, never the project transcript. */
  temporary(): ModelRouter {
    return new ModelRouter(this.provider, new ThreadStore(), undefined, this.signal);
  }

  openTalksView(events: TalksViewEvents, resume?: TalksResume) {
    if (!this.parent && !this.signal.aborted && this.defaultSource === 'chat_api') {
      this.view ??= this.server.createTalksView(events, resume);
    }
  }

  closeTalksView() {
    this.view?.close();
    this.view = undefined;
  }

  stop() {
    this.closeTalksView();
    this.lifetime.abort();
  }

  async switchTo(provider: LlmProvider, activeId?: string | null, nextStore?: ThreadStore) {
    this.stop();
    try {
      if (activeId && !nextStore && !this.parent) {
        const t = await this.store.get(activeId);
        if (t && !t.local && (this.profile.id !== provider.profile.id ||
            this.profile.baseUrl !== provider.profile.baseUrl)) {
          try {
            await this.store.save({ ...t, local: true });
          } catch (err) {
            await this.store.save(t);
            throw err;
          }
        }
      }
      if (nextStore) this.store = nextStore;
      this.tools.clear();
      this.provider = provider;
    } finally {
      this.lifetime = new AbortController();
    }
  }

  validateConnection(signal?: AbortSignal) { return this.provider.validateConnection(this.scoped(signal)); }
  getBudget(signal?: AbortSignal) { return this.server.getUsage(this.scoped(signal)); }

  async completeOnce(prompt: string, options?: CompletionOptions) {
    const signal = this.scoped(options?.signal);
    const result = await this.provider.completeOnce(prompt, { ...options, signal });
    signal.throwIfAborted();
    return result;
  }

  async createConversation(options: CreateConversationRequest = {}, cancel?: AbortSignal): Promise<CreateConversationResponse> {
    const signal = this.scoped(cancel);
    const created = this.native ? await this.server.createConversation(options, signal) : undefined;
    signal.throwIfAborted();
    const uuid = created?.uuid ?? 'local-' + randomUUID();
    const thread: Thread = {
      uuid, create_time: created?.create_time ?? now(), last_activity: now(),
      title: options.title, messages: [], local: !created, source: created?.source,
      remote: created && {
        id: uuid, source: created.source!, baseUrl: this.profile.baseUrl, tip: null, synced: 0,
      },
    };
    await this.store.save(thread);
    signal.throwIfAborted();
    return { uuid, create_time: thread.create_time, source: thread.source };
  }

  async listConversations(limit = 100, offset = 0, cancel?: AbortSignal, localOnly = false, quiet = false, more = false) {
    const view = this.view;
    const signal = this.scoped(cancel);
    const local = await this.store.list();
    view?.signal.throwIfAborted();
    signal.throwIfAborted();
    const items: ConversationSummary[] = local.map(preview);
    if (this.native && !localOnly) {
      try {
        const result = this.defaultSource === 'chat_api'
          ? { conversations: await this.server.listChatApiConversations(limit, offset, signal, view, quiet, more) }
          : await this.server.listConversations(limit, offset, signal);
        signal.throwIfAborted();
        const hidden = new Set(local.flatMap(t => [t.uuid, t.remote?.id]));
        items.push(...result.conversations.filter(c => !hidden.has(c.uuid)));
      } catch (e) {
        if (!items.length || signal.aborted) throw e;
      }
    }
    return { conversations: items.sort((a, b) => Date.parse(b.last_activity) - Date.parse(a.last_activity)) };
  }

  async listArchivedConversations() {
    if (!this.native) return [];
    const signal = this.scoped();
    const local = await this.store.list();
    signal.throwIfAborted();
    const archived = await this.server.listArchivedConversations(signal, this.view);
    return archived.filter(a => !local.some(t => t.remote?.id === a.uuid));
  }

  async getConversation(uuid: string, cancel?: AbortSignal, source?: ConversationSource,
    onFailure?: (error: unknown) => void): Promise<Thread> {
    const signal = this.scoped(cancel);
    const existing = await this.store.get(uuid);
    signal.throwIfAborted();
    if (existing?.local) return existing;
    const target = source ?? existing?.remote?.source;
    const page = onFailure && (target ?? this.defaultSource) === 'chat_api' ? this.view : undefined;
    if (page && existing?.source === 'chat_api' && await page.freshSnapshot(existing)) {
      signal.throwIfAborted();
      return existing;
    }
    const load = () => this.server.getConversation(uuid, signal, target);
    const data = page && onFailure
      ? await page.loadConversation(load, signal, onFailure)
      : await load();
    signal.throwIfAborted();
    if (this.parent && source === 'chat_api' && (data.source !== source || data.uuid !== uuid))
      throw Error('Сервис вернул другой диалог.');
    const select = data.source === 'chat_api' ? selectTalksBranchMessages : selectActiveBranchMessages;
    const messages = select(data.messages, data.current_branch_uuid).map(m => ({
      ...m, ...(data.source === 'chat_api' && m.role === 'tool' && { content: historyContent(m.content) }),
      providerId: this.providerId, modelLabel: m.role === 'assistant' ? this.label : undefined,
    }));
    const t: Thread = {
      uuid, messages, title: data.title, create_time: data.create_time, last_activity: now(),
      ...(data.is_subagent && { is_subagent: true, parent_uuid: data.parent_uuid }),
      local: false, source: data.source, details: data.details, context_tokens: data.context_tokens,
      remote: { id: uuid, baseUrl: this.profile.baseUrl, source: data.source!,
        tip: messages.at(-1)?.uuid ?? null, synced: messages.length },
    };
    await this.store.save(t);
    if (!signal.aborted && data.source === 'chat_api') page?.rememberSnapshot(t);
    return t;
  }

  async deleteConversation(id: string, cancel?: AbortSignal, source?: ConversationSource, serverOnly = false) {
    const signal = this.scoped(cancel);
    const thread = await this.store.get(id);
    signal.throwIfAborted();
    if (thread?.local) {
      if (serverOnly) {
        const remote = thread.remote;
        if (!remote || remote.baseUrl !== this.profile.baseUrl) throw new Error('Нет привязки к этому серверу.');
        await this.server.deleteConversation(remote.id, signal, remote.source);
        signal.throwIfAborted();
        delete thread.remote;
        return this.store.save(thread);
      }
    } else {
      await this.server.deleteConversation(id, signal, source ?? thread?.remote?.source);
    }
    signal.throwIfAborted();
    this.tools.delete(id);
    await this.store.remove(id);
  }

  async updateTitle(id: string, title: string, cancel?: AbortSignal, source?: ConversationSource) {
    const signal = this.scoped(cancel);
    const t = await this.store.get(id);
    signal.throwIfAborted();
    if (!t?.local) await this.server.updateTitle(id, title, signal, source ?? t?.remote?.source);
    signal.throwIfAborted();
    if (t) {
      t.title = title;
      await this.store.save(t);
    }
    return { title };
  }

  async generateTitle(id: string, cancel?: AbortSignal, source?: ConversationSource) {
    const signal = this.scoped(cancel);
    const t = await this.store.get(id);
    signal.throwIfAborted();
    if (t?.local) return { title: t.title || 'Диалог' };
    const result = await this.server.generateTitle(id, signal, source);
    if (t && !signal.aborted) t.title = result.title;
    return result;
  }

  async likeMessage(id: string, messageId: string, score: 1 | -1 | 0) {
    const signal = this.scoped();
    await this.server.likeMessage(id, messageId, score, signal);
    if (!this.view || signal.aborted) return;
    const t = await this.store.get(id);
    if (signal.aborted || t?.local || t?.source !== 'chat_api') return;
    const message = t.messages.find(m => m.uuid === messageId && m.role === 'assistant');
    if (message) {
      message.feedbacks = (message.feedbacks ?? []).filter(f => f.type !== 'like');
      if (score) message.feedbacks.push({ type: 'like', content: { score } });
    }
  }

  async getConversationToolNames(id: string, cancel: AbortSignal) {
    const signal = this.scoped(cancel);
    const thread = await this.store.get(id);
    signal.throwIfAborted();
    if (thread?.local) return [];
    return this.server.getConversationToolNames(id, signal);
  }

  getContextTokens(id: string, branch: string, cancel?: AbortSignal, source?: ConversationSource) {
    return this.server.getContextTokens(id, branch, this.scoped(cancel), source);
  }

  async compactConversation(id: string, req: CompactRequest, cancel?: AbortSignal, source?: ConversationSource): Promise<CompactResponse> {
    const signal = this.scoped(cancel);
    const t = await this.store.get(id);
    signal.throwIfAborted();
    if (!t?.local) {
      if (t) this.view?.forgetSnapshot(t);
      return this.server.compactConversation(id, req, signal, source);
    }
    const count = t.messages.length;
    let text = req.instruction?.trim();
    if (this.native && !text) throw new Error('Введите краткую сводку вручную.');
    if (!text) {
      const prompt = 'Кратко перескажи историю с целями, решениями, изменениями файлов и текущей задачей. Ничего не выполняй.\n' +
        transcript(contextFrom(t));
      text = (await this.completeOnce(prompt, { signal, deleteAfter: true })).text;
    }
    signal.throwIfAborted();
    if (!text) throw new Error('Нужен текст сводки.');
    if ((await this.store.get(id)) !== t) throw new Error('Диалог уже удалён.');
    signal.throwIfAborted();
    t.summary = { count, text };
    await this.store.save(t);
    return { success: true, result: { status: 'compact_finished' } };
  }

  private async ensureBranch(t: Thread, signal: AbortSignal) {
    if (!t.local) return;
    let create = !t.remote;
    if (t.remote) {
      const r = t.remote;
      let matches = false;
      let canBranch = false;
      if (r.baseUrl === this.profile.baseUrl) {
        try {
          const data = await this.server.getConversation(r.id, signal, r.source);
          const sameSource = data.source === r.source;
          // Detect remote changes against the exact server anchor before replaying local history.
          const tip = selectActiveBranchMessages(data.messages, data.current_branch_uuid).at(-1)?.uuid ?? null;
          matches = sameSource && tip === r.tip;
          canBranch = sameSource && r.source === 'chat_api' && !!r.tip &&
            data.messages.some(message => message.uuid === r.tip);
        } catch (e) {
          if (!(e instanceof NaparnikApiError) || e.statusCode !== 404) throw e;
        }
        signal.throwIfAborted();
      }
      if (!matches) {
        const choice = await this.resolveBranch(canBranch);
        signal.throwIfAborted();
        if (choice === 'cancel' || (choice === 'original' && !canBranch)) {
          throw new Error('Отправка отменена. История сохранена в Кенте.');
        }
        create = choice === 'new';
      }
    }
    if (create) {
      const remote = await this.server.createConversation({ title: t.title }, signal);
      signal.throwIfAborted();
      t.remote = { id: remote.uuid, source: remote.source!, baseUrl: this.profile.baseUrl, tip: null, synced: 0 };
      await this.store.save(t);
    }
  }

  uploadTalksAttachment(name: string, file: Blob, cancel?: AbortSignal) {
    return this.server.uploadTalksAttachment(name, file, this.scoped(cancel));
  }

  async rememberResults(id: string, content: ToolContent[]) {
    const store = this.store;
    const t = await store.get(id);
    if (!t || !content.length) return;
    t.messages.push({ uuid: randomUUID(), role: 'tool', content: t.remote?.source === 'chat_api' ? content.map(historyResult) : content,
      parent_uuid: t.messages.at(-1)?.uuid ?? null });
    t.last_activity = now();
    await store.save(t);
  }

  async *streamMessage(id: string, req: SendMessageRequest, cancel?: AbortSignal): AsyncGenerator<StreamEvent> {
    const signal = this.scoped(cancel);
    const t = await this.store.get(id);
    signal.throwIfAborted();
    if (!t) throw new Error('Диалог недоступен в этом проекте. Откройте его заново.');
    if (req.source_run_uuid && (t.local || t.remote?.source !== 'chat_api' || t.remote.tip !== req.parent_uuid))
      throw Error('Изменилась ветка диалога подагента.');
    const isUser = (req.role ?? 'user') === 'user';
    if (req.regenerate && (t.local || !this.native)) throw new Error('Перегенерация недоступна в смешанном диалоге.');
    if (this.native && isUser && !req.regenerate) await this.ensureBranch(t, signal);
    signal.throwIfAborted();
    if (isUser) this.tools.set(id, req.tools ?? []);
    const pending: ConversationMessage = {
      role: req.role ?? 'user', uuid: randomUUID(), parent_uuid: t.messages.at(-1)?.uuid ?? null,
      content: req.content ?? '', displayText: req.displayText, providerId: this.providerId,
    };
    const remote = this.native ? t.remote : undefined;
    if (remote?.source === 'chat_api' && !isUser) pending.content = historyContent(pending.content);
    const request = remote ? {
      ...req, parent_uuid: req.regenerate ? req.parent_uuid : remote.tip,
      ...(remote.source === 'chat_api' && !t.local && isUser && !req.regenerate && !req.source_run_uuid && {
        previousParents: t.messages.slice(0, remote.synced - 1).reverse()
          .filter(m => m.role === 'assistant' && !!m.uuid && m.uuid !== remote.tip)
          .map(m => m.uuid).slice(0, 5),
      }),
      content: isUser && !req.regenerate && (remote.source !== 'chat_api' || t.local)
        ? continuation(contextFrom(t, remote.synced), String(req.content ?? '')) : req.content,
    } : { ...req, history: contextFrom(t), tools: this.profile.tools ? this.tools.get(id) : undefined };
    let appended = !!req.regenerate;
    const append = (messageId?: string) => {
      if (appended) return;
      if (messageId) pending.uuid = messageId;
      t.messages.push(pending);
      appended = true;
      if (isUser && !t.title && t.local) {
        t.title = (req.displayText || String(req.content)).replace(/\s+/g, ' ').trim().slice(0, 80);
      }
    };
    // A tool result describes an action that may already have written files. Keep it even if the next request fails.
    if (!isUser) {
      append();
      await this.store.save(t);
    }
    signal.throwIfAborted();
    const provider = this.provider;
    const label = this.label;
    for await (const event of provider.streamMessage(remote?.id ?? id, request, signal, remote?.source)) {
      signal.throwIfAborted();
      if (event.type === 'echo' || event.type === 'assistant_final' || event.type === 'tool_result') {
        if (remote?.source === 'chat_api' && event.type === 'echo' && event.role === pending.role) {
          pending.uuid = event.uuid;
          pending.parent_uuid = event.parentUuid;
        }
        append(event.type === 'echo' ? event.uuid : undefined);
        if (event.type === 'assistant_final') {
          if (remote?.source === 'chat_api' && !t.local) {
            const count = event.usage?.total_tokens ?? event.usage?.prompt_tokens;
            const limit = event.details?.max_context_length ?? t.context_tokens?.max_context_length;
            if (count !== undefined && limit) t.context_tokens = { token_count: count, max_context_length: limit };
            if (req.plan_file_path) t.details = { ...t.details, plan_file_path: req.plan_file_path,
              plan_file_exists: req.plan_file_exists };
          }
          if (req.regenerate) {
            const index = t.messages.findIndex(m => m.uuid === req.parent_uuid);
            if (index >= 0) t.messages.splice(index + 1);
          }
          t.messages.push({
            uuid: event.uuid, parent_uuid: (remote?.source === 'chat_api' ? event.parentUuid : null) ??
              t.messages.at(-1)?.uuid ?? null, role: 'assistant',
            providerId: this.providerId, modelLabel: label,
            content: { content: event.content, reasoning_content: event.reasoningContent, tool_calls: event.toolCalls },
          });
        } else if (event.type === 'tool_result') {
          // talks may echo the members of a submitted batch as separate messages.
          // Keep unsent/unacknowledged results for recovery, but never store a result twice.
          if (remote?.source === 'chat_api' && pending.role === 'tool' && Array.isArray(pending.content)) {
            const index = t.messages.indexOf(pending);
            const rest = pending.content.filter(item => item.tool_call_id !== event.toolContent.tool_call_id);
            if (index >= 0 && rest.length !== pending.content.length) {
              if (rest.length) pending.content = rest;
              else t.messages.splice(index, 1);
            }
          }
          t.messages.push({ uuid: event.uuid, parent_uuid: event.parentUuid, role: 'tool',
            content: remote?.source === 'chat_api' ? historyResult(event.toolContent) : event.toolContent });
        }
        if (remote && event.uuid) {
          remote.tip = event.uuid;
          remote.synced = t.messages.length;
        }
        t.last_activity = now();
        await this.store.save(t);
        signal.throwIfAborted();
      }
      yield event;
    }
  }
}
