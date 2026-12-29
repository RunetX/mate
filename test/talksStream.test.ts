import { beforeEach, expect, it, vi } from 'vitest';
import { NaparnikClient } from '../src/api/client';
import type { StreamEvent } from '../src/api/sse';
import type { SendMessageRequest } from '../src/api/types';

const delays = vi.hoisted(() => [] as number[]);
vi.mock('node:timers/promises', () => ({
  setTimeout: async (ms: number, _: unknown, opts: { signal?: AbortSignal }) => {
    opts.signal?.throwIfAborted();
    delays.push(ms);
  },
}));
beforeEach(() => { delays.length = 0; });

const user: SendMessageRequest = { parent_uuid: 'tip', role: 'user', content: 'Проверка' };
const tool: SendMessageRequest = { parent_uuid: 'a', role: 'tool', content: [
  { tool_call_id: 'r', status: 'ok', content: 'plain' },
] };
const response = { uuid: 'a', role: 'assistant', finished: true, content: { content: 'Ответ' } };
function sse(...items: unknown[]) {
  const bytes = new TextEncoder().encode(': ping\ndata: invalid\n' +
    items.map(item => 'data: ' + JSON.stringify(item) + '\r\n\r\n').join('') + 'data: [DONE]\n');
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
      controller.close();
    },
  }));
}

function setup(...responses: Response[]) {
  const events: StreamEvent[] = [];
  const requests: { url: string; init: RequestInit }[] = [];
  const client = new NaparnikClient({
    getBaseUrl: () => 'https://example.test', getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), init: init! });
      const next = responses.shift();
      if (!next) throw new Error('Unexpected HTTP request');
      return next;
    },
  });
  async function run(req: SendMessageRequest, ac?: AbortController) {
    for await (const e of client.streamMessage('c', req, ac?.signal)) {
      events.push(e);
      if (ac && e.type === 'assistant_delta') ac.abort();
    }
  }
  return { run, events, requests };
}

const call = { id: 's', function: { name: 'SearchText', arguments: '{"search_query":"Тест"}' } };
const partial = { uuid: 'a', role: 'assistant', content_delta: {
  content: 'начало', reasoning_content: 'причина', tool_calls: [
    { index: 0, id: 's', function: { name: 'SearchText', arguments: '{"search_' } },
    { index: 1, function: { name: 'Read', arguments: '{' } },
  ],
} };
const read = { id: 'r', function: { name: 'Read', arguments: '{}' } };

