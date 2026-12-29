import { setTimeout as sleep } from 'node:timers/promises';
import type { StreamEvent } from './sse';
import { NaparnikApiError, SseRawPacket, ToolCall, ToolCallDelta } from './types';

type Final = Extract<StreamEvent, { type: 'assistant_final' }>;
type PartialMessage = Omit<Final, 'type'>;

function accumulate(calls: ToolCall[], delta: ToolCallDelta) {
  const index = delta.index;
  if (index == null || !Number.isSafeInteger(index) || index < 0 || index > calls.length) return;
  let call = calls[index];
  if (!call) {
    call = { id: '', function: { name: '', arguments: '' } };
    calls.push(call);
  }
  call.id ||= delta.id ?? '';
  call.function.name ||= delta.function?.name ?? '';
  call.function.arguments += delta.function?.arguments ?? '';
}

async function* packets(body: ReadableStream<Uint8Array>, signal: AbortSignal | undefined, started: number, tool: boolean) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const stop = () => { void reader.cancel().catch(() => undefined); };
  // ChatClient and the byte reader have separate clocks. Arbitrary bytes
  // keep the reader alive, only heartbeat comments extend the frame timer.
  const silence = tool ? 90_000 : 60_000;
  const deadline = started + 300_000;
  let expired = false;
  let frameTimer: ReturnType<typeof setTimeout> | undefined;
  const expire = () => { expired = true; stop(); };
  const heartbeat = (until: number) => {
    clearTimeout(frameTimer);
    const remaining = until - Date.now();
    if (remaining <= 0) expire();
    else frameTimer = setTimeout(expire, remaining);
  };
  heartbeat(started + silence);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    while (!expired) {
      signal?.throwIfAborted();
      const timer = setTimeout(stop, 45000);
      const part = await reader.read().catch(() => undefined).finally(() => clearTimeout(timer));
      signal?.throwIfAborted();
      if (!part || part.done) break;
      const lines = (buffer + decoder.decode(part.value, { stream: true })).split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        if (line.startsWith(': heartbeat')) {
          heartbeat(Math.min(Date.now() + silence, deadline));
          if (expired) break;
          continue;
        }
        if (!line.startsWith('data: ')) continue;
        let packet;
        try { packet = JSON.parse(line.slice(6)); }
        catch { continue; } // heartbeat, malformed data and [DONE] are not messages
        if (packet && typeof packet === 'object') {
          clearTimeout(frameTimer);
          yield packet as SseRawPacket;
        }
      }
    }
    if (expired) throw new NaparnikApiError(408, 'stream_timeout', 'Нет данных для продолжения ответа Напарника.');
  } finally {
    clearTimeout(frameTimer);
    signal?.removeEventListener('abort', stop);
    stop();
    reader.releaseLock();
  }
}

export async function* interpretTalks(packets: AsyncIterable<SseRawPacket>, submitted?: Set<string>): AsyncGenerator<StreamEvent> {
  const messages = new Map<string, PartialMessage>();
  let lastRole: SseRawPacket['role'];
  for await (const packet of packets) {
    if (packet.error || packet.error_type) {
      throw new NaparnikApiError(200, packet.error_type ?? 'stream_error', packet.error ?? 'Ошибка потока генерации');
    }
    if (packet.role) lastRole = packet.role;
    const uuid = packet.uuid ?? '';
    const delta = packet.content_delta;
    const parentUuid = packet.parent_uuid ?? null;
    if (!uuid && !packet.finished && (delta?.tool_call_id || delta?.name)) {
      yield { type: 'tool_progress', name: delta.name ?? 'server_tool', toolCallId: delta.tool_call_id ?? '' };
      continue;
    }
    if (lastRole === 'user' || lastRole === 'tool') {
      if (!uuid) continue;
      const value = packet.content;
      // The page receives onMessage for standalone render blocks and
      // rendered echoes of this batch, without waiting for stream commit.
      if (lastRole === 'tool' && packet.finished && packet.render_info?.length &&
          (!value || (typeof value === 'object' && 'tool_call_id' in value && submitted?.has(value.tool_call_id)))) {
        yield { type: 'tool_render' };
      }
      if (lastRole === 'tool' && value && typeof value === 'object' && 'tool_call_id' in value && 'status' in value) {
        yield { type: 'tool_result', uuid, parentUuid, toolContent: value };
      } else yield { type: 'echo', role: lastRole, uuid, parentUuid };
      continue;
    }
    if (lastRole !== 'assistant' || !uuid) continue;
    const msg: PartialMessage = messages.get(uuid) ?? { uuid, parentUuid, content: '', reasoningContent: '', toolCalls: [] };
    if (packet.details) msg.details = packet.details;
    if (packet.usage) msg.usage = packet.usage;
    if (packet.parent_uuid !== undefined) msg.parentUuid = parentUuid;
    if (packet.interrupted || msg.details?.finish_reason === 'cancelled') msg.cancelled = true;
    if (!packet.finished) {
      msg.content += delta?.content ?? '';
      msg.reasoningContent += delta?.reasoning_content ?? '';
      // The first unfinished packet creates the assistant message in ChatClient.
      // Only subsequent indexed fragments or an explicit final array supply calls.
      if (messages.has(uuid) && Array.isArray(delta?.tool_calls)) {
        for (const chunk of delta.tool_calls) accumulate(msg.toolCalls, chunk);
      }
      messages.set(uuid, msg);
      yield { type: 'assistant_delta', uuid, content: msg.content, reasoningContent: msg.reasoningContent,
        toolCalls: msg.toolCalls.map(c => ({ ...c, function: { ...c.function } })) };
      continue;
    }
    messages.delete(uuid);
    const final = packet.content;
    if (final && typeof final === 'object' && !('tool_call_id' in final)) {
      if (final.content !== undefined) msg.content = final.content ?? '';
      if (final.reasoning_content !== undefined) msg.reasoningContent = final.reasoning_content ?? '';
      if (final.tool_calls !== undefined) msg.toolCalls = Array.isArray(final.tool_calls) ? final.tool_calls : [];
    }
    if (msg.cancelled) msg.toolCalls = [];
    if (msg.toolCalls.some(c => !c?.id || typeof c.id !== 'string' || typeof c.function?.name !== 'string' ||
        !c.function.name || (c.function.arguments != null && typeof c.function.arguments !== 'string'))) {
      throw new NaparnikApiError(200, 'invalid_tool_call', 'Некорректный структурированный вызов инструмента.');
    }
    yield { type: 'assistant_final', ...msg };
  }
}

