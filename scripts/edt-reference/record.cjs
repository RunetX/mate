// Run with node --experimental-vm-modules. Load only the two reviewed, unmodified Parcel bundles.
// This is an offline integration test, not a browser for arbitrary pages.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const work = path.resolve('builds/edt111/harness');
const { JSDOM, VirtualConsole } = require(require.resolve('jsdom', { paths: [work] }));
const fixtures = path.resolve('test/fixtures/edt-chat');
const bridge = JSON.parse(fs.readFileSync(path.join(work, 'bridge.json'), 'utf8'));
const names = require('../../test/fixtures/edt-chat/original-names.json');
const sources = new Map();
for (const [file, sha] of Object.entries({
  'index.43aaebaf.js': 'c35675a17da01984f082a29aa2ac645d828b85eb2c5bf524d07c30a759bd19c0',
  'chat-page.b85296a9.js': '7c5bfc4d8b5db6036ce88efc2b48f7ad5123fef10512891e2284426ff30ae229',
})) {
  const bytes = fs.readFileSync(path.join(process.argv[2] || 'builds/edt111/scripts', file));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha, file);
  sources.set(file, bytes.toString());
}
const questions = ['Что было сделано в рамках задачи NPL-754?',
  'Мне нужна информация на основе исходников конфигурации в данном каталоге', 'А сейчас?'];
const review = '---\nname: BSL Review\ndescription: Review BSL code\n---\nRead the file.';
const session = { ...bridge.session, body: JSON.parse(bridge.session.body) };
const origin = 'https://code.1c.ai';
const replyText = ['Поиск завершён.', 'Проверил.', 'Готово.'];
const pairs = [['GetProjects', 'SearchText'], ['GetVisualContext', 'NavigationHistory'], ['GetProjects', 'GetVisualContext']];

function packets(turn, replies) {
  const parent = turn ? 'a' + (2 * turn) : null;
  const anchor = 'a' + (2 * turn + 1);
  const user = 'user' + (turn + 1);
  if (replies) {
    const [first, last] = [2 * turn + 1, 2 * turn + 2].map(n => 'result' + n);
    return [
      { role: 'tool', uuid: first, parent_uuid: anchor, finished: true, content: replies[0] },
      { role: 'tool', uuid: last, parent_uuid: first, finished: true, content: replies[1] },
      { role: 'assistant', uuid: 'a' + (2 * turn + 2), parent_uuid: last, finished: true,
        content: { content: replyText[turn], ...(turn < 2 && { tool_calls: turn ? [] : null }) } },
    ];
  }
  const calls = pairs[turn].map((name, index) => ({
    id: 'call' + (2 * turn + index + 1), function: { name, arguments: name === 'SearchText' ? '{"search_' : '{}' },
  }));
  const assistant = { uuid: anchor, parent_uuid: user, role: 'assistant', finished: false };
  return [
    { role: 'user', uuid: user, parent_uuid: parent, finished: true },
    ...turn ? [] : [
      { ...assistant, content_delta: { content: null } },
      { ...assistant, content_delta: { tool_calls: calls.map((c, index) => ({ ...c, index })) } },
      { ...assistant, content_delta: { tool_calls: [{ index: 1, function: { arguments: 'query":"NPL-754"}' } }] } },
    ],
    { ...assistant, finished: true, content: { content: null, ...turn && { tool_calls: calls } } },
  ];
}

// The first version of the transport test started with tool_calls, then sent an
// unindexed fragment. The full client issues a recovery GET and retries this input.
function incomplete() {
  const [echo, , first, second, final] = packets(0);
  const delta = second.content_delta.tool_calls[0];
  delete delta.index;
  Object.assign(delta, { id: 'call2', function: { ...delta.function, name: 'SearchText' } });
  return [echo, first, second, final];
}

