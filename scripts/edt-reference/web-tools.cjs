// Replay native chat UI callbacks on the original web client with a synthetic IDE.
const assert = require('node:assert/strict');
const { capture } = require('./record.cjs');
const queries = require('../../test/fixtures/edt-chat/reference/query-validator.json');
const first = { id: 'scope', text: 'Где искать?', options: [
  { label: 'Модуль', description: 'Проверить BSL' }, { label: 'Везде' },
] };
const second = { id: 'files', label: 'Файлы', text: 'Какие файлы?', multiSelect: true,
  options: [{ label: 'BSL' }, { label: 'XML', description: 'Метаданные' }] };
const one = { questions: [first] }, many = { questions: [first, second] };
const plan = { reason: 'Проверить изменения', plan_need: 'clear' };
const exit = { plan_severity: 'normal', review_reason: 'Проверить план' };
const edit = { description: 'Добавить поле' };
const cases = [
  ['question', [['AskUser', one, { questionText: first.text, answer: 'Модуль', details: [first.options[0]] }]]],
  ['custom', [['AskUser', one, { questionText: first.text, answer: 'Только в формах' }]]],
  ['multiple', [['AskUser', many, { answers: { [first.text]: 'Везде', [second.label]: ['BSL', 'XML'] },
    details: [{ ...first.options[1], questionKey: first.text },
      ...second.options.map(o => ({ ...o, questionKey: second.label }))] }]]],
  ['manual', [['MetaDataEdit', edit, { answer: 'done' }], ['FormEdit', edit, { answer: 'done' }]]],
  ['decline', [['AskUser', one, { declined: true, questionText: first.text }]]],
  ['decline-many', [['AskUser', many, { declined: true, questionKeys: [first.text, second.label] }]]],
  ['decline-manual', [['FormEdit', edit, { declined: true }]]],
  ['plan', [['EnterPlanMode', plan, { approved: true }], ['PlanExit', exit, { approved: true }]]],
  ['decline-enter', [['EnterPlanMode', plan, { approved: false }]]],
  ['decline-exit', [['EnterPlanMode', plan, { approved: true }], ['PlanExit', exit, { approved: false }]]],
  ['no-path', [['ReadPlanFile', {}], ['WritePlanFile', { content: 'План' }],
    ['EditPlanFile', { old_content: 'План', new_content: 'Итог' }], ['DeletePlanFile', {}]]],
  ['skill', [['Skill', { name: 'review' }], ['NoCall', {}]]],
  ['decline-delete', [['Delete', { path: 'src/CommonModules/Trace/Module.bsl' }, { reject: true }]]],
  ['decline-execute', [['Execute', {}, { reject: true }]]],
  ['amend-delete', [['Delete', { path: 'src/CommonModules/Trace/Module.bsl' }, { reject: true, comment: 'Сохранить модуль' }]]],
  ['debug-disabled', [['1c_debug', { command: 'listBreakpoints', params: {} }]]],
  ['validate', [['ValidateQuery', {}], ['ValidateQuery', { query: '   ' }]]],
  ['validate-query', queries.map(q => ['ValidateQuery', q.args])],
  ['code', [['Code', {}], ['Code', { language: 'ts', code: ' ' }]]],
  ['code-worker', [
    ['Code', { code: 'console.log("Demo", {n: 2}); console.warn("done"); return {sum: 2 + 3};' }],
    ['Code', { code: 'return await tools.safe("Execute", {});', timeout_ms: 1500 }],
    ['Code', { code: 'return null;' }],
    ['Code', { code: 'return (await tools.Read({path:"src/CommonModules/Trace/Module.bsl"})).content;' }],
    ['Code', { code: 'return require("fs");' }],
    ['Code', { code: 'return await callTool("Execute", {x:1});' }],
    ['Code', { code: 'await tools.Read({path:"src/CommonModules/Trace/Module.bsl"});\nreturn await callTool.raw("NoCall");' }],
    ['Code', { code: 'await tools.Read.raw({path:"src/CommonModules/Trace/Module.bsl"});\nthrow Error("Demo");' }],
    ['Code', { code: 'for(let n = 0; n < 20; n++) await tools.safe("NoCall");\nreturn Boolean(await tools.Read({path:"src/CommonModules/Trace/Module.bsl"}));' }],
    ['Code', { code: 'const a = {}; a.self = a; try { await tools.Read(a) } catch(e) { return e.message; }' }],
    ['Code', { code: 'try { await callTool("NoCall", {n:2}); } catch(e) { return [e.__sandboxKind,e.__sandboxCall,e.__sandboxTool,e.__sandboxArgs]; }' }],
  ]],
  ['unknown-skill', [['Skill', { name: 'missing' }]]],
];

