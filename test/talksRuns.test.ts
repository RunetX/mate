import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThreadStore } from '../src/api/history';
import { ModelRouter } from '../src/api/modelRouter';
import { NaparnikProvider, naparnikConnection } from '../src/api/provider';
import { startedChild } from '../src/api/talksRuns';
import type { ToolContent } from '../src/api/types';
import { ChatController } from '../src/chat/chatController';
import type { ChatStateSnapshot } from '../src/chat/protocol';
import type { TokenManager } from '../src/auth/tokenManager';
import type { DiffPreviewManager } from '../src/editor/diffPreview';
import { ToolRegistry } from '../src/tools/registry';
import * as workspace from '../src/tools/edtWorkspace';
import { createWorkspaceTools } from '../src/tools/workspaceTools';
import { serialized, type Wire } from './support/edtWire';
import { compareRun } from './support/talksSubagents';
import original from './fixtures/edt-chat/reference/subagents.json';

const settings = vi.hoisted(() => ({ root: '', trusted: true }));
const delays = vi.hoisted(() => [] as number[]);
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, _: unknown, opts: { signal?: AbortSignal }) => new Promise<void>((resolve, reject) => {
    opts.signal?.throwIfAborted();
    delays.push(ms);
    const timer = setTimeout(resolve, ms);
    opts.signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(opts.signal!.reason);
    }, { once: true });
  }),
}));
vi.mock('vscode', () => ({
  commands: {},
  workspace: {
    get workspaceFolders() { return [{ name: 'Demo', uri: { scheme: 'file', fsPath: settings.root } }]; },
    getConfiguration: () => ({ get: (_: string, fallback: unknown) => fallback }),
    textDocuments: [], get isTrusted() { return settings.trusted; },
  },
  window: {},
}));