it.each([
  { request: user, line: ': heartbeat 1', limit: 300_000 },
  { request: tool, line: ': heartbeat 1', limit: 300_000 },
  { request: user, line: ': comment', limit: 60_000 },
  { request: tool, line: ': comment', limit: 90_000 },
])('stops $request.role on $line after $limit ms without another POST', async ({ request, line, limit }) => {
  vi.useFakeTimers();
  try {
    let feed!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const c = setup(new Response(new ReadableStream({ start(controller) { feed = controller; }, cancel })));
    const failed = expect(c.run(request)).rejects.toMatchObject({ errorType: 'stream_timeout' });
    for (let time = 0; time < limit; time += 30_000) {
      feed.enqueue(new TextEncoder().encode(line + '\n'));
      await vi.advanceTimersByTimeAsync(29_999);
      expect(cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    await failed;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(c.requests).toHaveLength(1);
    expect(delays).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it.each([
  [{}, [call, read]], [{ tool_calls: null }, []], [{ tool_calls: [] }, []], [{ tool_calls: [read] }, [read]],
] as const)('merges split JSON and respects explicit final tool_calls %j', async (content, expected) => {
  const c = setup(sse({ uuid: 'a', role: 'assistant', finished: false }, partial,
    { uuid: 'a', role: 'assistant', content_delta: { tool_calls: [
      { index: 0, id: 's', function: { arguments: 'query":"Тест"}' } }, { index: 1, id: 'r', function: { arguments: '}' } },
    ] } }, { ...response, content }));
  await c.run(user);
  expect(c.events.at(-1)).toMatchObject({
    type: 'assistant_final', uuid: 'a', content: 'начало', reasoningContent: 'причина', toolCalls: expected,
  });
  expect(c.requests).toHaveLength(1);
});

it('keeps partial messages distinct and clears interrupted calls', async () => {
  const c = setup(sse(partial, { ...partial, uuid: 'b', content_delta: { content: 'Другой' } },
    { ...response, uuid: 'b', content: {} }, { ...response, interrupted: true, content: { tool_calls: [call] } }));
  await c.run(user);
  expect(c.events.slice(-2)).toMatchObject([
    { type: 'assistant_final', uuid: 'b', content: 'Другой', toolCalls: [] },
    { type: 'assistant_final', uuid: 'a', content: 'начало', cancelled: true, toolCalls: [] },
  ]);
});

it.each([user, tool])('replays the same $role body after a truncated stream and an empty final', async request => {
  const c = setup(sse({ uuid: 'lost', role: 'user', finished: true }, partial), Response.json({}),
    sse({ ...response, content: { content: ' ' } }), Response.json({}), sse(response));
  await c.run(request);
  expect(delays).toEqual([1500, 1500]);
  expect(c.requests.map(r => r.init.method)).toEqual(['POST', 'GET', 'POST', 'GET', 'POST']);
  expect(c.requests[1].url).toBe('https://example.test/chat_api/v1/conversations/c');
  expect(c.requests[1].init.headers).toEqual({ Authorization: 'TEST-ONLY', 'Session-Id': '' });
  expect(new Set(c.requests.filter(r => r.init.method === 'POST').map(r => r.init.body)).size).toBe(1);
  expect(c.events.map(x => x.type)).toEqual(['assistant_delta', 'discard_deltas', 'discard_deltas', 'assistant_final']);
});

it.each([user, tool])('stops after three retries for $role', async request => {
  const c = setup(...Array.from({length: 7}, () => sse()));
  await expect(c.run(request)).rejects.toMatchObject({ errorType: 'incomplete_stream' });
  expect(c.requests).toHaveLength(7);
  expect(delays).toEqual([1500, 1500, 1500]);
});

it('honors Retry-After for a tool and resends serialized results, including plain content', async () => {
  const c = setup(new Response('', { status: 429, headers: { 'Retry-After': '2' } }), sse(response));
  await c.run({ ...tool, no_generate: false, user_content: { content: 'следующий', mode: 'plan' },
    content: [
      { tool_call_id: 'r', status: 'ok', plain_content: 'file', content: '{"request_markdwon":"Read","details":{"auto_call":true}}' },
      { tool_call_id: 's', status: 'rejected', content: null },
    ] });
  expect(delays).toEqual([2000]);
  expect(c.requests[0].init.body).toBe(c.requests[1].init.body);
  expect(JSON.parse(String(c.requests[1].init.body))).toEqual({
    parent_uuid: 'a', role: 'tool', no_generate: false,
    content: [{ tool_call_id: 'r', status: 'ok', content: 'file', plain_content: 'file',
      details: { auto_call: true, request_markdown: 'Read' } }, { tool_call_id: 's', status: 'rejected', content: null }],
    user_content: { content: { instruction: 'следующий' }, mode: 'plan', tools: [], plan_view: 'chat',
      send_method: 'text', auto_memory_enabled: true },
  });
});

it('accepts an echo without generation and omits unused fields', async () => {
  const c = setup(sse({ uuid: 'result', role: 'tool', parent_uuid: 'a', finished: true }));
  await c.run({ ...tool, no_generate: true });
  expect(c.requests).toHaveLength(1);
  expect(JSON.parse(String(c.requests[0].init.body))).toEqual({ ...tool, no_generate: true });
  expect(c.events).toEqual([{ type: 'echo', role: 'tool', uuid: 'result', parentUuid: 'a' }]);
});

it('ignores assistant calls following a no_generate decision and retains the receipt', async () => {
  const echo = { uuid: 'result', role: 'tool', parent_uuid: 'a', finished: true };
  const call = { id: 'next', function: { name: 'Delete', arguments: '{}' } };
  const c = setup(sse(echo, { ...response, uuid: 'after', content: { content: null, tool_calls: [call] } }));
  await c.run({ ...tool, no_generate: true });
  expect(c.requests).toHaveLength(1);
  expect(c.events).toEqual([{ type: 'echo', role: 'tool', uuid: 'result', parentUuid: 'a' }]);
});

it('moves a missing parent only to a known branch ancestor', async () => {
  const c = setup(new Response('', { status: 404 }), Response.json({}), sse(response));
  await c.run({ ...user, previousParents: ['older'] });
  const post = JSON.parse(String(c.requests[0].init.body));
  expect(post).not.toHaveProperty('previousParents');
  expect(JSON.parse(String(c.requests[2].init.body))).toEqual({ ...post, parent_uuid: 'older' });
});

it('stops reading and sending on cancellation', async () => {
  const c = setup(sse(partial, response));
  await expect(c.run(user, new AbortController())).rejects.toMatchObject({ name: 'AbortError' });
  expect(c.requests).toHaveLength(1);
  expect(c.events.map(e => e.type)).toEqual(['assistant_delta']);
  expect(delays).toEqual([]);
});

it('propagates a stream or validation error without committing or retrying calls', async () => {
  for (const r of [sse(partial, { error: 'invalid', error_type: 'validation' }),
    Response.json({ error: 'invalid', error_type: 'validation' }, { status: 422 })]) {
    const c = setup(r);
    await expect(c.run(tool)).rejects.toMatchObject({ errorType: 'validation' });
    expect(c.events.some(e => e.type === 'assistant_final')).toBe(false);
    expect(c.requests).toHaveLength(1);
  }
});

it('uploads a single multipart file, checks the metadata and polls until ready', async () => {
  const { requests } = setup();
  const states = ['processing', 'processing', 'processing', 'ready'];
  const client = new NaparnikClient({
    getBaseUrl: () => 'https://example.test', getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), init: init! });
      return Response.json({ uuid: 'abc', status: states.shift() });
    },
  });
  const id = await client.uploadTalksAttachment('note.txt', new Blob(['Тест'], { type: 'text/plain' }));
  expect(id).toBe('abc');
  const url = 'https://example.test/chat_api/v1/attachments';
  expect(requests.map(r => [r.init.method, r.url])).toEqual([
    ['POST', url], ['GET', url + '/abc'], ['GET', url + '/abc'], ['GET', url + '/abc'],
  ]);
  expect(requests[0].init.headers).toEqual({ Authorization: 'TEST-ONLY', 'Session-Id': '' });
  expect(requests[1].init.headers).toEqual({ Authorization: 'TEST-ONLY', 'Session-Id': '', 'Content-Type': 'application/json' });
  const attachment = (requests[0].init.body as FormData).get('file') as File;
  expect(attachment.name).toBe('note.txt');
  expect(attachment.type).toBe('text/plain');
  expect(await attachment.text()).toBe('Тест');
  expect(delays).toEqual([1000]);
});

it('signals the page for rendered tool messages and matching rendered echoes only', async () => {
  const echo = { role: 'tool', finished: true, content: { tool_call_id: 'r', status: 'ok', content: 'plain' } };
  const rendered = { ...echo, render_info: [{}] };
  const c = setup(sse(
    { ...echo, uuid: 'plain' },
    { ...rendered, uuid: 'different', content: { ...echo.content, tool_call_id: 'unknown' } },
    { ...rendered, uuid: 'matching' },
    { ...rendered, uuid: 'unfinished', content: null, finished: false },
    { ...rendered, uuid: 'standalone', content: null },
    response,
  ));
  await c.run(tool);
  expect(c.events.map(e => e.type)).toEqual([
    'tool_render', 'tool_render', 'tool_result', 'tool_result', 'tool_result', 'echo', 'echo', 'assistant_final',
  ]);
  const other = setup(sse({ ...rendered, uuid: 'r' }, response));
  await other.run(user);
  expect(other.events.map(e => e.type)).toEqual(['tool_result', 'assistant_final']);
});