const history = {
  uuid: 'chat', title: 'Тестовая ветка', skill_name: 'custom', current_branch_uuid: 'chosen',
  create_time: '2026-01-01T00:00:00Z', details: { ui_language: 'russian', title_mode: 'smart' },
  messages: [
    { role: 'user', uuid: 'first', parent_uuid: null, create_time: '2026-01-01T00:00:00Z',
      content: { content: { instruction: 'Первое сообщение' } } },
    { role: 'assistant', uuid: 'chosen', parent_uuid: 'first', create_time: '2026-01-01T00:01:00Z',
      content: { content: 'Выбранная ветка' } },
    { role: 'assistant', uuid: 'other', parent_uuid: 'first', create_time: '2026-01-01T00:02:00Z',
      content: { content: 'Соседняя ветка' } },
  ],
};

async function capture(project, { defaults = false, retry = false, reopen = false, earlyList = false, warmup = false, switchSessions = false, probe = false, replay, historyProbe } = {}) {
  const console = new VirtualConsole();
  const errors = [];
  for (const event of ['error', 'jsdomError']) console.on(event, e => errors.push(String(e)));
  const dom = new JSDOM('<!doctype html><head><base href="/chat/"></head><body><my-app></my-app></body>',
    { url: origin + '/chat/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: console });
  const window = dom.window;
  const files = new Map(defaults ? [] : [['C:/Home/.workmate/skills/review/SKILL.md', review]]);
  const projects = project ? [{ name: 'Demo', path: 'C:/Demo/Demo', is_current: true, session_id: 'S:test' }] : [];
  const outcomes = [], confirmations = [];
  let titleAttempts = 0;
  const boot = [], startup = [], requests = [], sse = [], calls = [], results = [];
  let phase = boot, winked = false, tools, step = 0;
  // In-memory files for the web client's own silent discovery. No access to the host FS or shell.
  function silent(name, args) {
    const file = args.path?.replaceAll('\\', '/');
    // Captured stdout of the unmodified validate-query recipes executed against
    // Demo using the installed EDT QlDcsResource and Xtext IResourceValidator.
    // Replay only an exact snippet. JShellBridge still parses and posts the result.
    if (replay?.queries && name === 'JShellSession') return { repl_session_id: 'probe-query' };
    if (replay?.queries && name === 'JShell') {
      assert.equal(args.repl_session_id, 'probe-query');
      const digest = createHash('sha256').update(args.code).digest('hex');
      const receipt = replay.queries.find(q => q.sha256 === digest);
      assert.ok(receipt, 'Unrecorded query recipe');
      return { std_out: receipt.std_out };
    }
    if (name === 'GetProjects') return projects;
    if (name === 'Glob') {
      const paths = [...files.keys()].filter(p => p.startsWith(file + '/') &&
        (args.pattern === '*/SKILL.md' ? p.endsWith('/SKILL.md') : args.pattern === '*.md' && path.posix.dirname(p) === file));
      // This map records the insertion order of the built-in skills. EDT Glob
      // enumerates the last written SKILL.md first on the initial scan.
      if (defaults && args.pattern === '*/SKILL.md') paths.reverse();
      return { items: paths.map(path => ({ path })) };
    }
    if (name === 'Read' && files.has(file)) return { content: files.get(file) };
    if (name === 'Write' && defaults && file.startsWith('C:/Home/.workmate/')) {
      files.set(file, args.content);
      return {};
    }
    return null;
  }
  const answers = {
    GetProjects: projects,
    SearchText: { total_results: Number(project),
      results: project ? [{ line_content: '// NPL-754 TRACE_BSL_2f19', line_number: 2 }] : [] },
    GetVisualContext: { windows: [] }, NavigationHistory: { entries: [], has_more: false },
  };
  function callTools(chatId, messageId, serialized) {
    const input = JSON.parse(serialized);
    if (replay) for (const call of input) {
      if (!call.id.startsWith('_silent_')) calls.push({ messageId, ...call });
    }
    // McpTools.callTools routes unknown names back in its fourth argument.
    const unknown = input.filter(c => ['NoCall', 'GrepResources', 'ReadResource', 'mcp__knowledge-hub__Search_ITS'].includes(c.function.name));
    const output = input.filter(c => !unknown.includes(c)).map(call => {
      const { name, arguments: raw } = call.function;
      const background = call.id.startsWith('_silent_');
      if (background && replay?.nestedRead && name === 'Read' && JSON.parse(raw).path === 'src/CommonModules/Trace/Module.bsl') {
        const sample = replay.nestedRead;
        const relative = sample.args.path.replaceAll('\\', '/').replace(/^C:\/Demo\//, '');
        assert.deepEqual(JSON.parse(raw), { path: relative });
        calls.push({ function: call.function });
        return { ...sample.result, tool_call_id: call.id, name };
      }
      if (!background && replay) {
        const result = replay.results.find(r => r.tool_call_id === call.id);
        assert.ok(result, 'Unexpected call ' + call.id);
        results.push(result);
        return result;
      }
      const value = background ? silent(name, JSON.parse(raw)) : answers[name];
      const result = { role: 'tool', name, tool_call_id: call.id, status: value == null ? 'error' : 'ok',
        content: value == null ? 'Unavailable in test IDE' : JSON.stringify(value) };
      if (!background) {
        calls.push({ messageId, ...call });
        results.push(result);
      }
      return result;
    });
    window.setTimeout(() => window.chatApi.add_tool_calls_result(chatId, messageId, JSON.stringify(output), JSON.stringify(unknown)), 0);
  }
  async function fetch(url, init = {}) {
    assert.equal(new URL(url).origin, origin);
    const headers = Object.fromEntries(new Headers(init.headers));
    assert.ok([undefined, 'undefined', 'TEST-ONLY'].includes(headers.authorization));
    assert.ok(init.body === undefined || typeof init.body === 'string');
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    if (body?.content?.tools) {
      tools ??= body.content.tools;
      assert.deepEqual(body.content.tools, tools);
      body.content.tools = '<catalog>';
    }
    phase.push({ method: init.method ?? 'GET', url: url.replace(origin, 'https://example.test'), headers,
      ...body !== undefined && { body } });
    if (warmup && headers.authorization === 'undefined') return Response.json({}, { status: 401 });
    if (historyProbe) {
      const reply = historyProbe.reply(new URL(url), headers);
      if (reply) return reply;
    }
    if (url.endsWith('/subagents')) {
      if (body.action === 'list_children') return Response.json({ ok: true, data: { children: [] } });
      return new Promise(() => {}); // first long poll remains pending
    }
    if (reopen && url.endsWith('/conversations/chat')) return Response.json(history);
    if (url.endsWith('/title') && titleAttempts++ < (replay?.titleFailures ?? 0)) {
      return Response.json({ error: 'Not enough context', error_type: 'insufficient_context' }, { status: 424 });
    }
    if (url.endsWith('/messages')) {
      const retryResponse = replay?.transport?.retry(body);
      if (retryResponse) return retryResponse;
      const events = replay ? replay.sse[step] : retry
        ? (step ? [{ role: 'user', uuid: 'user1', parent_uuid: null, finished: true },
          { role: 'assistant', uuid: 'a2', parent_uuid: 'user1', finished: true, content: { content: 'Готово.' } }]
          : incomplete())
        : packets(Math.floor(step / 2), step % 2 ? results.slice(-2) : null);
      if (!events) throw Error('Unexpected POST #' + (step + 1));
      if (probe && step === 0) events.splice(1, events.length - 1, {
        role: 'assistant', uuid: 'a1', parent_uuid: 'user1', finished: true,
        content: { content: null, tool_calls: probe === 'server' ? [
          { id: 'call3', function: { name: 'GrepResources', arguments: '{"pattern":"NPL-754"}' } },
          { id: 'call4', function: { name: 'mcp__knowledge-hub__Search_ITS', arguments: '{"query":"NPL-754"}' } },
        ] : [
          { id: 'call1', function: { name: 'Skill', arguments: '{"name":"review"}' } },
          { id: 'call2', function: { name: 'NoCall', arguments: '{}' } },
        ] },
      });
      if (probe && step === 1) events.splice(0, events.length, ...packets(0, body.content));
      if (reopen && step === 0) events[0].parent_uuid = body.parent_uuid;
      step++;
      sse.push(events);
      const prefix = replay?.transport?.prefix(body) ?? '';
      return new Response(prefix + events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
        { headers: { 'Content-Type': 'text/event-stream' } });
    }
    return Response.json({ uuid: 'chat', title: 'NPL', params: { plugin_version: session.headers.plugin_version },
      create_time: '2026-01-01T00:00:00Z', conversations: [], workspaces: [], folders: [], messages: [] });
  }
  class Observer { observe() {} disconnect() {} unobserve() {} }
  Object.assign(window, {
    TextEncoder, TextDecoder, Response, Headers, Request, ReadableStream, structuredClone, fetch,
    XMLHttpRequest: undefined, WebSocket: undefined,
    ResizeObserver: Observer, IntersectionObserver: Observer,
    matchMedia: () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }),
    Worker: replay?.codeWorker ? require('./code-worker.cjs').codeWorker(process.argv[2] || 'builds/edt111/scripts')
      : class { constructor() { throw Error('Workers disabled'); } },
    ideApi: {
      wink() { winked = true; }, readSetting: () => null, writeSetting() {}, paste_code() {}, callTools,
      renderTools: () => '[]', getCommonRules: () => null, getProjectsRules: () => null, getWorkspaceRules: () => null,
      getCommonRulesPath: () => 'C:/Home/.workmate/WORKMATE.md', getWorkspaceRulesPath: () => 'C:/Demo/.workmate/WORKMATE.md',
    },
  });
  window.HTMLElement.prototype.scrollIntoView = window.HTMLElement.prototype.scrollTo = () => {};
  new window.MutationObserver(records => {
    for (const { addedNodes } of records) for (const el of addedNodes) {
      if (el.tagName === 'LINK' && el.href.endsWith('chat-page.89f71b76.css')) el.dispatchEvent(new window.Event('load'));
    }
  }).observe(window.document.head, { childList: true });

  const modules = new Map();
  async function load(file) {
    if (modules.has(file)) return modules.get(file);
    assert.ok(sources.has(file), file);
    const module = new vm.SourceTextModule(sources.get(file), {
      identifier: file, context: dom.getInternalVMContext(),
      initializeImportMeta(meta) { meta.url = origin + '/chat/' + file; },
      importModuleDynamically: url => load(new URL(url).pathname.split('/').pop()),
    });
    modules.set(file, module);
    await module.link(() => { throw Error('Unexpected import'); });
    await module.evaluate();
    return module;
  }
  async function until(condition, label) {
    const timeout = Date.now() + 8000;
    while (!condition()) {
      if (Date.now() > timeout) throw Error(label + ': ' + JSON.stringify({ errors, step, calls, requests, startup, boot }));
      await delay(10);
    }
  }
  try {
    historyProbe?.prepare(window);
    replay?.transport?.prepare(window);
    if (replay?.debugAccess) window.localStorage.setItem('cgw-debug-access', '1');
    await load('index.43aaebaf.js');
    const api = window.chatApi;
    // Let the first unauthenticated list finish before the IDE supplies credentials.
    if (earlyList) await until(() => boot.some(r => r.url.includes('/conversations/?')) &&
      !api.chatClient._loadChatsInFlight, 'initial chat list');
    phase = startup;
    const wink = () => api.wink({ client_id: 'TEST-ONLY', client_uid: 'client', session_id: project ? 'S:test' : null,
      plugin_version: session.headers.plugin_version }, 'Russian', 'light');
    // Chromium initiators on cold workspace startup: a second setToken
    // arrives before the authenticated list finishes. The id is unchanged.
    if (warmup) {
      await Promise.all([wink(), wink()]);
      await until(() => !api.chatClient._loadChatsInFlight, 'warmup');
      return [...boot, ...startup].filter(r => !r.url.endsWith('/subagents'));
    }
    await wink();
    await api.set_tools(JSON.stringify(bridge.tools));
    assert.ok(winked);
    await until(() => window.document.querySelector('.new-chat-btn') && !api.chatClient._loadChatsInFlight, 'chat list');
    // With an already loaded list the first pending poll starts during the first turn.
    if (project && !earlyList) await until(() => startup.some(r => r.url.endsWith('/subagents')), 'session');
    if (historyProbe) {
      phase = requests;
      return await historyProbe.run({ window, api, until, requests, boot, startup });
    }
    if (switchSessions) {
      // Chat.wink returns early when the IDE handler is already ready.
      // Record just the client-side effects of changing the supplied id.
      const steps = [];
      for (const id of ['S:next', null, 'S:last', 'S:last']) {
        phase = [];
        api.chatClient.setSessionId(id);
        await until(() => !api.chatClient._loadChatsInFlight, 'project change');
        await delay(10);
        assert.equal(api.chatClient.getSessionId(), id);
        steps.push({ id, requests: phase });
      }
      assert.deepEqual(errors, []);
      return steps;
    }
    phase = requests;
    if (reopen) await api.router.load('/chat-page/chat');
    else window.document.querySelector('.new-chat-btn').click();
    const page = () => api.componentRegistry.getActiveComponent();
    await until(() => page()?.doSend && api.chatClient._skillsCatalogLoaded, 'skill discovery');
    page().setToolMode('auto');
    assert.equal(page().toolMode, 'auto');
    for (const [index, text] of questions.entries()) {
      page().instruction = text;
      await page().doSend();
      const end = replay?.turns[index] ?? (index + 1) * 2;
      if (replay?.drive) await replay.drive(page(), until, () => step, confirmations);
      // Only acknowledge the synthetic calls in this isolated replay.
      // The bridge returns precomputed receipts, without executing commands.
      if (replay?.confirm) {
        const pending = new Set(replay.confirm);
        while (pending.size && step < end) {
          await until(() => page().tc?.currentPendingEval || step >= end, 'confirmation');
          const tc = page().tc;
          if (!tc?.currentPendingEval) break;
          const id = tc.currentPendingEval.toolCallId;
          assert.ok(pending.delete(id), 'Unexpected confirmation ' + id);
          assert.equal(tc.currentConfirmOptions[0].kind, 'allow-this');
          confirmations.push(id);
          await tc.selectOptionByIndex(0);
        }
      }
      await until(() => step >= end && page().sm.state === 'idle', 'completion');
      if (replay) {
        const last = api.chatClient.getChat('chat').messages.filter(m => m.role === 'assistant').at(-1);
        outcomes.push({ step, uuid: last?.uuid, text: last?.content?.content ?? '', state: page().sm.state });
        if (index + 1 === replay.turns.length) break;
      }
      if (retry || probe) break;
    }
    if (replay?.titleFailures) {
      assert.equal(errors.length, 2 * replay.titleFailures);
      assert.ok(errors.every(e => e.startsWith('generateTitle ')), JSON.stringify(errors));
    } else assert.deepEqual(errors, replay?.transport ? replay.transport.errors : []);
    assert.equal(modules.size, 2);
    assert.equal(step, replay?.sse.length ?? (retry || probe ? 2 : 6));
    if (!replay) assert.equal(calls.length, retry || probe ? 0 : 6);
    assert.deepEqual(tools.map(t => t.name), names);
    if (defaults && project) {
      const builtins = Object.fromEntries([...files]
        .filter(([key]) => key.endsWith('/SKILL.md')).map(([key, text]) => [key.split('/').at(-2), text]));
      assert.deepEqual(Object.keys(builtins), ['docstring', 'review', 'explain', 'element']);
      for (const [slug, text] of Object.entries(builtins)) {
        const file = path.resolve('media/edt/skills', slug, 'SKILL.md');
        if (process.argv.includes('--write-skills')) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, text);
        } else assert.equal(fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n'), text, slug);
      }
    }
    return { tools, trace: { ...(replay && { outcomes, confirmations }), boot, ...project && { session }, startup, ...reopen && { history }, requests, sse, calls, results } };
  } finally {
    window.close();
  }
}

