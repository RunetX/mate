// Offline recording with the verified bundles and IDE bridge from record.cjs.
const { capture } = require('./record.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const finished = (input_token_count, result_token_count) =>
  ({ success: true, result: { status: 'COMPACT_FINISHED', input_token_count, result_token_count } });
const limited = { success: true, result: { status: 'COMPACT_LIMITED' } };
const tests = [
  ['manual', finished(9000, 3456), '  сохранить примеры  '], ['manual-limited', limited, ''],
  ['finished', finished(9000, 3456)], ['string-counts', finished('9000', '1200')],
  ['boundary-101', finished(9000, 101)], ['boundary-100', finished(9000, 100)],
  ['same', finished(9000, 9000)], ['larger', finished(9000, 9001)],
  ['missing-counts', finished()], ['invalid-count', finished('bad', 200)],
  ['limited', limited], ['busy', { success: false }], ['failed', { ...finished(9000, 3456), success: false }],
  ['unknown', { success: true, result: { status: 'COMPACT_UNKNOWN' } }],
  ['missing-result', { success: true }], ['empty', {}], ['timeout', null],
];
const replay = {
  sse: [[{ role: 'user', uuid: 'user1', parent_uuid: null, finished: true },
    { role: 'assistant', uuid: 'a2', parent_uuid: 'user1', finished: true, content: { content: 'Готово.' } }]],
  results: [], turns: [1], drive,
};
const result = { initial: { token_count: 9000, max_context_length: 100000 }, cases: [] };

async function drive(page, until, step) {
  await until(() => step() === 1 && page.sm.state === 'idle', 'synthetic conversation');
  const window = page.chatTextArea.ownerDocument.defaultView;
  const { ChatPage, COMPACT_EXECUTION_TIMEOUT_MS } = window.parcelRequire8dee('b17dI');
  assert(page instanceof ChatPage);
  result.timeoutMs = COMPACT_EXECUTION_TIMEOUT_MS;
  const timeout = window.setTimeout.bind(window);
  const cmd = page.commandPalette.getCommandByName('/compact');
  for (const [name, response, instruction] of tests) {
    const requests = [], timers = [];
    const param = instruction ?? '';
    window.fetch = async (url, init) => {
      assert.equal(new URL(url).origin, 'https://code.1c.ai');
      const headers = Object.fromEntries(new Headers(init.headers));
      assert.equal(headers.authorization, 'TEST-ONLY');
      requests.push({ method: init.method, url: url.replace('https://code.1c.ai', 'https://example.test'),
        headers, body: JSON.parse(init.body) });
      return name === 'timeout' ? new Promise(() => {}) : Response.json(response);
    };
    window.setTimeout = (fn, ms, ...args) => {
      timers.push(ms);
      return timeout(fn, ms === 3000 ? 0 : ms === result.timeoutMs ? 60 : ms, ...args);
    };
    page.mainDialogTokens = result.initial.token_count;
    page.maxContextLength = result.initial.max_context_length;
    if (instruction !== undefined) {
      page.handleCommand('/compact', param);
      await until(() => page.compactPhase === 'idle', 'manual compact');
      assert(timers.indexOf(3000) >= 0 && timers.indexOf(3000) < timers.indexOf(result.timeoutMs));
      result.cancelMs = 3000;
    } else {
      page._pushCommandMessage('/compact', cmd, 'loading', null, param, false, '', undefined, { queued: true });
      await page._runQueuedCompact({ kind: 'compact', compactParam: param });
    }
    const { note } = page.chat.messages.filter(m => m.role === 'command').at(-1).content;
    assert.equal(requests.length, 1);
    result.request ??= { ...requests[0], body: { param: '' } };
    assert.deepEqual(requests[0], { ...result.request, body: { param } });
    result.cases.push({ name, instruction, response, tokenCount: page.mainDialogTokens, note: note ?? null });
  }
}

capture(true, { replay }).then(() => {
  const file = path.resolve('test/fixtures/edt-chat/reference/compact.json');
  const json = JSON.stringify(result, null, 2) + '\n';
  if (process.argv.includes('--write')) fs.writeFileSync(file, json);
  else assert.deepEqual(JSON.parse(json), JSON.parse(fs.readFileSync(file, 'utf8')));
  console.log('compact', result.cases.length);
}).catch(error => { console.error(String(error.stack || error).slice(0, 1300)); process.exitCode = 1; });
