import {
  AssistantMessageContent,
  AssistantMessageContentDelta,
  NaparnikApiError,
  SseRawPacket,
  ToolCall,
  ToolCallDelta,
  ToolContent,
} from './types';

export type StreamEvent =
  | { type: 'discard_deltas' }
  | { type: 'tool_render' }
  | {
      type: 'echo';
      uuid: string;
      parentUuid: string | null;
      role: 'user' | 'tool';
    }
  | {
      type: 'assistant_delta';
      uuid: string;
      content: string;
      reasoningContent: string;
      toolCalls: ToolCall[];
    }
  | {
      type: 'assistant_final';
      cancelled?: boolean;
      usage?: SseRawPacket['usage'];
      details?: SseRawPacket['details'];
      uuid: string;
      parentUuid: string | null;
      content: string;
      reasoningContent: string;
      toolCalls: ToolCall[];
    }
  | {
      type: 'tool_progress';
      toolCallId: string;
      name: string;
    }
  | {
      type: 'tool_result';
      uuid: string;
      parentUuid: string | null;
      toolContent: ToolContent;
    };

interface AssistantAccumulator {
  uuid: string;
  content: string;
  reasoningContent: string;
  toolCalls: Map<number, ToolCall>;
}

export function mergeToolCallDeltas(
  target: Map<number, ToolCall>,
  deltas: ToolCallDelta[],
): void {
  for (let i = 0; i < deltas.length; i++) {
    const delta = deltas[i];
    const index = typeof delta.index === 'number' ? delta.index : i;
    const existing = target.get(index) ?? {
      id: '',
      function: { name: '', arguments: '' },
    };

    if (delta.id) {
      existing.id = delta.id;
    }
    if (delta.function?.name) {
      existing.function.name += delta.function.name;
    }
    if (delta.function?.arguments) {
      existing.function.arguments += delta.function.arguments;
    }

    target.set(index, existing);
  }
}

export function mapToOrderedToolCalls(map: Map<number, ToolCall>): ToolCall[] {
  return [...map.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, call]) => ({
      id: call.id,
      function: {
        name: call.function.name,
        arguments: call.function.arguments,
      },
    }));
}

function isToolContent(value: unknown): value is ToolContent {
  return (
    typeof value === 'object' &&
    value !== null &&
    'tool_call_id' in value &&
    'status' in value
  );
}

function isAssistantContent(value: unknown): value is AssistantMessageContent {
  return (
    typeof value === 'object' &&
    value !== null &&
    !isToolContent(value)
  );
}

/**
 * Low-level SSE line parser that yields parsed JSON payloads from `data:` lines.
 * Handles chunk boundaries, CRLF/LF newlines, multi-line `data:` events, and `[DONE]`.
 */
