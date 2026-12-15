import { randomUUID } from 'node:crypto';
import { providerIdentity } from './provider';
import type { Capabilities, CompletionOptions, Connection, LlmProvider, ProviderRequest } from './provider';
import { mapToOrderedToolCalls, mergeToolCallDeltas, parseSseJsonStream, StreamEvent } from './sse';
import { wireMessages } from './transcript';
import { ClientTool, ConversationMessage, ToolCall, ToolCallDelta } from './types';

interface Delta {
  content?: string | null;
  reasoning_content?: string | null;
  tool_calls?: ToolCallDelta[];
  refusal?: string;
}
interface Packet {
  choices?: { delta?: Delta; message?: Delta; finish_reason?: string }[];
  error?: { message?: string; code?: string };
}

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function failure(status: number, detail = ''): RequestError {
  const advice = /context_length|context window|maximum context|too many tokens|prompt is too long/i.test(detail) || status === 413
    ? 'Контекст длиннее лимита модели. Сожмите историю или начните новый диалог.'
    : status === 401 || status === 403 ? 'Проверьте ключ и доступ к модели.'
    : status === 429 ? 'Проверьте лимиты сервиса или повторите запрос позже.'
    : status === 404 ? 'Проверьте базовый URL и идентификатор модели.'
    : /tool|function/i.test(detail) ? 'Проверьте поддержку инструментов. Можно выбрать текстовый режим.'
    : 'Проверьте адрес, модель и режим подключения.';
  return new RequestError(status, 'Chat Completions' + (status ? ' · HTTP ' + status : '') + '. ' + advice);
}

async function* packets(response: Response): AsyncGenerator<Packet> {
  try {
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      if (!response.body) throw new Error('Сервис вернул пустой поток.');
      yield* parseSseJsonStream<Packet>(response.body);
    } else {
      yield await response.json() as Packet;
    }
  } catch (error) {
    // JSON parser errors may quote user input echoed by the service.
    if (error instanceof SyntaxError) throw new Error('Сервис вернул некорректный ответ Chat Completions.');
    throw error;
  }
}

export class OpenAICompatibleProvider implements LlmProvider {
  constructor(
    readonly profile: Connection,
    private readonly getKey: () => Promise<string | undefined>,
    private readonly request: typeof fetch = fetch,
  ) {}

  getCapabilities(): Capabilities {
    return { streaming: this.profile.streaming, tools: this.profile.tools };
  }