export interface TalksStreamOptions {
  fetchImpl: typeof fetch;
  url: string;
  headers: Record<string, string>;
  signal?: AbortSignal;
  payload: ReturnType<typeof import('./talks').talksMessage>;
  responseError: (response: Response) => Promise<never>;
  previousParents?: string[];
}

async function recover(options: TalksStreamOptions) {
  const { fetchImpl, url, headers, signal } = options;
  await sleep(1500, undefined, { signal });
  const start = Date.now();
  for (let attempt = 0; Date.now() - start < 600000; attempt++) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(10000);
    try {
      const response = await fetchImpl(url.slice(0, -'/messages'.length), {
        method: 'GET', redirect: 'error',
        headers: { Authorization: headers.Authorization, 'Session-Id': headers['Session-Id'] },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      await response.body?.cancel();
      if (![502, 503, 504].includes(response.status)) return;
    } catch { signal?.throwIfAborted(); }
    const delay = [2000, 5000, 10000][attempt] ?? 15000;
    await sleep(delay * (0.75 + Math.random() / 2), undefined, { signal });
  }
  throw new NaparnikApiError(503, 'recovery', 'Сервер чата не восстановил соединение.');
}

function retryDelay(header: string | null, attempt: number, message = '') {
  let seconds: number | undefined;
  if (header) {
    const value = Number(header.trim());
    if (Number.isFinite(value) && value >= 0) seconds = value;
    else {
      const remaining = Math.round((Date.parse(header) - Date.now()) / 1000);
      if (remaining > 0) seconds = remaining;
    }
  }
  const hint = /try again in\s+(\d+(?:\.\d+)?)\s*seconds?/i.exec(message);
  if (seconds === undefined && hint) seconds = Number(hint[1]);
  return seconds && Number.isFinite(seconds) ? Math.min(seconds * 1000, 60000) : [5000, 15000, 30000][attempt];
}

// Retry the serialized request below the router. Echoes and finals are committed
// only after a successful end so a failed attempt cannot advance the branch.
export async function* streamTalks(options: TalksStreamOptions): AsyncGenerator<StreamEvent> {
  const { url, headers, fetchImpl, signal, payload } = options;
  const tool = 'role' in payload && payload.role === 'tool';
  const submitted = tool && Array.isArray(payload.content)
    ? new Set(payload.content.map(result => result.tool_call_id)) : undefined;
  let retries = 0, failures = 0, anchor = 0;
  let body = JSON.stringify(payload);
  for (;;) {
    signal?.throwIfAborted();
    const started = Date.now();
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 50000);
    let response: Response | undefined;
    try {
      response = await fetchImpl(url, { method: 'POST', headers, redirect: 'error', body,
        signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal });
    } catch (error) {
      signal?.throwIfAborted();
      if (!timeout.signal.aborted) {
        if (!tool || failures >= 3) throw error;
        await sleep(retryDelay(null, failures++), undefined, { signal });
        continue;
      }
    } finally {
      clearTimeout(timer);
    }
    if (response && !response.ok) {
      if (tool && [408, 429, 500, 502, 503, 504].includes(response.status) && failures < 3) {
        const error = (await response.json().catch(() => null))?.error;
        const message = typeof error === 'string' ? error : error?.message;
        await sleep(retryDelay(response.headers.get('retry-after'), failures++, typeof message === 'string' ? message : ''),
          undefined, { signal });
        continue;
      }
      if (response.status === 404 && !tool && !payload.regenerate && payload.parent_uuid &&
          anchor < 5 && options.previousParents?.[anchor]) {
        await response.body?.cancel();
        body = JSON.stringify({ ...payload, parent_uuid: options.previousParents[anchor++] });
        await recover(options);
        continue;
      }
      await options.responseError(response);
    }
    const pending: StreamEvent[] = [];
    let final: Final | undefined;
    if (response?.body) {
      for await (const event of interpretTalks(packets(response.body, signal, started, tool), submitted)) {
        signal?.throwIfAborted();
        // no_generate acknowledges the decision. A stray assistant frame must
        // not start another round of tools after a user refusal.
        if ('no_generate' in payload && payload.no_generate && event.type !== 'echo' && event.type !== 'tool_result') continue;
        if (event.type === 'assistant_delta' || event.type === 'tool_progress' || event.type === 'tool_render') {
          if (event.type === 'assistant_delta') final = undefined;
          yield event;
        } else {
          pending.push(event);
          if (event.type === 'assistant_final') final = event;
        }
      }
    }
    signal?.throwIfAborted();
    if (('no_generate' in payload && payload.no_generate) || final && (final.cancelled || final.toolCalls.length || final.content.trim())) {
      yield* pending;
      return;
    }
    yield { type: 'discard_deltas' };
    if (retries++ === 3) {
      throw new NaparnikApiError(200, final ? 'empty_answer' : 'incomplete_stream',
        final ? 'Пустой ответ после трёх повторов.' : 'Поток прерван после трёх повторов.');
    }
    await recover(options);
  }
}