export async function* parseSseJsonStream<T = SseRawPacket>(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<T, void, unknown> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let dataLines: string[] = [];

  const flushEvent = (): T | null => {
    if (dataLines.length === 0) {
      return null;
    }
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    if (!payload || payload === '[DONE]') {
      return null;
    }
    return JSON.parse(payload) as T;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
        let line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        if (line.endsWith('\r')) {
          line = line.slice(0, -1);
        }

        if (line === '') {
          const event = flushEvent();
          if (event) {
            yield event;
          }
          continue;
        }

        if (line.startsWith(':')) {
          // SSE comment / heartbeat
          continue;
        }

        if (line.startsWith('data:')) {
          const dataPart = line.slice(5);
          dataLines.push(dataPart.startsWith(' ') ? dataPart.slice(1) : dataPart);
        }
      }
    }

    // Flush remaining buffer if stream ended without trailing blank line
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      const remainingLines = buffer.split(/\r?\n/);
      for (const line of remainingLines) {
        if (line.startsWith('data:')) {
          const dataPart = line.slice(5);
          dataLines.push(dataPart.startsWith(' ') ? dataPart.slice(1) : dataPart);
        }
      }
    }
    const tailEvent = flushEvent();
    if (tailEvent) {
      yield tailEvent;
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * High-level interpreter for `POST /public/v1/conversations/{uuid}/messages` SSE packets.
 * Implements all documented semantics:
 * - Echo packet for `user` / `tool` messages (`finished: true, content: null, content_delta: null`)
 * - Server tool progress packet (`finished: false, content: null, uuid: ""`)
 * - Assistant delta accumulation (`content`, `reasoning_content`, incremental `tool_calls`)
 * - Assistant final packet where final `content` overrides accumulated deltas
 * - Mid-stream SSE error packets (`{ error, error_type }`)
 */
export async function* interpretMessageStream(
  packets: AsyncIterable<SseRawPacket>,
): AsyncGenerator<StreamEvent, void, unknown> {
  const accumulators = new Map<string, AssistantAccumulator>();
  let fallbackKeyCounter = 0;
  let lastRole: SseRawPacket['role'] = null;

  for await (const packet of packets) {
    if (packet.error !== undefined || packet.error_type !== undefined) {
      throw new NaparnikApiError(
        200,
        packet.error_type ?? 'stream_error',
        packet.error ?? 'Ошибка потока генерации',
      );
    }

    if (packet.role) {
      lastRole = packet.role;
    }
    const effectiveRole = packet.role ?? lastRole;

    const uuid = packet.uuid ?? '';
    const finished = Boolean(packet.finished);

    // 1. Server tool progress indicator: uuid === "", finished === false, content === null
    if (!finished && uuid === '' && packet.content == null && packet.content_delta) {
      const delta: AssistantMessageContentDelta = packet.content_delta;
      if (delta.tool_call_id || delta.name) {
        yield {
          type: 'tool_progress',
          toolCallId: delta.tool_call_id ?? '',
          name: delta.name ?? 'server_tool',
        };
        continue;
      }
    }

    // 2. Echo packet for user or tool request: finished === true, content === null, content_delta === null
    if (
      finished &&
      packet.content == null &&
      packet.content_delta == null &&
      (effectiveRole === 'user' || effectiveRole === 'tool')
    ) {
      yield {
        type: 'echo',
        uuid,
        parentUuid: packet.parent_uuid ?? null,
        role: effectiveRole,
      };
      continue;
    }

    // 3. Server tool execution final result packet (role: 'tool', finished: true, content: ToolContent)
    if (finished && effectiveRole === 'tool' && isToolContent(packet.content)) {
      yield {
        type: 'tool_result',
        uuid,
        parentUuid: packet.parent_uuid ?? null,
        toolContent: packet.content,
      };
      continue;
    }

    // 4. Assistant delta packet
    if (!finished && packet.content_delta) {
      const key = uuid || `__anon_${fallbackKeyCounter}`;
      let acc = accumulators.get(key);
      if (!acc) {
        acc = {
          uuid: key,
          content: '',
          reasoningContent: '',
          toolCalls: new Map<number, ToolCall>(),
        };
        accumulators.set(key, acc);
      }

      if (typeof packet.content_delta.content === 'string') {
        acc.content += packet.content_delta.content;
      }
      if (typeof packet.content_delta.reasoning_content === 'string') {
        acc.reasoningContent += packet.content_delta.reasoning_content;
      }
      if (Array.isArray(packet.content_delta.tool_calls)) {
        mergeToolCallDeltas(acc.toolCalls, packet.content_delta.tool_calls);
      }

      yield {
        type: 'assistant_delta',
        uuid: acc.uuid,
        content: acc.content,
        reasoningContent: acc.reasoningContent,
        toolCalls: mapToOrderedToolCalls(acc.toolCalls),
      };
      continue;
    }

    // 5. Assistant final packet (overrides accumulated deltas when content is present)
    if (finished && (effectiveRole === 'assistant' || isAssistantContent(packet.content))) {
      const acc = accumulators.get(uuid) ?? accumulators.get(`__anon_${fallbackKeyCounter}`);
      if (uuid) {
        accumulators.delete(uuid);
      } else {
        accumulators.delete(`__anon_${fallbackKeyCounter}`);
        fallbackKeyCounter += 1;
      }

      const finalContentObj = isAssistantContent(packet.content)
        ? packet.content
        : undefined;

      const content =
        finalContentObj?.content !== undefined && finalContentObj?.content !== null
          ? finalContentObj.content
          : (acc?.content ?? '');

      const reasoningContent =
        finalContentObj?.reasoning_content !== undefined &&
        finalContentObj?.reasoning_content !== null
          ? finalContentObj.reasoning_content
          : (acc?.reasoningContent ?? '');

      const toolCalls =
        Array.isArray(finalContentObj?.tool_calls)
          ? finalContentObj.tool_calls
          : acc
            ? mapToOrderedToolCalls(acc.toolCalls)
            : [];

      yield {
        type: 'assistant_final',
        uuid,
        parentUuid: packet.parent_uuid ?? null,
        content,
        reasoningContent,
        toolCalls,
      };
    }
  }
}
