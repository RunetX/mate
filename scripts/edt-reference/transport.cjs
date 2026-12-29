const assert = require('node:assert/strict');

async function record(capture) {
  const failures = [
    { status: 429, body: { error: { message: 'Try again in 1.75 seconds' } } },
    { status: 503, retryAfter: '102', body: { error: 'Try again in 4 seconds' } },
    { status: 429, retryAfter: '0', body: { error: 'Try again in 2 seconds' } },
  ];
  const waits = [];
  let waiting = false;
  let count = 0;
  const malformed = 'data:' + JSON.stringify({ role: 'assistant', uuid: 'ignored', finished: true,
    content: { tool_calls: [{ id: 'never', function: { name: 'Read', arguments: '{}' } }] } }) + '\n\n';
  const transport = {
    errors: failures.map(() => 'sendMessage is not ok'),
    prepare(window) {
      const later = window.setTimeout.bind(window);
      window.setTimeout = (fn, delay, ...args) => {
        if (waiting && delay >= 1000) {
          waits.push(delay);
          waiting = false;
          return later(fn, 0, ...args);
        }
        return later(fn, delay, ...args);
      };
    },
    retry(body) {
      if (body.role !== 'tool' || count === failures.length) return;
      const { status, body: error, retryAfter } = failures[count++];
      queueMicrotask(() => { waiting = true; });
      return Response.json(error, { status, headers: retryAfter ? { 'retry-after': retryAfter } : {} });
    },
    prefix: () => ': heartbeat 1\n' + malformed,
  };
  const results = [{ role: 'tool', tool_call_id: 'r', name: 'GetProjects', status: 'ok', content: '[]' }];
  const sse = [[
    { role: 'user', uuid: 'question', finished: true, parent_uuid: null },
    { role: 'assistant', uuid: 'a', parent_uuid: 'question', finished: true, content: {
      content: '', tool_calls: [{ id: 'r', function: { name: 'GetProjects', arguments: '{}' } }] } },
  ], [
    { role: 'tool', uuid: 't', parent_uuid: 'a', finished: true, content: results[0] },
    { role: 'assistant', uuid: 'final', parent_uuid: 't', finished: true, content: { content: 'Готово.' } },
  ]];
  const { trace } = await capture(false, { replay: { transport, sse, results, turns: [2] } });
  assert.equal(trace.calls.length, 1);
  assert.equal(trace.outcomes[0].uuid, 'final');
  assert.equal(waits.length, failures.length);
  return { failures, waits, malformed, sse, results, calls: trace.calls, requests: trace.requests, outcomes: trace.outcomes };
}

module.exports = { record };