const { run, wake, child, history } = original;
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
beforeEach(() => {
  vi.useFakeTimers();
  delays.length = 0;
  settings.root = process.cwd() + '/test/absent-' + crypto.randomUUID();
  settings.trusted = true;
  vi.stubGlobal('fetch', () => { throw Error('No network'); });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const stream = (frames: object[]) => new Response(frames.map(frame => 'data: ' +
  JSON.stringify({ finished: true, ...frame }) + '\n\n').join(''), { headers: { 'Content-Type': 'text/event-stream' } });
const answer = (id: string, parent: string | null) => stream([
  { role: 'user', uuid: id + '-user', parent_uuid: parent },
  { role: 'assistant', uuid: id, parent_uuid: id + '-user', content: { content: 'Готово.' } },
]);

type Body = Record<string, any>;
async function setup(override?: (path: string, body: Body, signal: AbortSignal) => Response | Promise<Response> | undefined,
  authorize = true, enableWrite = false, start: object = { subagent_id: 'child' }) {
  const calls: (Wire & { body?: Body })[] = [];
  const polls: ((payload: object) => void)[] = [];
  const parent = '/chat_api/v1/conversations/chat';
  let started = false;
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    getProject: () => ({ name: 'Demo', root: settings.root, configuration: { name: 'Demo', type: 'Configuration' } }),
    fetchImpl: async (input, init) => {
      const request = serialized(input, init);
      const body = request.body as Body | undefined;
      const path = new URL(request.url).pathname;
      if (path.endsWith('/create_session')) return Response.json({ session_id: 'S:test' });
      if (body?.action === 'pending') return new Promise((resolve, reject) => {
        const respond = (data: object) => resolve(Response.json({ ok: true, data }));
        polls.push(respond);
        init!.signal!.addEventListener('abort', () => {
          const index = polls.indexOf(respond);
          if (index >= 0) polls.splice(index, 1);
          reject(init!.signal!.reason);
        }, { once: true });
      });
      if (body?.action === 'list_children') return Response.json({ ok: true, data: { children: [] } });
      if (started && !path.endsWith('/info')) {
        calls.push(request as Wire & { body?: Body });
        const result = override?.(path, body ?? {}, init!.signal!);
        if (result) return result;
      }
      if (path.endsWith('/subagents')) return Response.json({ ok: true, data: body?.action === 'claim' ? { run } : {} });
      if (path.endsWith('/child')) return Response.json(child);
      if (path === parent) return Response.json(started ? history : { ...history, current_branch_uuid: null, messages: [] });
      if (path === parent + '/messages' && !started) {
        if (body?.role === 'user') return stream([
          { role: 'user', uuid: 'user1', parent_uuid: null },
          { role: 'assistant', uuid: 'a1', parent_uuid: 'user1', content: { tool_calls: [
            { id: 'launch', function: { name: 'StartSubagent', arguments: '{}' } },
          ] } },
        ]);
        if (body?.content?.[0]?.status !== 'accepted') throw Error('Expected approved start');
        return stream([
          { role: 'tool', uuid: 'receipt', parent_uuid: 'a1', content: { status: 'ok', tool_call_id: 'launch',
            name: 'StartSubagent', content: JSON.stringify(start) } },
          { role: 'assistant', uuid: 'a2', parent_uuid: 'receipt', content: { content: 'Жду.' } },
        ]);
      }
      if (path.endsWith('/messages') && body?.role === 'tool') return stream([
        { role: 'tool', uuid: 'result', parent_uuid: body.parent_uuid, content: body.content },
        { role: 'assistant', uuid: 'final', parent_uuid: 'result', content: { content: 'Готово.' } },
      ]);
      if (path.endsWith('/messages')) return answer(path.includes('/child/') ? 'child-reply' : 'parent-reply', body?.parent_uuid);
      return Response.json({ conversations: [], folders: [] });
    },
  });
  const router = new ModelRouter(provider, new ThreadStore());
  const registry = new ToolRegistry();
  for (const tool of createWorkspaceTools()) registry.register(tool);
  const write = vi.fn(async () => ({ status: 'ok' as const, content: '' }));
  if (enableWrite) registry.register({
    definition: { name: 'write_file', description: 'test', parameters: { type: 'object', properties: {} } },
    readOnly: false, execute: write,
  });
  const controller = new ChatController(router, { hasToken: async () => true, onDidChangeToken: vi.fn() } as unknown as TokenManager,
    registry, {} as DiffPreviewManager);
  let state!: ChatStateSnapshot;
  controller.attachWebview(msg => { if (msg.type === 'state') state = msg.state; });
  router.openTalksView({ refresh() {}, children() {} });
  const view = router.talksView!;
  await view.list(100);
  await tick();
  await controller.loadConversation('chat');
  await controller.setToolApprovalMode('auto');
  if (authorize) await controller.sendSkillPrompt({ prompt: 'Задача', displayLabel: 'Задача',
    allowedTools: ['Read', 'GetProjects', 'StartSubagent', ...(enableWrite ? ['Write'] : [])] });
  expect(state.error).toBeNull();
  started = true;
  const poll = async (pending: unknown[], controls: unknown[] = []) => {
    view.agents.nudge();
    await tick(1);
    const respond = polls.shift();
    expect(respond).toBeDefined();
    respond!({ pending, controls });
    await tick(1);
  };
  const actions = () => calls.flatMap(r => r.body?.action ? [r.body.action] : []);
  return { router, controller, state: () => state, calls, actions, poll, write, stop: () => router.stop() };
}

it('matches original SubagentService, child and parent serialized fetches through both controllers', async () => {
  const { calls, poll, state, stop } = await setup();
  await poll([run, run]);
  await poll([run, wake, wake]);
  await poll([wake, { ...run, uuid: 'later' }]);
  const tokens = new Set(calls.flatMap(r => r.body?.lease_token ? [r.body.lease_token] : []));
  expect(tokens.size).toBe(1);
  expect([...tokens][0]).toMatch(/^\d+-[0-9a-z]+$/);
  for (const r of calls) if (r.body?.lease_token) r.body.lease_token = '<lease>';
  await compareRun('requests', calls);
  expect(state().activeConversationId).toBe('chat');
  expect(state().messages.map(m => m.id)).toEqual(['user1', 'a1', 'a2', 'parent-reply-user', 'parent-reply']);
  stop();
});

it('refuses a history entry, an unapproved call and a mismatched tool result as sources of authority', async () => {
  const { calls, poll, stop } = await setup(undefined, false);
  await poll([run, wake]);
  expect(calls).toEqual([]);
  const allowed: ToolContent = { status: 'accepted', tool_call_id: 't', name: 'Task' };
  const echo: ToolContent = { status: 'ok', tool_call_id: 't', structured_content: { subagent_id: 'child' } };
  expect(startedChild([allowed], echo)).toEqual({ child: 'child' });
  for (const other of [{ ...allowed, name: 'GrepResources' }, { ...allowed, tool_call_id: 'u' },
    { ...allowed, status: 'rejected' as const }]) expect(startedChild([other], echo)).toBeUndefined();
  expect(startedChild([allowed], { ...echo, content: '{"subagent_id":"../escape"}' })).toBeUndefined();
  expect(startedChild([allowed], { ...echo, content: '{"subagent_id":"child","run_uuid":"../escape"}' })).toBeUndefined();
  stop();
});