  private async fetch(path: string, signal?: AbortSignal, body?: object): Promise<Response> {
    signal?.throwIfAborted();
    const key = await this.getKey();
    if (!key) throw new Error('Задайте API-ключ для ' + this.profile.name);
    if (/[^\x20-\x7e]/.test(key)) throw new Error('Недопустимые символы в API-ключе.');
    signal?.throwIfAborted();
    const response = await this.request(this.profile.baseUrl + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    // Error bodies can include the original prompt or authorization details.
    if (!response.ok) throw failure(response.status, await response.text().catch(() => ''));
    return response;
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const res = await this.fetch('/models', signal);
    const { data } = await res.json() as { data: { id: string }[] };
    return data.map(m => m.id).filter(id => typeof id === 'string' && !!id);
  }

  // Probe only with synthetic data. Unsupported features do not disable plain chat.
  async validateConnection(signal?: AbortSignal): Promise<Capabilities> {
    const probe = async (stream: boolean, tools?: ClientTool[]) => {
      const response = await this.send({ parent_uuid: null, role: 'user', tools,
        content: tools ? 'Call kent_ping once with empty arguments.' : 'Reply with OK.' }, stream, signal, true);
      let text = false;
      let name = '';
      for await (const chunk of packets(response)) {
        if (chunk.error) throw failure(0, chunk.error.message);
        const choice = chunk.choices?.[0];
        const delta = choice?.delta ?? choice?.message;
        text ||= Boolean(delta?.content);
        name += delta?.tool_calls?.[0]?.function?.name ?? '';
      }
      if (!tools && !text) throw new Error('Нет текста в ответе модели на проверочный запрос.');
      return { streaming: !!response.headers.get('content-type')?.includes('text/event-stream'), tools: name === 'kent_ping' };
    };
    let streaming: boolean;
    try {
      streaming = (await probe(true)).streaming;
    } catch (e) {
      if (!(e instanceof RequestError) || ![400, 422, 501].includes(e.status)) throw e;
      await probe(false);
      streaming = false;
    }
    try {
      const { tools } = await probe(streaming, [{
        name: 'kent_ping', description: 'Test connection', parameters: { type: 'object', properties: {} },
      }]);
      return { streaming, tools };
    } catch (e) {
      if (!(e instanceof RequestError) || ![400, 422, 501].includes(e.status)) throw e;
      return { streaming, tools: false };
    }
  }

  private send(req: ProviderRequest, stream: boolean, signal?: AbortSignal, probe = false) {
    const tools = probe || this.profile.tools ? req.tools : undefined;
    const latest: ConversationMessage = {
      uuid: '', parent_uuid: req.parent_uuid, role: req.role ?? 'user', content: req.content ?? '',
    };
    const messages = wireMessages([...(req.history ?? []), latest], providerIdentity(this.profile), !!tools?.length);
    return this.fetch('/chat/completions', signal, {
      model: this.profile.model, messages, stream,
      ...(tools?.length ? { tools: tools.map(fn => ({ type: 'function', function: fn })) } : {}),
    });
  }

  async *streamMessage(_id: string, req: ProviderRequest, signal?: AbortSignal): AsyncGenerator<StreamEvent> {
    const response = await this.send(req, this.profile.streaming, signal);
    const uuid = randomUUID();
    let content = '';
    let reasoningContent = '';
    const calls = new Map<number, ToolCall>();
    let finish: string | undefined;
    for await (const chunk of packets(response)) {
      signal?.throwIfAborted();
      if (chunk.error) throw failure(0, chunk.error.code + ' ' + chunk.error.message);
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? choice.message;
      if (choice.finish_reason) finish = choice.finish_reason;
      else if (choice.message) finish = choice.message.tool_calls?.length ? 'tool_calls' : 'stop';
      if (!delta) continue;
      if (typeof delta.content === 'string') content += delta.content;
      if (delta.refusal) content += delta.refusal;
      if (delta.reasoning_content) reasoningContent += delta.reasoning_content;
      if (delta.tool_calls?.length) mergeToolCallDeltas(calls, delta.tool_calls);
      if (choice.delta) yield { type: 'assistant_delta', uuid, content, reasoningContent, toolCalls: mapToOrderedToolCalls(calls) };
    }
    signal?.throwIfAborted();
    if (!finish) throw new Error('Поток модели прерван до завершения ответа.');
    if (finish === 'length') throw new Error('Превышен лимит ответа. Сожмите историю или уточните запрос.');
    if (finish !== 'stop' && finish !== 'tool_calls') throw new Error('Модель не завершила ответ.');
    const toolCalls = mapToOrderedToolCalls(calls);
    if (finish === 'tool_calls' && !toolCalls.length) throw new Error('В ответе отсутствует вызов инструмента.');
    if (!content && !toolCalls.length) throw new Error('Модель вернула пустой ответ.');
    if (toolCalls.length && (!this.profile.tools || !req.tools?.length ||
        toolCalls.some(c => !c.id || !c.function.name) || new Set(toolCalls.map(c => c.id)).size !== toolCalls.length)) {
      throw new Error('Неподдерживаемый или незавершённый вызов инструмента.');
    }
    yield { type: 'assistant_final', uuid, parentUuid: req.parent_uuid, content, reasoningContent, toolCalls };
  }

  async completeOnce(prompt: string, options?: CompletionOptions) {
    const conversationUuid = randomUUID();
    for await (const ev of this.streamMessage(conversationUuid, { role: 'user', content: prompt, parent_uuid: null }, options?.signal)) {
      if (ev.type === 'assistant_delta') options?.onDelta?.(ev.content);
      if (ev.type === 'assistant_final') return { text: ev.content.trim(), reasoning: ev.reasoningContent, conversationUuid };
    }
    throw new Error('Пустой ответ модели.');
  }
}