async function scenario(key, inputs, receipts = []) {
  const calls = inputs.map(([name, args], i) => ({
    id: key + '-' + i, function: { name, arguments: JSON.stringify(args) },
  }));
  const sse = calls.map((call, i) => [
    ...i ? [] : [{ role: 'user', uuid: 'user1', parent_uuid: null, finished: true }],
    { role: 'assistant', uuid: 'a' + (i + 1), parent_uuid: i ? 'a' + i : 'user1',
      finished: true, content: { content: null, tool_calls: [call] } },
  ]);
  sse.push([{ role: 'assistant', uuid: 'end', parent_uuid: 'a' + calls.length,
    finished: true, content: { content: 'Готово.' } }]);
  const choices = [];
  async function drive(page, until, step, confirmations) {
    for (const [i, [name, , action]] of inputs.entries()) {
      if (!action) continue;
      const tc = page.tc;
      const id = calls[i].id;
      await until(() => step() > i + 1 || tc.currentPendingEval || tc.pendingPlanEnter || tc.pendingPlanExit ||
        tc.interactive.pendingToolIds?.has(id), key + ' UI');
      assert.equal(step(), i + 1, 'Unexpected automatic decision ' + id);
      if (action.confirm) {
        assert.equal(tc.currentPendingEval.toolCallId, id);
        assert.equal(tc.currentConfirmOptions[0].kind, 'allow-this');
        confirmations.push(id);
        await tc.selectOptionByIndex(0);
        continue;
      }
      choices.push({ id, action });
      if (action.reject) {
        assert.equal(tc.currentPendingEval.toolCallId, id);
        await tc.rejectCurrentTool(action.comment);
      } else if (name === 'EnterPlanMode') tc.resolvePlanEnter(action);
      else if (name === 'PlanExit') tc.resolvePlanExit({ ...action, planFilePath: tc.pendingPlanExit.planFilePath });
      else await tc.handleInteractiveAnswer(tc.interactive.pendingMessage, id, name, action);
    }
  }
  const nestedRead = key === 'code-worker' && require('../../test/fixtures/edt-chat/reference/handlers.json')
    .flatMap(b => b.rows).find(r => r.id === 'file-read');
  const { trace } = await capture(true, { replay: { turns: [sse.length], sse: structuredClone(sse), results: receipts, nestedRead,
    codeWorker: key === 'code-worker', queries: key === 'validate-query' && queries, drive, confirm: calls.map(c => c.id) } });
  const posts = trace.requests.filter(r => r.body?.role === 'tool');
  if (key === 'code-worker') for (const [i, post] of posts.entries()) {
    const [receipt] = post.body.content;
    assert.equal(receipt.status, i >= 4 && i <= 7 ? 'error' : 'ok', receipt.content);
    if (i !== 4) { // require() is rejected before the worker starts.
      for (const item of [receipt.details, ...receipt.details.tool_calls]) {
        assert.ok(Number.isFinite(item.duration_ms) && item.duration_ms >= 0);
        item.duration_ms = 3;
      }
    }
  }
  if (key === 'validate-query') for (const [index, post] of posts.entries()) {
    // Parse the real stdout through the web client, including the two
    // diagnostics Xtext can emit for the same syntax error.
    const [receipt] = post.body.content;
    assert.equal(receipt.status, 'ok', receipt.content);
    const result = JSON.parse(receipt.content);
    const probe = queries[index];
    assert.equal(result.project, probe.args.project_name);
    assert.equal(result.issue_count, probe.std_out.match(/^AIISSUE\t/gm)?.length ?? 0);
    assert.equal(result.issues.length, Math.min(100, result.issue_count));
  }
  assert.equal(posts.length, calls.length);
  assert.deepEqual(trace.sse, sse);
  // UI results are produced in JS. For IDE calls, count actual bridge dispatches.
  const ide = new Set(['1c_debug', 'Execute', 'Delete']);
  const executed = posts.flatMap(post => post.body.content.filter(r => !ide.has(r.name) ||
    trace.calls.some(c => c.id === r.tool_call_id)).map(r => r.tool_call_id));
  if (nestedRead) assert.equal(trace.calls.length, 4);
  return { key, sse, choices, executed, ...((receipts.length || nestedRead) && { bridge: trace.calls }),
    requests: trace.requests, confirmations: trace.confirmations, outcome: trace.outcomes[0] };
}

