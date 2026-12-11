import { describe, expect, it } from 'vitest';
import { interpretMessageStream, parseSseJsonStream } from '../src/api/sse';
import { NaparnikApiError } from '../src/api/types';

function makeChunkedStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe('SSE parser & message stream interpreter', () => {
  it('handles fragmented chunks, echo packet, deltas, tool_calls accumulation, and final content override', async () => {
    const rawChunks = [
      'data: {"uuid":"msg-1","parent_uuid":null,"role":"user","content":null,"content_delta":null,"finished":true}\n\n',
      'data: {"uuid":"msg-2","parent_uuid":null,"role":null,"content":null,"content_delta":{"content":"При","reasoning_content":"Думаю..."},"finished":false}\n\n',
      'data: {"uuid":"msg-2","content_delta":{"content":"вет","tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"{\\"path\\":"}}]},"finished":false}\n',
      '\n',
      'data: {"uuid":"msg-2","content_delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"src/a.bsl\\"}"}}]},"finished":false}\n\n',
      'data: {"uuid":"","parent_uuid":null,"role":null,"content":null,"content_delta":{"tool_call_id":"srv_1","name":"search_docs"},"finished":false}\n\n',
      'data: {"uuid":"msg-2","parent_uuid":"msg-1","role":"assistant","content":{"content":"Привет! (откорректировано)","reasoning_content":"Думаю... готово","tool_calls":[{"id":"call_1","function":{"name":"read_file","arguments":"{\\"path\\":\\"src/a.bsl\\"}"}}]},"content_delta":null,"finished":true,"extra_unknown_field":123}\n\n',
    ];

    const events = [];
    for await (const ev of interpretMessageStream(parseSseJsonStream(makeChunkedStream(rawChunks)))) {
      events.push(ev);
    }

    expect(events[0]).toEqual({
      type: 'echo',
      uuid: 'msg-1',
      parentUuid: null,
      role: 'user',
    });

    const thirdDelta = events[3];
    expect(thirdDelta.type).toBe('assistant_delta');
    if (thirdDelta.type === 'assistant_delta') {
      expect(thirdDelta.content).toBe('Привет');
      expect(thirdDelta.toolCalls).toEqual([
        {
          id: 'call_1',
          function: {
            name: 'read_file',
            arguments: '{"path":"src/a.bsl"}',
          },
        },
      ]);
    }

    expect(events[4]).toEqual({
      type: 'tool_progress',
      toolCallId: 'srv_1',
      name: 'search_docs',
    });

    const finalEv = events[5];
    expect(finalEv.type).toBe('assistant_final');
    if (finalEv.type === 'assistant_final') {
      // Final content must override accumulated deltas
      expect(finalEv.content).toBe('Привет! (откорректировано)');
      expect(finalEv.reasoningContent).toBe('Думаю... готово');
      expect(finalEv.uuid).toBe('msg-2');
      expect(finalEv.parentUuid).toBe('msg-1');
    }
  });

  it('throws NaparnikApiError on mid-stream SSE error packet', async () => {
    const stream = makeChunkedStream([
      'data: {"uuid":"msg-1","parent_uuid":null,"role":"user","content":null,"content_delta":null,"finished":true}\n\n',
      'data: {"error":"LLM backend unavailable","error_type":"llm"}\n\n',
    ]);

    await expect(async () => {
      for await (const _ev of interpretMessageStream(parseSseJsonStream(stream))) {
        // consume
      }
    }).rejects.toThrowError(NaparnikApiError);
  });
});