it('pins a run UUID supplied by the approved start and restricts server controls to the same live child', async () => {
  const { router, poll, calls, controller, stop } = await setup(undefined, true, false,
    { subagent_id: 'child', run_uuid: run.uuid });
  const agents = router.talksView!.agents;
  const valid = { subagent_id: 'child', run_uuid: run.uuid };
  expect(agents.ownsTarget(JSON.stringify(valid))).toBe(true);
  for (const bad of [{ subagent_id: 'foreign' }, { run_uuid: 'foreign' }, { target_conversation_uuid: 'other' },
    { session_id: 'S:foreign' }, { parent_conversation_uuid: 'other' }])
    expect(agents.ownsTarget(JSON.stringify({ ...valid, ...bad }))).toBe(false);
  await poll([{ ...run, uuid: 'foreign' }]);
  expect(calls).toHaveLength(0);
  controller.cancelGeneration();
  expect(agents.ownsTarget(JSON.stringify(valid))).toBe(false);
  await poll([run]);
  expect(calls).toHaveLength(0);
  stop();
});

it('never claims another parent, target, session or a stale project and ignores unknown controls', async () => {
  const { calls, poll, stop } = await setup();
  await poll([{ ...run, parent_conversation_uuid: 'other' }, { ...run, target_conversation_uuid: 'foreign' },
    { ...run, child_conversation_uuid: 'unknown' }, { ...run, session_id: 'S:foreign' }, { uuid: run.uuid }, wake],
    [{ ...run, control_requested: 'hard_stop' }]);
  settings.trusted = false;
  await poll([run]);
  settings.trusted = true;
  settings.root = 'C:/Other';
  await poll([run]);
  expect(calls).toEqual([]);
  stop();
});

it.each([false, true])('consumes a pinned stop even before claim completes, in flight=%s', async inFlight => {
  const { control, requests } = original.earlyStop;
  let release!: (response: Response) => void;
  const held = new Promise<Response>(resolve => { release = resolve; });
  const { calls, poll, stop } = await setup((_, body) => body.action === 'claim' ? held : undefined,
    true, false, { subagent_id: 'child', run_uuid: run.uuid });
  if (inFlight) await poll([run]);
  await poll([], [{ ...control, uuid: 'foreign' }, { ...control, child_conversation_uuid: 'other' }]);
  await poll([run], [control, control]);
  release(Response.json({ ok: true, data: { run } }));
  await poll([run, wake], [control]);
  if (inFlight) {
    expect(calls[0]).toStrictEqual(original.requests[0]);
    await compareRun('earlyStop', calls.slice(1));
  } else expect(calls).toStrictEqual(requests);
  stop();
});

it('does not cancel an unpinned run or take over a child already claimed in another client', async () => {
  const { control } = original.earlyStop;
  const { calls, poll, stop } = await setup((_, body) => body.action === 'claim' ?
    Response.json({ ok: true, data: { run: { ...run, claim_transitioned: false } } }) : undefined);
  await poll([], [control]);
  expect(calls).toEqual([]);
  await poll([run]);
  await poll([run, { ...run, uuid: 'another' }], [control]);
  expect(calls).toStrictEqual([original.requests[0]]);
  stop();
});

it.each([{ claim_transitioned: false }, { uuid: 'foreign' }, { child_conversation_uuid: 'other' },
  { parent_conversation_uuid: 'other' }])('rechecks the claim before leasing %j', async patch => {
  const { actions, poll, stop } = await setup((_, body) => {
    if (body.action === 'claim') return Response.json({ ok: true, data: { run: { ...run, ...patch } } });
  });
  await poll([run]);
  expect(actions()).toEqual(['claim']);
  stop();
});

it.each([{ uuid: 'other' }, { parent_uuid: 'other' }, { is_subagent: false }])(
  'refuses inconsistent child metadata %j without sending the prompt or a wake', async patch => {
    const { actions, calls, poll, stop } = await setup(path =>
      path.endsWith('/child') ? Response.json({ ...child, ...patch }) : undefined);
    await poll([run]);
    await poll([wake]);
    expect(calls.filter(r => r.url.endsWith('/messages'))).toEqual([]);
    expect(actions()).toEqual(['claim', 'run_exec', 'finish', 'run_exec_release']);
    expect(calls.find(r => r.body?.action === 'finish')?.body).toEqual({
      action: 'finish', run_uuid: run.uuid, status: 'failed', error: 'не удалось загрузить дочерний диалог child',
    });
    stop();
  });