function checkCatalog(current, saved) {
  // ZipCreate concatenates a Set.of(...) into its description. The JVM permutes
  // that one list at process startup. Keep the recorded bytes for the Kent tests.
  const canonical = tools => tools.map(t => t.name !== 'ZipCreate' ? t : { ...t,
    description: t.description.replace(/(version-control and build directories \()([^)]+)\)/,
      (_, prefix, list) => prefix + list.split(', ').sort().join(', ') + ')'),
  });
  assert.deepEqual(canonical(current), canonical(saved));
  const zip = tools => tools.find(t => t.name === 'ZipCreate').description;
  if (zip(current) !== zip(saved)) console.warn('ZipCreate.description: same exclusions, different JVM iteration order');
}

async function main() {
  const empty = await capture(false);
  const project = await capture(true);
  const retry = await capture(false, { retry: true });
  const defaults = await capture(true, { defaults: true });
  const emptyDefaults = await capture(false, { defaults: true });
  const branch = await capture(true, { reopen: true });
  const emptyBranch = await capture(false, { reopen: true });
  const earlyList = await capture(true, { earlyList: true });
  assert.deepEqual(branch.tools, project.tools);
  assert.deepEqual(emptyBranch.tools, empty.tools);
  assert.deepEqual(earlyList.tools, project.tools);
  assert.deepEqual(defaults.trace, project.trace);
  assert.deepEqual(emptyDefaults.trace, empty.trace);
  assert.deepEqual(emptyDefaults.tools, defaults.tools);
  assert.deepEqual(project.tools, empty.tools);
  assert.deepEqual(retry.tools, empty.tools);
  const other = defaults.tools.filter(t => t.name !== 'Skill');
  assert.deepEqual(other, project.tools.filter(t => t.name !== 'Skill'));
  const probe = await capture(true, { probe: true });
  const server = await capture(false, { probe: 'server' });
  const probeResults = [probe, server].flatMap(data => data.trace.requests.find(r => r.body?.role === 'tool').body.content);
  assert.equal(probeResults.length, 4);
  if (process.argv.includes('--write-skills')) {
    fs.writeFileSync(path.join(fixtures, 'reference', 'web-results.json'), JSON.stringify(probeResults, null, 2) + '\n');
  } else assert.deepEqual(probeResults, require('../../test/fixtures/edt-chat/reference/web-results.json'));
  const data = {
    catalog: project.tools, 'default-skill': defaults.tools.find(t => t.name === 'Skill'),
    empty: empty.trace, project: project.trace, retry: retry.trace, branch: branch.trace, 'branch-empty': emptyBranch.trace,
    'early-list': earlyList.trace,
    'workspace-start': { empty: await capture(false, { earlyList: true, warmup: true }),
      project: await capture(true, { earlyList: true, warmup: true }) },
    'session-change': await capture(true, { switchSessions: true }),
    'session-recovery': await require('./session.cjs').record(capture),
    'workspace-filter': await require('./history.cjs').record(capture),
    'attachments': await require('./attachments.cjs').record(capture),
    'polling': await require('./polling.cjs').record(capture),
    'transport-retry': await require('./transport.cjs').record(capture),
  };
  const dir = path.join(fixtures, 'reference');
  fs.mkdirSync(dir, { recursive: true });
  for (const [key, value] of Object.entries(data)) {
    const file = path.join(dir, key + '.json');
    const text = JSON.stringify(value, null, 2) + '\n';
    assert.doesNotMatch(text, /[a-z]:\\\\Users\\\\|AppData/i);
    if (process.argv.includes('--write')) fs.writeFileSync(file, text);
    else {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (key === 'catalog') checkCatalog(value, saved);
      else assert.deepEqual(value, saved, file);
    }
    console.log(key, key === 'workspace-start' ? [value.empty.length, value.project.length]
      : value.requests?.length ?? value.steps?.length ?? value.length ?? value.name);
  }
}
module.exports = { capture, checkCatalog };
if (require.main === module) main().catch(error => { console.error(String(error.stack || error).slice(0, 2600)); process.exitCode = 1; });
