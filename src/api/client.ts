import { setTimeout as sleep } from 'node:timers/promises';
import { createTalksBody, talksLanguage, talksMessage } from './talks';
import { TalksView, type TalksFolders, type TalksResume, type TalksViewEvents } from './talksView';
import { streamTalks } from './talksStream';
import { TalksAttachments, validAttachmentId } from './talksAttachments';
import { TalksProject, TalksSession } from './talksSession';
import type { TalksIds } from './talksIds';
import { interpretMessageStream, parseSseJsonStream, StreamEvent } from './sse';
import {
  ApiErrorResponse,
  ApiMode,
  BudgetResponse,
  CompactRequest,
  CompactResponse,
  ContextTokensResponse,
  ConversationDetails,
  ConversationSource,
  ConversationSummary,
  CreateConversationRequest,
  CreateConversationResponse,
  ListConversationsResponse,
  NaparnikApiError,
  SendMessageRequest,
  TitleResponse,
  UiLanguage,
} from './types';

export interface NaparnikClientOptions {
  getBaseUrl: () => string;
  getToken: () => Promise<string | undefined>;
  getApiMode?: () => ApiMode;
  getUiLanguage?: () => UiLanguage;
  fetchImpl?: typeof fetch;
  getProject?: () => TalksProject | undefined;
  getWorkspace?: () => TalksProject['workspace'];
  talksIds?: TalksIds;
}