function pauseChild() {
  let release!: (response: Response) => void;
  let signal!: AbortSignal;
  return {
    intercept(path: string, body: Body, scope: AbortSignal) {
      if (path.endsWith('/child/messages') && body.role === 'user') {
        signal = scope;
        return new Promise<Response>((resolve, reject) => {
          release = resolve;
          scope.addEventListener('abort', () => reject(scope.reason), { once: true });
        });
      }
    },
    release: (response: Response) => release(response),
    signal: () => signal,
  };
}

it('renews the same lease, reports progress and honours only a matching hard stop', async () => {
  const gate = pauseChild();
  const { calls, actions, poll, stop } = await setup(gate.intercept);
  const control = { ...run, control_requested: 'hard_stop', control_payload: { reason: 'Отмена' } };
  await poll([run]);
  await poll([], [{ ...control, child_conversation_uuid: 'other' }]);
  await tick(30000);
  // Keep the stream alive past the initial 60 s frame deadline so it is
  // the matching control that cancels the job, not a transport timeout.
  gate.release(new Response(new ReadableStream({
    start(stream) { stream.enqueue(new TextEncoder().encode(': heartbeat\n\n')); },
  }), { headers: { 'Content-Type': 'text/event-stream' } }));
  await tick(30000);
  expect(gate.signal().aborted).toBe(false);
  const lease = calls.find(r => r.body?.action === 'run_exec')!.body!.lease_token;
  const renew = { action: 'run_exec_renew', run_uuid: run.uuid, lease_token: lease };
  expect(calls.filter(r => r.body?.action === 'run_exec_renew').map(r => r.body)).toEqual([renew, renew]);
  expect(calls.find(r => r.body?.action === 'progress')?.body).toEqual({
    action: 'progress', run_uuid: run.uuid, progress: { phase: 'executing' },
  });
  await poll([], [control, control]);
  expect(gate.signal().aborted).toBe(true);
  await poll([run, wake], [control]);
  await tick(60000);
  expect(calls.filter(r => r.body?.action === 'finish').map(r => r.body)).toEqual([
    { action: 'finish', run_uuid: run.uuid, status: 'cancelled', error: 'Отмена' },
  ]);
  expect(actions().sort()).toEqual(['claim', 'run_exec', 'run_exec_renew', 'run_exec_renew', 'progress',
    'finish', 'consume_control', 'run_exec_release'].sort());
  stop();
});

it('aborts the in-flight child, cancels just that job and forgets the grant on parent cancellation', async () => {
  const gate = pauseChild();
  const { calls, actions, poll, controller, stop } = await setup(gate.intercept);
  await poll([run]);
  controller.cancelGeneration();
  expect(gate.signal().aborted).toBe(true);
  await poll([run, wake]);
  await tick(60000);
  expect(actions()).toEqual(['claim', 'run_exec', 'hard_stop']);
  expect(calls.at(-1)?.body).toEqual({ action: 'hard_stop', run_uuid: run.uuid, reason: 'Stopped by user' });
  stop();
});

it('stops promptly and leaves no active renewal timer after the view closes', async () => {
  const gate = pauseChild();
  const { calls, poll, stop } = await setup(gate.intercept);
  await poll([run]);
  stop();
  const count = calls.length;
  await tick(90000);
  expect(gate.signal().aborted).toBe(true);
  expect(calls.length).toBe(count);
});

it('cannot execute a tool or return workspace data after the active project changed', async () => {
  const gate = pauseChild();
  const projects = vi.spyOn(workspace, 'describeProject');
  const { calls, poll, stop } = await setup(gate.intercept);
  await poll([run]);
  settings.root = 'C:/Other';
  gate.release(toolCall());
  await tick(60000);
  expect(projects).not.toHaveBeenCalled();
  expect(calls.some(r => r.body?.role === 'tool')).toBe(false);
  await poll([wake]);
  expect(calls.some(r => r.url.endsWith('/chat/messages'))).toBe(false);
  stop();
});