async function planFiles(samples) {
  // Give the Java probe's private directory the same virtual home as the JS host.
  const dir = 'C:/Home/.workmate/plans/';
  const rows = JSON.parse(JSON.stringify(samples), (_, v) => typeof v === 'string'
    ? v.replaceAll('C:\\Demo\\', dir).replaceAll('C%3A/Demo/', dir.replace(':', '%3A')) : v);
  const inputs = [['EnterPlanMode', plan, { approved: true }]];
  for (const [index, row] of rows.entries()) {
    const { path, ...args } = row.args;
    assert.equal(row.id, 'plan-file-' + (index + 1));
    inputs.push([row.name + 'PlanFile', args, row.name === 'Delete' ? { confirm: true } : undefined]);
  }
  inputs.push(['PlanExit', exit, { approved: true }]);
  const output = await scenario('plan-file', inputs, rows.map(r => r.result));
  assert.deepEqual(output.bridge.map(call => ({ id: call.id, name: call.function.name, args: JSON.parse(call.function.arguments) })),
    rows.map(({ id, name, args }) => ({ id, name, args })));
  return output;
}

// Use the same unprotected Demo and the Java probe's exact arguments and
// receipts. Only the call IDs belong to this new conversation.
async function planWrite(batches) {
  const rows = batches.flatMap(b => b.rows);
  const inputs = [['EnterPlanMode', plan, { approved: true }]];
  const results = [];
  function fromJava(id) {
    const row = rows.find(r => r.id === id);
    assert.equal(row.result.status, 'ok');
    const result = structuredClone(row.result);
    result.tool_call_id = 'plan-write-' + inputs.length;
    if (row.name === 'Edit') {
      result.details.response_markdown = result.details.response_markdown.replace(
        'edt-diff://' + id, 'edt-diff://' + result.tool_call_id);
    }
    results.push(result);
    inputs.push([row.name, row.args]);
  }
  fromJava('ide-projects');
  inputs.push(['PlanExit', exit, { approved: true }]);
  fromJava('ide-projects');
  fromJava('mutation-write');
  fromJava('mutation-edit-occurrence');
  return scenario('plan-write', inputs, results);
}

module.exports = { cases, scenario, planFiles, planWrite };
if (require.main === module) (async () => {
  for (const [key, inputs] of cases) {
    if (process.argv.length > 3 && !process.argv.slice(3).includes(key)) continue;
    try {
      const out = await scenario(key, inputs);
      console.log(key, JSON.stringify([out.requests.map(p => [p.url, p.body]), out.confirmations, out.outcome]).slice(0, 2600));
    } catch (e) { console.log(key, e.message.slice(0, 480)); process.exitCode = 1; }
  }
})();