function toTimestamp(value?: string): number {
  if (!value) {
    return 0;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

export class NaparnikClient {
  private readonly getBaseUrl: () => string;
  private readonly getToken: () => Promise<string | undefined>;
  private readonly getApiMode: () => ApiMode;
  private readonly getUiLanguage: () => UiLanguage;
  private readonly fetchImpl: typeof fetch;
  private readonly session: TalksSession;
  private attachments?: TalksAttachments;
  get talksIdentity() { return this.session.current; }
  get defaultSource() { return this.resolvePrimarySource(); }

  constructor(options: NaparnikClientOptions) {
    this.getBaseUrl = options.getBaseUrl;
    this.getToken = options.getToken;
    this.getApiMode = options.getApiMode ?? (() => 'public_v1');
    this.getUiLanguage = options.getUiLanguage ?? (() => 'ru');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.session = new TalksSession(options.getProject, options.talksIds, options.getWorkspace);
  }

  private resolvePrimarySource(explicit?: ConversationSource): ConversationSource {
    if (explicit) {
      return explicit;
    }
    return this.getApiMode() === 'public_v1' ? 'public_v1' : 'chat_api';
  }

  private buildUrl(path: string, query?: Record<string, string | number | undefined>): string {
    const base = this.getBaseUrl().replace(/\/+$/, '');
    const url = new URL(`${base}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url.toString();
  }

  private async getAuthHeaders(
    source: ConversationSource,
    extra?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<Record<string, string>> {
    const token = await this.getToken();
    if (!token) {
      throw new NaparnikApiError(401, 'no_token', 'API key is not configured');
    }
    if (source === 'chat_api') {
      return {
        Authorization: token,
        'Session-Id': await this.session.get(this.getBaseUrl().replace(/\/+$/, ''), token, this.getUiLanguage(), this.fetchImpl, signal),
        ...extra,
      };
    }
    return {
      Authorization: `Bearer ${token}`,
      ...extra,
    };
  }

  private async throwResponseError(response: Response): Promise<never> {
    let errorType = 'http_error';
    let rawError: string | Record<string, unknown> = response.statusText || `HTTP ${response.status}`;

    try {
      const text = await response.text();
      if (text) {
        try {
          const parsed = JSON.parse(text) as Partial<ApiErrorResponse>;
          if (parsed.error_type) {
            errorType = parsed.error_type;
          }
          if (parsed.error !== undefined) {
            rawError = parsed.error;
          } else {
            rawError = text;
          }
        } catch {
          rawError = text;
        }
      }
    } catch {
      // Ignore body read failure and fall back to HTTP status
    }

    throw new NaparnikApiError(response.status, errorType, rawError);
  }

  private async requestJson<T>(
    source: ConversationSource,
    method: string,
    path: string,
    options?: {
      query?: Record<string, string | number | undefined>;
      body?: unknown;
      signal?: AbortSignal;
      onTalksToken?: boolean;
      userParameters?: boolean;
    },
  ): Promise<T> {
    const headers = await this.getAuthHeaders(
      source,
      source === 'chat_api' || options?.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      options?.signal,
    );

    // wink sets the token first. Its list listeners run before setSessionId,
    // even though Java has already obtained the project session at this point.
    if (source === 'chat_api' && options?.onTalksToken) headers['Session-Id'] = '';
    options?.signal?.throwIfAborted();
    const url = this.buildUrl(path, options?.query);
    const response = await this.fetchImpl(url, {
      method,
      redirect: 'error',
      headers,
      body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options?.signal,
    });

    if (!response.ok) {
      await this.throwResponseError(response);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const text = await response.text();
    if (!text.trim()) {
      return undefined as T;
    }
    const data = JSON.parse(text) as T;

    // The web client requests the session parameters after createChat and loadChat only.
    if (source === 'chat_api' && options?.userParameters && !options.signal?.aborted && url === this.buildUrl(path, options.query)) {
      if (headers['Session-Id']) {
        void this.fetchImpl(this.buildUrl('/chat_api/v1/conversations/user_parameters'), {
          method: 'GET', redirect: 'error', signal: options.signal,
          headers: { Authorization: headers.Authorization, 'Session-Id': headers['Session-Id'] },
        }).then(r => r.json()).catch(() => undefined);
      }
      if (method === 'GET') {
        const chat = data as ConversationDetails;
        if (Array.isArray(chat?.messages)) this.talksAttachments(headers).hydrate(chat.messages, options.signal);
      }
    }
    return data;
  }

  private endpointPrefix(source: ConversationSource): string {
    return source === 'chat_api' ? '/chat_api/v1' : '/public/v1';
  }

  public async createConversation(
    request: CreateConversationRequest = {},
    signal?: AbortSignal,
    explicitSource?: ConversationSource,
  ): Promise<CreateConversationResponse> {
    const source = this.resolvePrimarySource(explicitSource);
    const res = await this.requestJson<CreateConversationResponse>(
      source, 'POST', source === 'chat_api' ? '/chat_api/v1/conversations/' : '/public/v1/conversations',
      { body: source === 'chat_api' ? createTalksBody(request, this.getUiLanguage()) : request, signal, userParameters: true },
    );
    return { ...res, source };
  }

  createTalksView(events: TalksViewEvents, resume?: TalksResume) {
    const base = this.getBaseUrl().replace(/\/+$/, '');
    return new TalksView(base, this.fetchImpl, this.getToken, () => talksLanguage(this.getUiLanguage()),
      (token, signal) => this.session.get(base, token, this.getUiLanguage(), this.fetchImpl, signal), events, resume,
      (token, signal) => this.session.startWorkspace(base, token, this.getUiLanguage(), this.fetchImpl, signal));
  }

  public async listChatApiConversations(
    limit = 100,
    offset = 0,
    signal?: AbortSignal,
    view?: TalksView,
    quiet = false,
    more = false,
  ): Promise<ConversationSummary[]> {
    const clampedLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const clampedOffset = Math.max(0, Math.floor(offset));
    const { main, folders } = view && !clampedOffset
      ? await view.list(clampedLimit, quiet, more)
      : await this.loadPage(clampedLimit, clampedOffset, signal);
    signal?.throwIfAborted();
    return this.mergeChats(main, folders);
  }

  private async loadPage(clampedLimit: number, offset: number, signal?: AbortSignal) {
    const uiLanguage = talksLanguage(this.getUiLanguage());
    const onTalksToken = offset === 0 && !this.session.current;
    const folders = async () => {
      if (offset !== 0) return { folders: [], chats: [] };
      const path = '/chat_api/v1/conversations/folders';
      const first = await this.requestJson<TalksFolders>('chat_api', 'GET', path, { signal, onTalksToken })
        .catch(error => {
          if (!onTalksToken || !this.session.current || signal?.aborted) throw error;
          return undefined;
        });
      // The token and session listeners coalesce the list GET. Folders reload
      // when a non-empty project session becomes available.
      if (!onTalksToken || !this.session.current) return first;
      return this.requestJson<TalksFolders>('chat_api', 'GET', path, { signal }).catch(() => first);
    };

    const [mainRes, foldersRes] = await Promise.allSettled([
      this.requestJson<ListConversationsResponse>('chat_api', 'GET', '/chat_api/v1/conversations/', {
        query: { limit: clampedLimit + 1, offset, ui_language: uiLanguage },
        signal, onTalksToken,
      }),
      folders(),
    ]);

    signal?.throwIfAborted();
    if (mainRes.status === 'rejected') {
      throw mainRes.reason;
    }

    return { main: mainRes.value, folders: foldersRes.status === 'fulfilled' ? foldersRes.value : undefined };
  }

  private mergeChats(main: ListConversationsResponse, folders?: TalksFolders) {
    const folderTitles = new Map<string, string>();
    const combined: ConversationSummary[] = [];

    if (folders) {
      for (const f of folders.folders ?? []) {
        if (f?.uuid) {
          folderTitles.set(f.uuid, f.title?.trim() || 'Папка');
        }
      }
      for (const c of folders.chats ?? []) {
        combined.push(c);
      }
    }

    const rawMain: ConversationSummary[] = Array.isArray(main) ? main
      : Array.isArray(main?.conversations) ? main.conversations : [];

    for (const item of rawMain) {
      if (item?.ui_group === 'folder' && item.uuid) {
        folderTitles.set(item.uuid, item.title?.trim() || 'Папка');
        continue;
      }
      combined.push(item);
    }

    const deduped = new Map<string, ConversationSummary>();
    for (const item of combined) {
      if (!item?.uuid || item.is_subagent || item.ui_group === 'folder') {
        continue;
      }
      const folderTitle = item.parent_uuid ? folderTitles.get(item.parent_uuid) : undefined;
      deduped.set(item.uuid, {
        ...item,
        last_activity: item.last_activity || item.create_time,
        folder_title: folderTitle ?? item.folder_title,
        source: 'chat_api',
      });
    }

    return [...deduped.values()].sort(
      (a, b) =>
        toTimestamp(b.last_activity || b.create_time) -
        toTimestamp(a.last_activity || a.create_time),
    );
  }

  public async listArchivedConversations(signal?: AbortSignal, view?: TalksView): Promise<ConversationSummary[]> {
    const res = await this.requestJson<ListConversationsResponse>(
      'chat_api',
      'GET',
      '/chat_api/v1/conversations/archived' + (view?.workspaces.suffix('?') ?? ''),
      { signal: signal && view ? AbortSignal.any([signal, view.signal]) : signal ?? view?.signal },
    );
    const items = Array.isArray(res)
      ? (res as unknown as ConversationSummary[])
      : Array.isArray(res?.conversations)
        ? res.conversations
        : [];

    return items
      .filter((c) => c?.uuid && !c.is_subagent && c.ui_group !== 'folder')
      .map((c) => ({
        ...c,
        last_activity: c.last_activity || c.create_time,
        ui_group: 'archived',
        source: 'chat_api' as const,
      }))
      .sort(
        (a, b) =>
          toTimestamp(b.last_activity || b.create_time) -
          toTimestamp(a.last_activity || a.create_time),
      );
  }

  private async listPublicApiConversations(
    limit = 100,
    offset = 0,
    signal?: AbortSignal,
  ): Promise<ConversationSummary[]> {
    const clampedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const clampedOffset = Math.max(0, Math.floor(offset));
    const res = await this.requestJson<ListConversationsResponse>(
      'public_v1',
      'GET',
      '/public/v1/conversations',
      {
        query: { limit: clampedLimit, offset: clampedOffset },
        signal,
      },
    );
    const items = Array.isArray(res)
      ? (res as unknown as ConversationSummary[])
      : Array.isArray(res?.conversations)
        ? res.conversations
        : [];
    return items.map((c) => ({
      ...c,
      last_activity: c.last_activity || c.create_time,
      source: 'public_v1' as const,
    }));
  }

  public async listConversations(
    limit = 100,
    offset = 0,
    signal?: AbortSignal,
  ): Promise<ListConversationsResponse> {
    const mode = this.getApiMode();

    if (mode === 'public_v1') {
      const conversations = await this.listPublicApiConversations(limit, offset, signal);
      return { conversations };
    }

    if (mode === 'chat_api') {
      const conversations = await this.listChatApiConversations(limit, offset, signal);
      return { conversations };
    }

    // auto mode: load both EDT/web chat dialogs (/chat_api/v1) and Public API dialogs (/public/v1)
    const [chatApiRes, publicApiRes] = await Promise.allSettled([
      this.listChatApiConversations(limit, offset, signal),
      this.listPublicApiConversations(limit, offset, signal),
    ]);

    if (chatApiRes.status === 'rejected' && publicApiRes.status === 'rejected') {
      throw chatApiRes.reason;
    }

    const merged = new Map<string, ConversationSummary>();
    if (publicApiRes.status === 'fulfilled') {
      for (const item of publicApiRes.value) {
        merged.set(item.uuid, item);
      }
    }
    if (chatApiRes.status === 'fulfilled') {
      for (const item of chatApiRes.value) {
        merged.set(item.uuid, item);
      }
    }

    const sorted = [...merged.values()].sort(
      (a, b) =>
        toTimestamp(b.last_activity || b.create_time) -
        toTimestamp(a.last_activity || a.create_time),
    );
    return { conversations: sorted };
  }

  public async getConversationToolNames(uuid: string, signal: AbortSignal): Promise<string[]> {
    const headers = await this.getAuthHeaders('chat_api', { Accept: 'application/json' }, signal);
    const url = this.buildUrl(this.endpointPrefix('chat_api') + '/conversations/' + encodeURIComponent(uuid) + '/tools');
    const response = await this.fetchImpl(url, { method: 'GET', redirect: 'error', headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
    if (!response.ok) {
      await response.body?.cancel();
      return [];
    }
    const data = await response.json() as { tools?: { name?: unknown }[] };
    return Array.isArray(data?.tools) ? data.tools.flatMap(t => typeof t?.name === 'string' && t.name ? [t.name] : []) : [];
  }

  public async getConversation(
    conversationUuid: string,
    signal?: AbortSignal,
    explicitSource?: ConversationSource,
  ): Promise<ConversationDetails> {
    const source = this.resolvePrimarySource(explicitSource);
    const res = await this.requestJson<ConversationDetails>(source, 'GET',
      `${this.endpointPrefix(source)}/conversations/${encodeURIComponent(conversationUuid)}`, { signal, userParameters: true });
    return { ...res, source };
  }

  public async deleteConversation(
    conversationUuid: string,
    signal?: AbortSignal,
    explicitSource?: ConversationSource,
  ): Promise<void> {
    const source = this.resolvePrimarySource(explicitSource);
    await this.requestJson<void>(source, 'DELETE',
      `${this.endpointPrefix(source)}/conversations/${encodeURIComponent(conversationUuid)}`, { signal });
  }

  public async generateTitle(
    conversationUuid: string,
    signal?: AbortSignal,
    explicitSource?: ConversationSource,
  ): Promise<TitleResponse> {
    const target = this.resolvePrimarySource(explicitSource);
    const prefix = this.endpointPrefix(target);
    return this.requestJson<TitleResponse>(
      target,
      'POST',
      `${prefix}/conversations/${encodeURIComponent(conversationUuid)}/title`,
      { signal },
    );
  }

  public async updateTitle(
    conversationUuid: string,
    title: string,
    signal?: AbortSignal,
    explicitSource?: ConversationSource,
  ): Promise<TitleResponse> {
    const target = this.resolvePrimarySource(explicitSource);
    const prefix = this.endpointPrefix(target);
    const res = await this.requestJson<TitleResponse | undefined>(
      target,
      'PUT',
      `${prefix}/conversations/${encodeURIComponent(conversationUuid)}/title`,
      { body: { title }, signal },
    );
    return res && typeof res.title === 'string' ? res : { title };
  }

  public async getContextTokens(
    conversationUuid: string,
    branch = 'latest',
    signal?: AbortSignal,
    explicitSource?: ConversationSource,
  ): Promise<ContextTokensResponse> {
    const target = this.resolvePrimarySource(explicitSource);
    const prefix = this.endpointPrefix(target);
    return this.requestJson<ContextTokensResponse>(
      target,
      'GET',
      `${prefix}/conversations/${encodeURIComponent(conversationUuid)}/context_tokens`,
      { query: { branch }, signal },
    );
  }

  public async compactConversation(
    conversationUuid: string,
    request: CompactRequest = {},
    signal?: AbortSignal,
    explicitSource?: ConversationSource,
  ): Promise<CompactResponse> {
    const target = this.resolvePrimarySource(explicitSource);
    if (target === 'chat_api') {
      return this.requestJson<CompactResponse>(
        'chat_api',
        'POST',
        `/chat_api/v1/conversations/${encodeURIComponent(conversationUuid)}/user_compact`,
        { body: { param: request.instruction ?? '' }, signal },
      );
    }

    return this.requestJson<CompactResponse>(
      'public_v1',
      'POST',
      `/public/v1/conversations/${encodeURIComponent(conversationUuid)}/compact`,
      { body: request, signal },
    );
  }

  private talksAttachments(headers: Record<string, string>) {
    const endpoint = this.buildUrl('/chat_api/v1/attachments');
    const token = headers.Authorization, session = headers['Session-Id'];
    if (!this.attachments?.matches(endpoint, token, session)) {
      this.attachments = new TalksAttachments(endpoint, token, session, this.fetchImpl, r => this.throwResponseError(r));
    }
    return this.attachments;
  }

  public async uploadTalksAttachment(name: string, file: Blob, signal?: AbortSignal): Promise<string> {
    const headers = await this.getAuthHeaders('chat_api', undefined, signal);
    const body = new FormData();
    body.append('file', file, name);
    const files = this.talksAttachments(headers);
    signal?.throwIfAborted();
    const response = await this.fetchImpl(files.url, { method: 'POST', redirect: 'error', signal, headers, body });
    if (!response.ok) await this.throwResponseError(response);
    const uploaded = await response.json() as { uuid?: string; status?: string };
    if (!validAttachmentId(uploaded.uuid)) throw new Error('Сервис не вернул UUID вложения.');
    const uuid = uploaded.uuid;
    await files.info(uuid, signal).catch(() => undefined);
    signal?.throwIfAborted();
    if (uploaded.status === 'ready') return uuid;
    const end = Date.now() + 120000;
    for (;;) {
      const { status } = await files.info(uuid, signal, true);
      if (status === 'ready') return uuid;
      if (status === 'error') throw new NaparnikApiError(409, 'attachment_processing_error', 'Ошибка обработки вложения.');
      if (Date.now() > end) throw new NaparnikApiError(408, 'attachment_timeout', 'Время обработки вложения истекло.');
      await sleep(1000, undefined, { signal });
    }
  }

  public async likeMessage(
    conversationUuid: string,
    messageUuid: string,
    score: 1 | -1 | 0,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.requestJson<unknown>(
      'chat_api',
      'POST',
      `/chat_api/v1/feedbacks/${encodeURIComponent(conversationUuid)}/${encodeURIComponent(messageUuid)}/like`,
      { body: { score }, signal },
    );
  }

  public async getBudget(signal?: AbortSignal): Promise<BudgetResponse> {
    return this.requestJson<BudgetResponse>('public_v1', 'GET', '/public/v1/budget', { signal });
  }

  private buildStreamPayload(
    source: ConversationSource,
    request: SendMessageRequest,
  ): Record<string, unknown> {
    if (source === 'public_v1') {
      return {
        parent_uuid: request.parent_uuid,
        role: request.role ?? 'user',
        content: request.content ?? '',
        ...(request.tools ? { tools: request.tools } : {}),
        ...(request.no_generate !== undefined ? { no_generate: request.no_generate } : {}),
      };
    }

    return talksMessage(request);
  }

  public async *streamMessage(
    conversationUuid: string,
    request: SendMessageRequest,
    signal?: AbortSignal,
    explicitSource?: ConversationSource,
  ): AsyncGenerator<StreamEvent, void, unknown> {
    const target = this.resolvePrimarySource(explicitSource);
    const prefix = this.endpointPrefix(target);
    const headers = await this.getAuthHeaders(target, {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    }, signal);

    signal?.throwIfAborted();
    if (target === 'chat_api') {
      if (!request.regenerate && request.role !== 'tool' && request.attachments?.length) {
        const files = this.talksAttachments(headers);
        for (const file of request.attachments) void files.info(file.uuid, signal).catch(() => {});
      }
      yield* streamTalks({
        url: this.buildUrl(`${prefix}/conversations/${encodeURIComponent(conversationUuid)}/messages`),
        headers, signal, fetchImpl: this.fetchImpl, payload: talksMessage(request),
        previousParents: request.previousParents, responseError: response => this.throwResponseError(response),
      });
      return;
    }
    const payload = this.buildStreamPayload(target, request);
    const response = await this.fetchImpl(
      this.buildUrl(`${prefix}/conversations/${encodeURIComponent(conversationUuid)}/messages`),
      {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify(payload),
        signal,
      },
    );

    if (!response.ok) {
      await this.throwResponseError(response);
    }

    if (!response.body) {
      throw new NaparnikApiError(500, 'empty_stream', 'Сервер вернул пустой поток ответа.');
    }

    const rawStream = parseSseJsonStream(response.body);
    yield* interpretMessageStream(rawStream);
  }

  /**
   * Convenience helper for one-shot prompt execution (used by editor commands and inline completion).
   */
  public async completeOnce(
    prompt: string,
    options?: {
      conversationOptions?: CreateConversationRequest;
      signal?: AbortSignal;
      deleteAfter?: boolean;
      onDelta?: (text: string) => void;
    },
  ): Promise<{ text: string; reasoning: string; conversationUuid: string }> {
    // Ephemeral one-shot calls default to public_v1 (unless user explicitly forced chat_api)
    // so inline completions don't clutter EDT dialog history.
    const preferredSource: ConversationSource =
      options?.deleteAfter && this.getApiMode() !== 'chat_api'
        ? 'public_v1'
        : this.resolvePrimarySource();

    const created = await this.createConversation(
      options?.conversationOptions ?? {
        ui_language: this.getUiLanguage(),
        programming_language: '1c',
        script_language: 'ru',
        title: null,
      },
      options?.signal,
      preferredSource,
    );

    const activeSource = created.source ?? preferredSource;
    let fullText = '';
    let fullReasoning = '';

    try {
      for await (const event of this.streamMessage(
        created.uuid,
        {
          parent_uuid: null,
          role: 'user',
          content: prompt,
        },
        options?.signal,
        activeSource,
      )) {
        if (event.type === 'assistant_delta') {
          options?.onDelta?.(event.content);
        } else if (event.type === 'assistant_final') {
          if (event.content) {
            fullText += (fullText ? '\n' : '') + event.content;
          }
          if (event.reasoningContent) {
            fullReasoning += (fullReasoning ? '\n' : '') + event.reasoningContent;
          }
        }
      }
    } finally {
      if (options?.deleteAfter && !options.signal?.aborted) {
        this.deleteConversation(created.uuid, options.signal, activeSource).catch(() => {
          // Best-effort cleanup for ephemeral conversations
        });
      }
    }

    return {
      text: fullText.trim(),
      reasoning: fullReasoning.trim(),
      conversationUuid: created.uuid,
    };
  }
}