const toolCall = (extra = true) => stream([
  { role: 'user', uuid: 'u', parent_uuid: null },
  { role: 'assistant', uuid: 'a', parent_uuid: 'u', content: { tool_calls: [
    { id: 'projects', function: { name: 'GetProjects', arguments: '{}' } },
    ...extra ? [
      { id: 'denied', function: { name: 'Read', arguments: '{}' } },
      { id: 'forbidden', function: { name: 'StartSubagent', arguments: '{}' } },
      { id: 'edit', function: { name: 'Write', arguments: '{"path":"a.bsl","content":"x"}' } },
    ] : [],
  ] } },
]);

it('matches the original two steer phases, release order and tool receipt on the wire', async () => {
  let resolve!: (list: []) => void;
  const pending = new Promise<[]>(done => { resolve = done; });
  const projects = vi.spyOn(workspace, 'describeProject').mockImplementationOnce(() => pending);
  const gate = pauseChild();
  const { calls, poll, stop } = await setup(gate.intercept);
  await poll([run]);
  await poll([], [{ ...original.steer, control_payload: { prompt: 'Раннее указание.' } }]);
  gate.release(toolCall(false));
  await tick();
  expect(projects).toHaveBeenCalledTimes(1);
  await poll([], [original.steer]);
  resolve([]);
  await tick();
  const wires = calls.filter(r => ['consume_control', 'run_exec_release'].includes(r.body?.action) || r.body?.role === 'tool');
  for (const r of wires) if (r.body?.lease_token) r.body.lease_token = '<lease>';
  const result = wires.at(-1)!.body!.content[0];
  expect(result.durationMs).toBeGreaterThanOrEqual(0);
  expect(result.details.duration_ms).toBe(result.durationMs);
  result.durationMs = result.details.duration_ms = 3;
  await compareRun('controls', wires);
  stop();
});

it('executes the authorized tool, rejects profile denials, nested starts and writes even in Auto', async () => {
  const gate = pauseChild();
  let attempts = 0;
  const { calls, poll, stop, write } = await setup((path, body, signal) => {
    if (body.action === 'consume_control' && ++attempts === 1) return Response.json({ ok: false });
    return gate.intercept(path, body, signal);
  }, true, true);
  const control = original.steer;
  await poll([run]);
  await poll([], [control, control]);
  await poll([], [control]);
  gate.release(toolCall());
  await vi.waitFor(() => expect(calls.some(r => r.body?.role === 'tool')).toBe(true));
  expect(attempts).toBe(2);
  const tool = calls.find(r => r.body?.role === 'tool')?.body;
  expect(tool).toMatchObject({
    parent_uuid: 'a', role: 'tool', content: [
      { status: 'ok', tool_call_id: 'projects' },
      { name: 'Read', status: 'rejected', tool_call_id: 'denied' },
      { name: 'StartSubagent', status: 'rejected', tool_call_id: 'forbidden' },
      { name: 'Write', status: 'rejected', tool_call_id: 'edit', content: expect.stringContaining('операции чтения') },
    ],
  });
  expect(JSON.parse(tool!.content[0].content)).toMatchObject([{ path: settings.root, session_id: 'S:test' }]);
  expect(write).not.toHaveBeenCalled();
  expect(tool?.user_content).toBeUndefined();
  stop();
});

it('reports stalled tool delivery without exposing a local error or retrying the operation', async () => {
  const { calls, poll, stop } = await setup((path, body) => {
    if (path.endsWith('/child/messages')) return body.role === 'user' ? toolCall() :
      Response.json({ error: 'SECRET' }, { status: 400 });
  });
  await poll([run]);
  await vi.waitFor(() => expect(calls.some(r => r.body?.action === 'finish')).toBe(true));
  expect(calls.filter(r => r.body?.role === 'tool')).toHaveLength(1);
  const finish = calls.find(r => r.body?.action === 'finish')?.body;
  expect(finish).toMatchObject({ run_uuid: run.uuid, status: 'stalled' });
  expect(finish?.error).toContain('Результаты инструментов сабагента не доставлены (HTTP 400)');
  expect(finish?.error).not.toContain('SECRET');
  stop();
});

it('resends just the acknowledgement when a finish fails', async () => {
  let attempts = 0;
  const { calls, poll, stop } = await setup((_, body) => {
    if (body.action === 'finish' && ++attempts === 1) return Response.json({ ok: false }, { status: 503 });
  });
  await poll([run]);
  await poll([wake]);
  await poll([wake]);
  await poll([wake]);
  expect(attempts).toBe(2);
  expect(calls.filter(r => r.url.endsWith('/chat/messages'))).toHaveLength(1);
  stop();
});

