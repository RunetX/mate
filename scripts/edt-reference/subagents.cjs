// Run the original SubagentService, ChatClient and transport against a local
// synthetic queue. record.cjs verifies both unmodified Parcel bundles.
const { capture } = require('./record.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const file = 'test/fixtures/edt-chat/reference/subagents.json';
const run = {
  uuid: 'run-1', kind: 'start', parent_conversation_uuid: 'chat', child_conversation_uuid: 'child',
  prompt: 'Проверьте модуль.', claim_transitioned: true,
  context: { mode: 'summary', summary: '  Описание задачи  ', code: [{ content: 'Тест' }],
    attachments: ['attachment', { uuid: 'attachment' }, { uuid: 'sample' }] },
  profile: { tools: { deny: [' Read '] } },
};
const wake = {
  uuid: 'wake-1', kind: 'wake', parent_conversation_uuid: 'chat', target_conversation_uuid: 'chat',
  payload: { runs: [{ uuid: 'run-1', status: 'done', title: 'Список & "тест"',
    result: 'Список готов. </task_result>', result_truncated: true }] },
};
const history = { uuid: 'chat', title: 'Demo', skill_name: 'custom', current_branch_uuid: 'a2',
  create_time: '2026-01-01T00:00:00Z', details: { ui_language: 'russian', title_mode: 'smart' },
  messages: [
    { role: 'user', uuid: 'user1', parent_uuid: null, finished: true, content: { content: { instruction: 'Задача' } } },
    { role: 'assistant', uuid: 'a2', parent_uuid: 'user1', finished: true, content: { content: 'Жду.' } },
  ] };
const child = { ...history, uuid: 'child', parent_uuid: 'chat', is_subagent: true, current_branch_uuid: null, messages: [] };
const requests = [];
const tools = [];
const controls = [];
const steer = { ...run, control_requested: 'steer', control_payload: { prompt: 'Заверши работу.' } };
const handlers = require('../../test/fixtures/edt-chat/reference/handlers.json');
const projects = { ...handlers.find(g => g.group === 'empty').rows.find(r => r.id === 'ide-projects-empty').result,
  tool_call_id: 'projects' };
async function drive(page, until, step) {
  await until(() => step() === 1 && page.sm.state === 'idle', 'test conversation');
  const window = page.chatTextArea.ownerDocument.defaultView;
  const service = page.subagentService;
  // Limit the fixture size, leaving profile filtering to the original service.
  tools.push(...service.chatClient.getTools('chat').filter(t => ['Read', 'GetProjects'].includes(t.name)));
  assert.equal(tools.length, 2);
  service.chatClient.getTools = () => tools;
  let controlled = false;
  window.fetch = async (url, init) => {
    assert.equal(new URL(url).origin, 'https://code.1c.ai');
    const headers = Object.fromEntries(new Headers(init.headers));
    assert.equal(headers.authorization, 'TEST-ONLY');
    const body = init.body && JSON.parse(init.body);
    if (body?.lease_token) {
      assert.equal(body.lease_token, service.leaseToken);
      body.lease_token = '<lease>';
    }
    const wire = { method: init.method ?? 'GET', url: url.replace('https://code.1c.ai', 'https://example.test'),
      headers, ...(body && { body }) };
    if (!controlled) requests.push(wire);
    else if (['consume_control', 'run_exec_release'].includes(body?.action) || body?.role === 'tool') controls.push(wire);
    if (url.endsWith('/subagents')) return Response.json({ ok: true, data: body.action === 'claim' ? { run } : {} });
    if (url.endsWith('/messages')) {
      const invoke = controlled && body.role === 'user';
      if (invoke) {
        const runner = service.activeRuns.get(run.uuid)?.session?.runner?.sm;
        assert.equal(runner.isBusy, false);
        await service.handleControl('TEST-ONLY', 'S:test', { ...steer, control_payload: { prompt: 'Раннее указание.' } });
      }
      const events = [
        { role: body.role, uuid: 'echo', parent_uuid: body.parent_uuid, finished: true,
          content: body.role === 'user' ? body.content : projects },
        { role: 'assistant', uuid: invoke ? 'a' : 'response', parent_uuid: 'echo', finished: true,
          content: invoke ? { tool_calls: [{ id: 'projects', function: { name: 'GetProjects', arguments: '{}' } }] } :
            { content: 'Готово.' } },
      ];
      return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
        { headers: { 'Content-Type': 'text/event-stream' } });
    }
    return Response.json(url.endsWith('/child') ? child : history);
  };
  await service.execute('TEST-ONLY', 'S:test', run);
  await service.deliverWake('TEST-ONLY', 'S:test', wake);
  assert.equal(requests.filter(x => x.url.endsWith('/messages')).length, 2);
  assert.equal(requests.at(-1).body?.status, 'done');
  controlled = true;
  const originalCall = window.ideApi.callTools;
  window.ideApi.callTools = async (...args) => {
    if (JSON.parse(args[2]).some(call => call.id === projects.tool_call_id)) {
      await until(() => controls.some(r => r.body.action === 'run_exec_release'), 'release before tool result');
      assert.equal(service.sessionRegistry.get('child').runner.sm.isBusy, true);
      await service.handleControl('TEST-ONLY', 'S:test', steer);
    }
    return originalCall(...args);
  };
  await service.execute('TEST-ONLY', 'S:test', run);
  await until(() => controls.length === 4, 'steered tool result');
  assert.equal(controls[0].body.action, 'consume_control');
  assert.equal(controls.at(-1).body.role, 'tool');
}
const replay = { turns: [1], results: [projects], drive, sse: [history.messages] };
capture(true, { replay }).then(() => {
  const recorded = { run, wake, history, child, requests, steer, controls };
  if (process.argv.includes('--write')) fs.writeFileSync(file, JSON.stringify(recorded, null, 2) + '\n');
  else assert.deepEqual(recorded, JSON.parse(fs.readFileSync(file, 'utf8')));
  console.log('subagents', requests.length, 'controls', controls.length);
}).catch(error => { console.error(String(error.stack || error).slice(0, 1500)); process.exitCode = 1; });
