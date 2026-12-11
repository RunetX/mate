import { interpretMessageStream, parseSseJsonStream, StreamEvent } from './sse';
import {
  ApiErrorResponse,
  BudgetResponse,
  CompactRequest,
  CompactResponse,
  ContextTokensResponse,
  ConversationDetails,
  CreateConversationRequest,
  CreateConversationResponse,
  ListConversationsResponse,
  NaparnikApiError,
  SendMessageRequest,
  TitleResponse,
} from './types';

export interface NaparnikClientOptions {
  getBaseUrl: () => string;
  getToken: () => Promise<string | undefined>;
  fetchImpl?: typeof fetch;
}

export class NaparnikClient {
  private readonly getBaseUrl: () => string;
  private readonly getToken: () => Promise<string | undefined>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: NaparnikClientOptions) {
    this.getBaseUrl = options.getBaseUrl;
    this.getToken = options.getToken;
    this.fetchImpl = options.fetchImpl ?? fetch;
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

  private async getAuthHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
    const token = await this.getToken();
    if (!token) {
      throw new NaparnikApiError(401, 'no_token', 'API key is not configured');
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
    method: string,
    path: string,
    options?: {
      query?: Record<string, string | number | undefined>;
      body?: unknown;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    const headers = await this.getAuthHeaders(
      options?.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    );

    const response = await this.fetchImpl(this.buildUrl(path, options?.query), {
      method,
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

    return (await response.json()) as T;
  }

  public async createConversation(
    request: CreateConversationRequest = {},
    signal?: AbortSignal,
  ): Promise<CreateConversationResponse> {
    return this.requestJson<CreateConversationResponse>('POST', '/public/v1/conversations', {
      body: request,
      signal,
    });
  }

  public async listConversations(
    limit = 30,
    offset = 0,
    signal?: AbortSignal,
  ): Promise<ListConversationsResponse> {
    const clampedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const clampedOffset = Math.max(0, Math.floor(offset));
    return this.requestJson<ListConversationsResponse>('GET', '/public/v1/conversations', {
      query: { limit: clampedLimit, offset: clampedOffset },
      signal,
    });
  }

  public async getConversation(
    conversationUuid: string,
    signal?: AbortSignal,
  ): Promise<ConversationDetails> {
    return this.requestJson<ConversationDetails>(
      'GET',
      `/public/v1/conversations/${encodeURIComponent(conversationUuid)}`,
      { signal },
    );
  }

  public async deleteConversation(
    conversationUuid: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.requestJson<void>(
      'DELETE',
      `/public/v1/conversations/${encodeURIComponent(conversationUuid)}`,
      { signal },
    );
  }

  public async generateTitle(
    conversationUuid: string,
    signal?: AbortSignal,
  ): Promise<TitleResponse> {
    return this.requestJson<TitleResponse>(
      'POST',
      `/public/v1/conversations/${encodeURIComponent(conversationUuid)}/title`,
      { signal },
    );
  }

  public async updateTitle(
    conversationUuid: string,
    title: string,
    signal?: AbortSignal,
  ): Promise<TitleResponse> {
    return this.requestJson<TitleResponse>(
      'PUT',
      `/public/v1/conversations/${encodeURIComponent(conversationUuid)}/title`,
      { body: { title }, signal },
    );
  }

  public async getContextTokens(
    conversationUuid: string,
    branch = 'latest',
    signal?: AbortSignal,
  ): Promise<ContextTokensResponse> {
    return this.requestJson<ContextTokensResponse>(
      'GET',
      `/public/v1/conversations/${encodeURIComponent(conversationUuid)}/context_tokens`,
      { query: { branch }, signal },
    );
  }

  public async compactConversation(
    conversationUuid: string,
    request: CompactRequest = {},
    signal?: AbortSignal,
  ): Promise<CompactResponse> {
    return this.requestJson<CompactResponse>(
      'POST',
      `/public/v1/conversations/${encodeURIComponent(conversationUuid)}/compact`,
      { body: request, signal },
    );
  }

  public async getBudget(signal?: AbortSignal): Promise<BudgetResponse> {
    return this.requestJson<BudgetResponse>('GET', '/public/v1/budget', { signal });
  }

  public async *streamMessage(
    conversationUuid: string,
    request: SendMessageRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<StreamEvent, void, unknown> {
    const headers = await this.getAuthHeaders({
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    });

    const response = await this.fetchImpl(
      this.buildUrl(`/public/v1/conversations/${encodeURIComponent(conversationUuid)}/messages`),
      {
        method: 'POST',
        headers,
        body: JSON.stringify(request),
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
    const created = await this.createConversation(
      options?.conversationOptions ?? {
        ui_language: 'ru',
        programming_language: '1c',
        script_language: 'ru',
        title: null,
      },
      options?.signal,
    );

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
      if (options?.deleteAfter) {
        this.deleteConversation(created.uuid).catch(() => {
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