it('replays the original 400, transient finish failure and repeated stalled wake without redundant GETs', async () => {
  let finishes = 0, deliveries = 0;
  const { calls, poll, stop } = await setup((path, body) => {
    if (body.action === 'finish' && ++finishes === 1) return Response.json({}, { status: 503 });
    if (path.endsWith('/child/messages')) return Response.json({ error_type: 'validation' }, { status: 400 });
    if (path.endsWith('/chat/messages') && ++deliveries < 3) return Response.json({}, { status: 400 });
  });
  await poll([run]);
  await tick(5000);
  await poll([original.stalledWake]);
  await tick(12000);
  expect(delays).toEqual(original.waits);
  for (const r of calls) if (r.body?.lease_token) r.body.lease_token = '<lease>';
  await compareRun('lifecycle', calls);
  stop();
});

it('does not echo arbitrary server error text or error codes into the run status', async () => {
  const { calls, poll, stop } = await setup(path => path.endsWith('/child/messages') ?
    Response.json({ error_type: 'SECRET', error: 'C:/secret.txt' }, { status: 400 }) : undefined);
  await poll([run]);
  const finish = calls.find(r => r.body?.action === 'finish')?.body;
  expect(finish?.error).toBe('задание сабагенту не отправлено: HTTP 400: Failed to send message [api_error]');
  stop();
});

it('detects a successful delivery after an ambiguous timeout instead of sending a second wake', async () => {
  let attempts = 0;
  const { calls, poll, stop } = await setup(path => {
    if (path.endsWith('/chat/messages')) { attempts++; throw Error('timeout'); }
    if (attempts && path.endsWith('/chat')) return Response.json({ ...history, messages:
      history.messages.map(m => m.role === 'user' ? { ...m, details: { source_run_uuid: wake.uuid } } : m) });
  });
  await poll([run]);
  await poll([wake]);
  await tick(6000);
  expect(attempts).toBe(1);
  expect(calls.at(-1)?.body).toEqual({ action: 'finish', run_uuid: wake.uuid, status: 'done' });
  stop();
});

it('checks for a previous delivery before continuing the parent', async () => {
  const { calls, poll, stop } = await setup(path => {
    if (path.endsWith('/chat')) return Response.json({ ...history, messages:
      history.messages.map(m => m.role === 'user' ? { ...m, details: { source_run_uuid: wake.uuid } } : m) });
  });
  await poll([run]);
  await poll([wake]);
  expect(calls.some(r => r.url.endsWith('/chat/messages'))).toBe(false);
  expect(calls.at(-1)?.body).toEqual({ action: 'finish', run_uuid: wake.uuid, status: 'done' });
  stop();
});

it('waits six seconds between deliveries, verifies the branch and removes failed local attempts', async () => {
  let attempts = 0;
  const { calls, poll, stop, state } = await setup(path => {
    if (path.endsWith('/chat/messages') && ++attempts < 3) return Response.json({}, { status: 404 });
  });
  await poll([run]);
  await poll([wake]);
  expect(attempts).toBe(1);
  expect(state().messages.map(m => m.id)).toEqual(['user1', 'a1', 'a2']);
  await tick(12000);
  expect(attempts).toBe(3);
  expect(delays).toEqual([6000, 6000]);
  const posts = calls.filter(r => r.url.endsWith('/chat/messages'));
  expect(posts).toEqual([posts[0], posts[0], posts[0]]);
  expect(calls.at(-1)?.body).toEqual({ action: 'finish', run_uuid: wake.uuid, status: 'done' });
  expect(state().messages.map(m => m.id)).toEqual(['user1', 'a1', 'a2', 'parent-reply-user', 'parent-reply']);
  stop();
});

it('drops a wake for a different branch or a mixture of owned and foreign runs', async () => {
  const { calls, poll, stop } = await setup(path => {
    if (path.endsWith('/chat')) return Response.json({ ...history, messages: [], current_branch_uuid: null });
  });
  await poll([run]);
  const count = calls.length;
  await poll([{ ...wake, payload: { runs: [...wake.payload.runs, { uuid: 'foreign' }] } }]);
  expect(calls.length).toBe(count);
  await poll([wake]);
  expect(calls.length).toBeGreaterThan(count);
  expect(calls.some(r => r.url.endsWith('/chat/messages') || r.body?.action === 'finish')).toBe(false);
  stop();
});
