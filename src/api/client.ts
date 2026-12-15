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
}

interface ChatApiFoldersResponse {
  folders?: ConversationSummary[];
  chats?: ConversationSummary[];
}

function isFallbackableError(err: unknown): boolean {
  if (!(err instanceof NaparnikApiError)) {
    return false;
  }
  return (
    err.statusCode === 401 ||
    err.statusCode === 403 ||
    err.statusCode === 404 ||
    err.statusCode === 405
  );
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

  constructor(options: NaparnikClientOptions) {
    this.getBaseUrl = options.getBaseUrl;
    this.getToken = options.getToken;
    this.getApiMode = options.getApiMode ?? (() => 'public_v1');
    this.getUiLanguage = options.getUiLanguage ?? (() => 'ru');
    this.fetchImpl = options.fetchImpl ?? fetch;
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
  ): Promise<Record<string, string>> {
    const token = await this.getToken();
    if (!token) {
      throw new NaparnikApiError(401, 'no_token', 'API key is not configured');
    }
    if (source === 'chat_api') {
      return {
        Authorization: token,
        'Session-Id': '',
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
    },
  ): Promise<T> {
    const headers = await this.getAuthHeaders(
      source,
      options?.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    );

    options?.signal?.throwIfAborted();
    const response = await this.fetchImpl(this.buildUrl(path, options?.query), {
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
    return JSON.parse(text) as T;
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
    const mode = this.getApiMode();

    const createOn = async (target: ConversationSource): Promise<CreateConversationResponse> => {
      if (target === 'chat_api') {
        const body: Record<string, unknown> = {
          skill_name: request.skill_name ?? 'custom',
          ui_language: request.ui_language ?? this.getUiLanguage(),
          programming_language: request.programming_language ?? '1c',
          is_chat: true,
        };
        if (request.script_language) {
          body.script_language = request.script_language;
        }
        const res = await this.requestJson<CreateConversationResponse>(
          'chat_api',
          'POST',
          '/chat_api/v1/conversations/',
          { body, signal },
        );
        return { ...res, source: 'chat_api' };
      }

      const res = await this.requestJson<CreateConversationResponse>(
        'public_v1',
        'POST',
        '/public/v1/conversations',
        { body: request, signal },
      );
      return { ...res, source: 'public_v1' };
    };

    try {
      return await createOn(source);
    } catch (err) {
      if (!explicitSource && mode === 'auto' && source === 'chat_api' && isFallbackableError(err)) {
        return createOn('public_v1');
      }
      throw err;
    }
  }

  public async listChatApiConversations(
    limit = 100,
    offset = 0,
    signal?: AbortSignal,
  ): Promise<ConversationSummary[]> {
    const clampedLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const clampedOffset = Math.max(0, Math.floor(offset));
    const uiLanguage = this.getUiLanguage();

    const [mainRes, foldersRes] = await Promise.allSettled([
      this.requestJson<ListConversationsResponse>('chat_api', 'GET', '/chat_api/v1/conversations/', {
        query: { limit: clampedLimit, offset: clampedOffset, ui_language: uiLanguage },
        signal,
      }),
      offset === 0
        ? this.requestJson<ChatApiFoldersResponse>(
            'chat_api',
            'GET',
            '/chat_api/v1/conversations/folders',
            { signal },
          )
        : Promise.resolve<ChatApiFoldersResponse>({ folders: [], chats: [] }),
    ]);

    if (mainRes.status === 'rejected') {
      throw mainRes.reason;
    }

    const folderTitles = new Map<string, string>();
    const combined: ConversationSummary[] = [];

    if (foldersRes.status === 'fulfilled' && foldersRes.value) {
      for (const f of foldersRes.value.folders ?? []) {
        if (f?.uuid) {
          folderTitles.set(f.uuid, f.title?.trim() || 'Папка');
        }
      }
      for (const c of foldersRes.value.chats ?? []) {
        combined.push(c);
      }
    }

    const rawMain = Array.isArray(mainRes.value)
      ? (mainRes.value as unknown as ConversationSummary[])
      : Array.isArray(mainRes.value?.conversations)
        ? mainRes.value.conversations
        : [];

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

  public async listArchivedConversations(signal?: AbortSignal): Promise<ConversationSummary[]> {
    const res = await this.requestJson<ListConversationsResponse>(
      'chat_api',
      'GET',
      '/chat_api/v1/conversations/archived',
      { signal },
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

  public async getConversation(
    conversationUuid: string,
    signal?: AbortSignal,
    explicitSource?: ConversationSource,
  ): Promise<ConversationDetails> {
    const primary = this.resolvePrimarySource(explicitSource);
    const mode = this.getApiMode();

    const fetchFrom = async (target: ConversationSource): Promise<ConversationDetails> => {
      const prefix = this.endpointPrefix(target);
      const res = await this.requestJson<ConversationDetails>(
        target,
        'GET',
        `${prefix}/conversations/${encodeURIComponent(conversationUuid)}`,
        { signal },
      );
      return { ...res, source: target };
    };

    try {
      return await fetchFrom(primary);
    } catch (err) {
      if (mode === 'auto' && isFallbackableError(err)) {
        const fallback: ConversationSource = primary === 'chat_api' ? 'public_v1' : 'chat_api';
        return fetchFrom(fallback);
      }
      throw err;
    }
  }

  public async deleteConversation(
    conversationUuid: string,
    signal?: AbortSignal,
    explicitSource?: ConversationSource,
  ): Promise<void> {
    const primary = this.resolvePrimarySource(explicitSource);
    const mode = this.getApiMode();

    const delFrom = async (target: ConversationSource): Promise<void> => {
      const prefix = this.endpointPrefix(target);
      await this.requestJson<void>(
        target,
        'DELETE',
        `${prefix}/conversations/${encodeURIComponent(conversationUuid)}`,
        { signal },
      );
    };

    try {
      await delFrom(primary);
    } catch (err) {
      if (mode === 'auto' && isFallbackableError(err)) {
        const fallback: ConversationSource = primary === 'chat_api' ? 'public_v1' : 'chat_api';
        await delFrom(fallback);
        return;
      }
      throw err;
    }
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
      const res = await this.requestJson<Record<string, unknown>>(
        'chat_api',
        'POST',
        `/chat_api/v1/conversations/${encodeURIComponent(conversationUuid)}/user_compact`,
        { body: { param: request.instruction ?? '' }, signal },
      );
      const rawStatus =
        (res?.result as { status?: string } | undefined)?.status ??
        (typeof res?.status === 'string' ? res.status : 'compact_finished');
      return {
        success: res?.success !== false,
        result: {
          status: rawStatus === 'compact_limited' ? 'compact_limited' : 'compact_finished',
        },
      };
    }

    return this.requestJson<CompactResponse>(
      'public_v1',
      'POST',
      `/public/v1/conversations/${encodeURIComponent(conversationUuid)}/compact`,
      { body: request, signal },
    );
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

    if (request.regenerate) {
      return {
        parent_uuid: request.parent_uuid,
        regenerate: true,
      };
    }

    if (request.role === 'user') {
      return {
        parent_uuid: request.parent_uuid,
        role: 'user',
        content: {
          content: {
            instruction: typeof request.content === 'string' ? request.content : '',
          },
          tools: request.tools ?? [],
          ...(request.mode ? { mode: request.mode } : {}),
        },
      };
    }

    return {
      parent_uuid: request.parent_uuid,
      role: 'tool',
      content: request.content,
      ...(request.no_generate !== undefined ? { no_generate: request.no_generate } : {}),
    };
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
    });

    signal?.throwIfAborted();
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
