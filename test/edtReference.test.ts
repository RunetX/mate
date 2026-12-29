import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AiMarkersManager } from '../src/analysis/aiMarkersManager';
import { TalksView, type TalksResume } from '../src/api/talksView';
import { historyAttachments } from '../src/api/talksAttachments';
import { ThreadStore } from '../src/api/history';
import { ModelRouter } from '../src/api/modelRouter';
import { NaparnikProvider, naparnikConnection } from '../src/api/provider';
import type { ClientTool, ToolApprovalMode, ToolCall, ToolContent } from '../src/api/types';
import type { TokenManager } from '../src/auth/tokenManager';
import { ChatController } from '../src/chat/chatController';
import type { ChatStateSnapshot } from '../src/chat/protocol';
import type { DiffPreviewManager } from '../src/editor/diffPreview';
import * as enterprise from '../src/project/enterprise';
import * as projectInfobases from '../src/project/infobases';
import type { Binding } from '../src/project/model';
import type { ProjectStateService } from '../src/project/service';
import * as updates from '../src/project/updateInfobase';
import { SkillRegistry } from '../src/skills/skillRegistry';
import { createEditTools } from '../src/tools/editTools';
import { EditRollbackStack, ReadOnlyPathGuard, FileModificationTracker } from '../src/tools/fileTracker';
import { createGitTools } from '../src/tools/gitTools';
import { createIdeTools, NavigationHistoryTracker } from '../src/tools/ideTools';
import { createLocalHistoryTools, LocalHistoryStore } from '../src/tools/localHistoryTools';
import { createMetadataEditTools } from '../src/tools/metadataEditTools';
import { createOneCTools } from '../src/tools/oneCTools';
import { ToolRegistry } from '../src/tools/registry';
import { createWorkspaceTools } from '../src/tools/workspaceTools';
import { canonical, compareBatch, fixture, localCall, moduleFile, moduleText, type Batch } from './support/edtHandlers';
import * as edt from '../src/tools/edtTools';
import { edtRegistry, edtResult } from '../src/tools/edtTools';
import { Ids, compareValues, differences, serialized, type Wire } from './support/edtWire';
import catalog from './fixtures/edt-chat/reference/catalog.json';
import sessionChanges from './fixtures/edt-chat/reference/session-change.json';
import emptyWorkspace from './fixtures/edt-chat/reference/empty-workspace.json';
import workspaceStart from './fixtures/edt-chat/reference/workspace-start.json';
import historyProbe from './fixtures/edt-chat/reference/workspace-filter.json';
import attachmentProbe from './fixtures/edt-chat/reference/attachments.json';
import polling from './fixtures/edt-chat/reference/polling.json';
import transportRetry from './fixtures/edt-chat/reference/transport-retry.json';
import titleRetry from './fixtures/edt-chat/reference/decisions-title-retry.json';
import compact from './fixtures/edt-chat/reference/compact.json';
import defaultSkill from './fixtures/edt-chat/reference/default-skill.json';
import empty from './fixtures/edt-chat/reference/empty.json';
import project from './fixtures/edt-chat/reference/project.json';
import retry from './fixtures/edt-chat/reference/retry.json';
import branch from './fixtures/edt-chat/reference/branch.json';
import branchEmpty from './fixtures/edt-chat/reference/branch-empty.json';
import earlyList from './fixtures/edt-chat/reference/early-list.json';
import webTools from './fixtures/edt-chat/reference/web-tools.json';
import webResults from './fixtures/edt-chat/reference/web-results.json';
import handlers from './fixtures/edt-chat/reference/handlers.json';
import sseMixed from './fixtures/edt-chat/reference/sse-mixed.json';
import decisionsIntegrated from './fixtures/edt-chat/reference/decisions-integrated.json';
import decisionsMixed from './fixtures/edt-chat/reference/decisions-mixed.json';
import sseEmpty from './fixtures/edt-chat/reference/sse-empty.json';
import sseProject from './fixtures/edt-chat/reference/sse-project.json';
import installedEmpty from './fixtures/edt-chat/reference/sse-installed-empty.json';
import installedProject from './fixtures/edt-chat/reference/sse-installed-project.json';
import decisionsInstalledEmpty from './fixtures/edt-chat/reference/decisions-installed-empty.json';
import decisionsInstalledProject from './fixtures/edt-chat/reference/decisions-installed-project.json';
import decisionsEmpty from './fixtures/edt-chat/reference/decisions-empty.json';
import decisionsProject from './fixtures/edt-chat/reference/decisions-project.json';
import names from './fixtures/edt-chat/original-names.json';

const host = vi.hoisted(() => ({ root: '', home: '', bsl: true, windows: false, debugAccess: false, toolMode: undefined as ToolApprovalMode | undefined,
  external: false, focused: true, tabGroups: undefined as unknown, lookup: vi.fn(), get: vi.fn(), run: vi.fn(),
  approve: vi.fn(), pick: vi.fn(), custom: vi.fn(), manual: vi.fn(), editor: undefined as unknown }));
vi.mock('node:dns/promises', () => ({ lookup: host.lookup }));
vi.mock('node:https', async original => ({ ...await original<typeof import('node:https')>(), get: host.get }));
vi.mock('node:child_process', async original => {
  const proc = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const execute = promisify(proc.execFile);
  // Preserve the real Git fixture, but never start a process for ExternalProbe.
  const run = (...args: Parameters<typeof execute>) => host.external ? host.run(...args) : execute(...args);
  return { ...proc, execFile: Object.assign(vi.fn(), { [promisify.custom]: run }) };
});
vi.mock('node:os', async original => ({
  ...await original<typeof import('node:os')>(), homedir: () => host.home,
  cpus: () => Array(4).fill({ model: 'Test CPU' }), totalmem: () => 8589934592,
  EOL: '\r\n', arch: () => 'x64', version: () => host.windows ? 'Windows 11 Pro' : 'Test OS',
  release: () => host.windows ? '10.0.26300' : '10.0',
}));
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => {}) }));
vi.mock('vscode', () => ({
  env: { appName: 'Visual Studio Code' },
  debug: { breakpoints: [] },
  ViewColumn: { Beside: -2 },
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
  Diagnostic: class { constructor(public range: unknown, public message: string, public severity: number) {} },
  Range: class { constructor(..._args: unknown[]) {} },
  Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath }) },
  Position: class { constructor(public line: number, public character: number) {} },
  commands: { getCommands: async () => ['editor.action.formatDocument', 'editor.action.commentLine'], executeCommand: vi.fn() },
  extensions: { getExtension: () => undefined },
  languages: { getLanguages: async () => host.bsl ? ['bsl'] : [], createDiagnosticCollection: () => ({
    set: vi.fn(), delete: vi.fn(), clear: vi.fn(), dispose: vi.fn(),
  }) },
  workspace: {
    openTextDocument: vi.fn(),
    get workspaceFolders() { return host.root ? [{ name: 'Demo', uri: { scheme: 'file', fsPath: host.root } }] : []; },
    getConfiguration: () => ({ get: (key: string, fallback: unknown) =>
      key === 'toolApprovalMode' ? host.toolMode : key === 'debugAccess' ? host.debugAccess : fallback }),
    textDocuments: [], isTrusted: true, updateWorkspaceFolders: vi.fn(),
  },
  window: {
    get activeTextEditor() { return host.editor; },
    get state() { return { focused: host.focused }; },
    get tabGroups() { return host.tabGroups; },
    showTextDocument: vi.fn(), createWebviewPanel: vi.fn(() => ({ webview: { html: '' } })),
    showWarningMessage: host.approve, showQuickPick: host.pick, showInputBox: host.custom, showInformationMessage: host.manual,
    onDidChangeActiveTextEditor: vi.fn(), onDidChangeTextEditorSelection: vi.fn(),
  },
}));

let temp: string;
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'kent-reference-'));
  host.home = path.join(temp, 'Home');
  host.root = '';
  host.editor = undefined;
  host.focused = true;
  host.tabGroups = undefined;
  host.bsl = true;
  host.debugAccess = false;
  host.external = false;
  for (const mock of [host.lookup, host.get, host.run]) mock.mockReset();
  host.toolMode = undefined;
  for (const mock of [host.approve, host.pick, host.custom, host.manual]) mock.mockReset();
  vi.stubEnv('JAVA_HOME', undefined);
  vi.stubGlobal('fetch', () => { throw Error('Network disabled'); });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fs.rm(temp, { recursive: true, force: true });
});

const questions = ['Что было сделано в рамках задачи NPL-754?',
  'Мне нужна информация на основе исходников конфигурации в данном каталоге', 'А сейчас?'];
function registry(skillRegistry: SkillRegistry, history = new LocalHistoryStore()) {
  const base = new ToolRegistry(), navTracker = new NavigationHistoryTracker(), aiMarkers = new AiMarkersManager();
  const deps = { fileTracker: new FileModificationTracker(), diffPreview: {} as DiffPreviewManager,
    readOnlyGuard: new ReadOnlyPathGuard(() => []), rollbackStack: new EditRollbackStack() };
  for (const t of [
    ...createWorkspaceTools(deps.fileTracker), ...createOneCTools(), ...createIdeTools(navTracker), ...aiMarkers.createTools(),
    ...createGitTools(), ...createLocalHistoryTools(history), ...createEditTools(deps),
    ...createMetadataEditTools(deps),
  ]) base.register(t);
  return { base, extras: { ...deps, aiMarkers, navTracker, skillRegistry } };
}

type Trace = typeof empty | typeof project | typeof retry | typeof branch | typeof branchEmpty | typeof earlyList;
async function replay(trace: Trace, defaults: boolean) {
  const ids = new Ids();
  const withProject = 'session' in trace;
  if (withProject) {
    host.root = path.join(temp, 'Demo');
    const dir = path.join(host.root, 'src/CommonModules/Trace');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'Module.bsl'), 'Процедура Тест()\n// NPL-754 TRACE_BSL_2f19\nКонецПроцедуры\n');
  }
  const skills = defaults ? path.resolve('media/skills') : path.join(host.home, '.workmate/skills');
  if (!defaults) {
    await fs.mkdir(path.join(skills, 'review'), { recursive: true });
    await fs.writeFile(path.join(skills, 'review/SKILL.md'),
      '---\nname: BSL Review\ndescription: Review BSL code\n---\nRead the file.');
  }
  const { base, extras } = registry(new SkillRegistry(skills, defaults ? undefined : skills));
  const startup: Wire[] = [], requests: Wire[] = [];
  let output = startup, packet = 0;
  // Control only transport latency and timer ticks. In the default recording
  // the IDE bridge runs before the first list completes or the first poll fires.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let release!: () => void;
  const firstList = new Promise<void>(resolve => { release = resolve; });
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    getProject: () => withProject ? { name: 'Demo', root: host.root, workspace: { name: 'Demo', path: 'C:\\Demo' } } : undefined,
    fetchImpl: async (input, init) => {
      const r = serialized(input, init);
      output.push(r);
      if (r.url.includes('/conversations/?') && trace !== earlyList) {
        if (r.headers.authorization === 'undefined') await firstList;
        else release();
      }
      if (r.url.endsWith('/subagents')) {
        if ((r.body as { action: string }).action === 'pending') {
          return new Promise<Response>((_, reject) =>
            init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }));
        }
        return Response.json({ ok: true, data: { children: [] } });
      }
      if (r.url.endsWith('/create_session')) {
        if (trace === earlyList) await vi.advanceTimersByTimeAsync(0);
        return Response.json({ session_id: ids.issue('S:test') });
      }
      if ('history' in trace && r.url.endsWith('/' + ids.issue('chat'))) {
        return Response.json(ids.translate(trace.history, 'toClient'));
      }
      if (r.url.endsWith('/messages')) {
        const events = ids.translate(trace.sse[packet++], 'toClient');
        return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
          { headers: { 'Content-Type': 'text/event-stream' } });
      }
      return Response.json({ uuid: ids.issue('chat'), title: 'NPL', params: {}, conversations: [], folders: [] });
    },
  });
  const chat = new ChatController(new ModelRouter(provider, new ThreadStore()),
    { hasToken: async () => true, onDidChangeToken: vi.fn() } as unknown as TokenManager,
    base, extras.diffPreview, undefined, extras);
  let state!: ChatStateSnapshot;
  chat.attachWebview(msg => { if (msg.type === 'state') state = msg.state; });
  const seen: ToolCall[] = [];
  // Only execution is isolated. Definitions come from the real registry. Match calls by id,
  // then pass the synthetic IDE results into the same controller that submits live results.
  vi.spyOn(chat as unknown as { executeToolCalls(calls: ToolCall[]): Promise<ToolContent[]> }, 'executeToolCalls')
    .mockImplementation(async calls => {
      await vi.advanceTimersByTimeAsync(0);
      seen.push(...calls);
      return ids.translate(calls, 'toFixture').map(call => {
        const result = trace.results.find(r => r.tool_call_id === call.id);
        if (!result) throw Error('Unexpected tool call');
        return ids.translate(result, 'toClient') as ToolContent;
      });
    });
  await chat.initialize();
  await vi.advanceTimersByTimeAsync(0);
  expect(state.error).toBeNull();
  if (withProject) {
    const session = startup.find(r => r.url.endsWith('/create_session'))!;
    const params = session.body as { project_parameters: { uuid: string }; workspace_parameters: { uuid: string } };
    for (const [key, id] of Object.entries({ client: session.headers['unique-id']!,
      project: params.project_parameters.uuid, workspace: params.workspace_parameters.uuid })) {
      expect(id).toMatch(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/);
      ids.bind(key, id);
    }
  }
  output = requests;
  if ('history' in trace) {
    await chat.loadConversation(ids.issue('chat'));
    expect(state.messages.map(m => m.id)).toEqual(['first', 'other'].map(label => ids.issue(label)));
  }
  await chat.setToolApprovalMode('auto');
  for (const q of trace === retry ? questions.slice(0, 1) : questions) {
    await chat.sendPromptFromCommand(q);
    // Title generation is fire-and-forget. Drain the in-memory store and fetch microtasks.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(state.error).toBeNull();
  }
  chat.detachWebview();
  expect(packet).toBe(trace.sse.length);
  expect(ids.translate(seen, 'toFixture')).toEqual(trace.calls.map(({ id, function: fn }) => ({ id, function: fn })));
  const messages = ids.translate(state.messages, 'toFixture');
  expect(messages.filter(m => m.role === 'user')).toHaveLength(trace === retry ? 1 : 'history' in trace ? 4 : 3);
  for (const item of trace.calls) {
    expect(messages.find(m => m.id === item.messageId)?.toolCalls?.some(call => call.id === item.id)).toBe(true);
  }
  for (const r of requests) {
    const tools = (r.body as { content?: { tools?: ClientTool[] } })?.content?.tools;
    const write = tools?.find(t => t.name === 'Write');
    if (write) {
      expect(write.description).toContain(os.tmpdir());
      write.description = write.description.replace(os.tmpdir(), '<temp>');
    }
  }
  return ids.translate({ startup, requests }, 'toFixture');
}

it('matches the three corrected definitions captured in installed EDT on Windows 11', async () => {
  // CDP requestWillBeSent, 29 Dec 2026. Hash the definition as serialized, preserving key order.
  const captured = {
    Execute: 'c24f1098d0ada749821e0242b3bba4d9943c9a7bde11db2ffae7bbb17ead97b6',
    JShellSession: '0d16bf635a28ca7e6effbca31dcaa6fcfa08edf8e77973dac4fb9d264e925a66',
    Skill: 'c0666bdbcdefdd39fafb650b594d13e788629cb6297a0acb85d694ad1cb41e41',
  };
  host.windows = true;
  host.bsl = false;
  try {
    const { requests } = await replay(empty, true);
    const turns = requests.map(r => (r.body as { content?: { tools?: ClientTool[] } })?.content?.tools)
      .filter((tools): tools is ClientTool[] => !!tools);
    expect(turns).toHaveLength(3);
    for (const tools of turns) for (const [name, hash] of Object.entries(captured)) {
      const tool = tools.find(t => t.name === name);
      expect(createHash('sha256').update(JSON.stringify(tool)).digest('hex'), name).toBe(hash);
    }
  } finally {
    host.windows = false;
  }
});

const scenarios = [
  { name: 'empty', trace: empty, defaults: false },
  { name: 'project', trace: project, defaults: false },
  { name: 'retry', trace: retry, defaults: false },
  { name: 'branch', trace: branch, defaults: false },
  { name: 'branch-empty', trace: branchEmpty, defaults: false },
  { name: 'early-list', trace: earlyList, defaults: false },
  { name: 'empty-defaults', trace: empty, defaults: true },
  { name: 'project-defaults', trace: project, defaults: true },
];
it.each(scenarios)('compares all fetches from the original chat and Kent ($name)', async ({ name, trace, defaults }) => {
  expect(catalog.map(t => t.name)).toEqual(names);
  expect(names).toHaveLength(48);
  host.bsl = !defaults;
  const actual = await replay(trace, defaults);
  const withProject = 'session' in trace;
  const expectedStartup: Wire[] = [...trace.boot, ...withProject ? [trace.session] : [], ...trace.startup];
  const definitions = catalog.map(t => defaults && t.name === 'Skill' ? defaultSkill : t);
  const expected: Wire[] = JSON.parse(JSON.stringify(trace.requests),
    (k, v) => k === 'tools' && v === '<catalog>' ? definitions : v);
  const startup = differences(actual.startup, expectedStartup);
  const dialog = differences(actual.requests, expected);
  await report(name, {
    requests: {
      startup: { edt: expectedStartup.length, kent: actual.startup.length },
      dialog: { edt: expected.length, kent: actual.requests.length },
    },
    startup, dialog,
  });
  expect({ startup, dialog }).toEqual({ startup: [], dialog: [] });
});

it('matches ChatClient snapshot TTL, concurrent attachment metadata, paste labels and retry after a missing file', async () => {
  vi.useFakeTimers();
  const requests: Wire[] = [];
  let token = 'TEST-ONLY', absent = true;
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => token, getApiMode: () => 'chat_api',
    getProject: () => ({ name: 'Demo', root: '/demo', configuration: { type: 'Configuration', name: 'Demo' } }),
    fetchImpl: async (input, init) => {
      const r = serialized(input, init);
      if (r.url.endsWith('/create_session')) return Response.json({ session_id: 'S:test' });
      requests.push(r);
      if (r.url.endsWith('/conversations/chat')) return Response.json(attachmentProbe.history);
      if (r.url.includes('/attachments/')) {
        const uuid = r.url.split('/').at(-1) as keyof typeof attachmentProbe.replies;
        if (uuid === 'absent' && absent) {
          absent = false;
          return Response.json({ error_type: 'resource_not_found' }, { status: 404 });
        }
        return Response.json({ uuid, filename: attachmentProbe.replies[uuid], status: 'ready' });
      }
      return Response.json({ folders: [], conversations: [] });
    },
  });
  const router = new ModelRouter(provider, new ThreadStore());
  router.openTalksView({ refresh() {}, children() {} });
  const rows = [];
  const open = () => router.getConversation('chat', undefined, 'chat_api', vi.fn());
  try {
    await router.talksView!.list(100);
    requests.length = 0;
    for (const step of attachmentProbe.steps) {
      vi.setSystemTime(Date.now() + step.elapsed);
      const chat = await open();
      const names = await Promise.all(chat.messages.map(historyAttachments));
      expect(JSON.stringify(chat)).not.toContain('report.txt');
      const actual = requests.splice(0);
      rows.push({ action: step.action, requests: { edt: step.requests.length, kent: actual.length },
        diff: [...differences(actual, step.requests), ...compareValues(names, step.names, 'names')] });
    }
    await report('attachments', rows);
    expect(rows.flatMap(r => r.diff)).toEqual([]);
    token = 'SECOND-TEST';
    await router.talksView!.list(100);
    requests.length = 0;
    const next = await open();
    await Promise.all(next.messages.map(historyAttachments));
    expect(requests).toHaveLength(5);
    expect(requests.every(r => r.headers.authorization === token)).toBe(true);
  } finally { router.stop(); }
});

it('matches the page, info and subagent timers on the same clock and at both observed closing times', async () => {
  vi.useFakeTimers();
  const rows = [];
  for (const { input, project, times, requests } of polling) {
    const sent: Wire[] = [], elapsed: number[] = [];
    const start = Date.now();
    const advance = (at: number) => vi.advanceTimersByTimeAsync(start + at - Date.now());
    const view = new TalksView('https://example.test', async (url, init) => {
      const r = serialized(url, init);
      if (Date.now() > start && /\/(info|subagents)$/.test(r.url)) {
        sent.push(r);
        elapsed.push(Date.now() - start);
      }
      if (r.url.endsWith('/subagents')) {
        const held = (r.body as { action: string }).action === 'pending';
        await new Promise(resolve => setTimeout(resolve, held ? 20060 : 52));
        return Response.json({ ok: true, data: { pending: [], children: [] } });
      }
      return Response.json({ conversations: [], folders: [] });
    }, async () => 'TEST-ONLY', () => 'russian', async () => {
      await new Promise(resolve => setTimeout(resolve, 1));
      return project ? 'S:test' : '';
    }, { refresh() {}, children() {} });
    try {
      const ready = view.list(100);
      await advance(input.open);
      await ready;
      view.info();
      view.agents.open();
      await advance(input.created);
      view.agents.created('chat');
      for (const at of input.activity) {
        await advance(at);
        view.agents.nudge();
      }
      await advance(input.ends.at(-1)!);
      const checkpoints = input.ends.map(end => ({
        end, edt: times.filter(t => t <= end).length, kent: elapsed.filter(t => t <= end).length,
      }));
      rows.push({ project, checkpoints, requests: { edt: requests.length, kent: sent.length },
        diff: [...differences(sent, requests), ...compareValues(elapsed, times, 'ms')] });
    } finally { view.close(); }
  }
  await report('polling', rows);
  expect(rows.flatMap(r => r.diff)).toEqual([]);
});

it('matches setSessionId on the initialized client, including no HTTP on reset and repeat', async () => {
  vi.useFakeTimers();
  const ids = new Ids();
  const rows = [];
  let resume: TalksResume | undefined;
  // The original service has already supplied each session at this boundary.
  for (const { id, requests } of [{ id: 'S:test', requests: [] }, ...sessionChanges]) {
    const sent: Wire[] = [];
    const view = new TalksView('https://example.test', async (input, init) => {
      sent.push(serialized(input, init));
      return Response.json({ conversations: [], folders: [] });
    }, async () => 'TEST-ONLY', () => 'russian', async () => id ? ids.issue(id) : '',
    { refresh: vi.fn(), children: vi.fn() }, resume);
    await view.list(100);
    await vi.advanceTimersByTimeAsync(100);
    if (resume) {
      rows.push({ id, requests: { edt: requests.length, kent: sent.length },
        diff: differences(ids.translate(sent, 'toFixture'), requests) });
    }
    resume = view.checkpoint();
    view.close();
  }
  expect(rows).toHaveLength(sessionChanges.length);
  await report('session-change', rows);
  expect(rows.flatMap(r => r.diff)).toEqual([]);
});

it('matches the installed EDT background handshake for a workspace with no project', async () => {
  vi.useFakeTimers();
  const sent: Wire[] = [];
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    getWorkspace: () => ({ name: 'Demo', path: 'C:\\Demo' }),
    fetchImpl: async (input, init) => {
      sent.push(serialized(input, init));
      return Response.json({ session_id: 'background', folders: [], conversations: [] });
    },
  });
  const view = provider.createTalksView({ refresh: vi.fn(), children: vi.fn() });
  try {
    await view.list(100);
    await vi.advanceTimersByTimeAsync(0);
    await view.list(100);
    const ids = new Ids();
    const session = sent[0];
    ids.bind('client', session.headers['unique-id']!);
    ids.bind('workspace', (session.body as typeof emptyWorkspace.body).workspace_parameters.uuid);
    const sessions = sent.filter(r => r.url.endsWith('/create_session'));
    const diff = differences(ids.translate(sessions, 'toFixture'), [emptyWorkspace]);
    await report('empty-workspace', { requests: sessions.length, diff });
    expect(diff).toEqual([]);
    expect(sent[1].url).toBe('https://example.test/api/v1/info');
    expect(sent.some(r => r.headers['session-id'] || r.url.endsWith('/subagents'))).toBe(false);
    expect(provider.talksIdentity).toBeUndefined();
  } finally { view.close(); }
});

it.each(['empty', 'project'] as const)('matches the two overlapping Chromium winks at workspace start (%s)', async key => {
  vi.useFakeTimers();
  const sent: Wire[] = [];
  const ids = new Ids();
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    getWorkspace: () => ({ name: 'Demo', path: 'C:\\Demo' }),
    getProject: () => key === 'project' ? { name: 'Demo', root: temp } : undefined,
    fetchImpl: async (input, init) => {
      const r = serialized(input, init);
      if (r.url.endsWith('/create_session')) {
        return Response.json({ session_id: ids.issue('project_parameters' in (r.body as object) ? 'S:test' : 'background') });
      }
      sent.push(r);
      if (r.headers.authorization === 'undefined') return Response.json({}, { status: 401 });
      return Response.json({ folders: [], conversations: [] });
    },
  });
  const view = provider.createTalksView({ refresh: vi.fn(), children: vi.fn() });
  try {
    await view.list(100);
    const expected = workspaceStart[key];
    const diff = differences(ids.translate(sent, 'toFixture'), expected);
    await report('workspace-start-' + key, { requests: { edt: expected.length, kent: sent.length }, diff });
    expect(diff).toEqual([]);
  } finally { view.close(); }
});

it('matches original ChatList filters, resuming on another session, archive and paging', async () => {
  vi.useFakeTimers();
  const ids = new Ids();
  const sent: Wire[] = [];
  let pages = false;
  const storage = { get: vi.fn(() => ({ uuids: ['w2', 'w2', ''], noWorkspace: false })), update: vi.fn() };
  let release!: () => void;
  const firstList = new Promise<void>(resolve => { release = resolve; });
  const open = (session: string, resume?: TalksResume) => {
    const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
      getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
      getProject: () => ({ name: 'Demo', root: temp, configuration: { name: 'Demo', type: 'Configuration' } }),
      fetchImpl: async (input, init) => {
        const r = serialized(input, init);
        // setSessionId supplies an already initialized session to the JS client.
        if (r.url.endsWith('/create_session')) return Response.json({ session_id: ids.issue(session) });
        sent.push(r);
        // In this recording wink occurs before the first list resolves.
        if (r.url.includes('/conversations/?')) {
          if (r.headers.authorization === 'undefined') await firstList;
          else release();
        }
        if (r.url.endsWith('/subagents')) return new Promise<Response>(() => {});
        if (r.url.includes('/workspaces?')) return Response.json({ workspaces: [{ uuid: 'w1' }, { uuid: 'w2' }],
          no_workspace_total: 2, current_workspace_uuid: 'w1' });
        if (pages && r.url.includes('/conversations/?')) {
          const start = Number(new URL(r.url).searchParams.get('offset'));
          const count = start === 0 ? 101 : start === 101 ? 401 : 3;
          const rows = Array.from({ length: count }, (_, i) => ({ uuid: 'chat-' + (start + i) }));
          return Response.json({ conversations: start ? rows : [...rows, { uuid: 'pinned', ui_group: 'pinned' },
            { uuid: 'system', skill_name: 'system' }] });
        }
        return Response.json({ conversations: [], folders: [] });
      },
    });
    const router = new ModelRouter(provider, new ThreadStore());
    router.openTalksView({ refresh: vi.fn(), children: vi.fn(), filters: storage as unknown as import('vscode').Memento }, resume);
    return router;
  };
  let router = open('S:test');
  const steps = [];
  const filters: Record<string, string[]> = { both: ['w2', 'w1'], 'include-empty': ['w2', 'w1'],
    'remove-second': ['w1'], empty: [], reset: [] };
  try {
    for (const { action, requests } of [{ action: 'boot', requests: historyProbe.boot }, ...historyProbe.steps]) {
      const view = router.talksView!;
      if (action === 'options' || action === 'selected') {
        expect((await view.workspaceOptions()).current_workspace_uuid).toBe('w1');
      } else if (action === 'archived') await router.listArchivedConversations();
      else {
        if (action === 'session') {
          const resume = view.checkpoint();
          view.close();
          router = open('S:next', resume);
        }
        if (action === 'initial-page') pages = true;
        if (filters[action]) view.selectWorkspaces({ uuids: filters[action],
          noWorkspace: ['include-empty', 'remove-second', 'empty'].includes(action) });
        const rows = await router.listConversations(100, 0, undefined, false, action === 'quiet',
          ['next', 'last', 'exhausted'].includes(action));
        if (action === 'quiet') expect(rows.conversations).toHaveLength(507);
      }
      await vi.advanceTimersByTimeAsync(0);
      const actual = ids.translate(sent.splice(0), 'toFixture');
      steps.push({ action, requests: { edt: requests.length, kent: actual.length }, diff: differences(actual, requests) });
    }
    await report('workspace-filter', steps);
    expect(steps.filter(row => row.diff.length)).toEqual([]);
    expect(storage.update).toHaveBeenLastCalledWith(expect.stringMatching(/^kent\.talks\.filter\.[a-f0-9]{64}$/), undefined);
  } finally { router.closeTalksView(); }
});

it('applies and clears the selected workspaces in both lists and leaves the selection intact on cancel', async () => {
  const sent: URL[] = [];
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    fetchImpl: async input => {
      const url = new URL(String(input));
      sent.push(url);
      if (url.pathname.endsWith('/workspaces')) return Response.json({
        workspaces: [{ uuid: 'w1', name: 'Demo' }, { uuid: 'w2', name: 'Other' }], no_workspace_total: 1,
      });
      return Response.json({ folders: [], conversations: [] });
    },
  });
  const router = new ModelRouter(provider, new ThreadStore());
  const chat = new ChatController(router, { hasToken: async () => true, onDidChangeToken: vi.fn() } as unknown as TokenManager,
    new ToolRegistry(), {} as DiffPreviewManager);
  chat.attachWebview(() => {});
  const choose = () => chat.handleWebviewMessage({ type: 'filterWorkspaces', archived: true });
  try {
    await chat.initialize();
    await chat.handleWebviewMessage({ type: 'historyVisibility', visible: true });
    sent.length = 0;
    host.pick.mockImplementationOnce((items: unknown[]) => [items[0], items.at(-1)]);
    await choose();
    expect(sent.map(url => url.pathname.split('/').at(-1))).toEqual(['workspaces', '', 'folders', 'archived']);
    for (const url of sent.slice(1)) {
      expect(url.searchParams.getAll('workspace_uuids')).toEqual(['w1']);
      expect(url.searchParams.get('include_no_workspace')).toBe('true');
    }
    sent.length = 0;
    host.pick.mockResolvedValueOnce(undefined);
    await choose();
    expect(sent).toHaveLength(1);
    expect(router.talksView?.workspaces.count).toBe(2);
    host.pick.mockResolvedValueOnce([]);
    await choose();
    expect(router.talksView?.workspaces.count).toBe(0);
    expect(sent.slice(-3).every(u => !u.searchParams.has('workspace_uuids') && !u.searchParams.has('include_no_workspace'))).toBe(true);
  } finally { chat.detachWebview(); }
});

async function compactDialog(reply: () => Promise<Response>) {
  const ids = new Ids();
  const requests: Wire[] = [];
  let recording = false;
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    getProject: () => ({ name: 'Demo', root: temp }),
    fetchImpl: async (input, init) => {
      const wire = serialized(input, init);
      if (recording) {
        requests.push(wire);
        return reply();
      }
      if (wire.url.endsWith('/create_session')) return Response.json({ session_id: ids.issue('S:test') });
      if (wire.url.endsWith('/user_parameters')) return Response.json({});
      if (wire.url.endsWith('/' + ids.issue('chat'))) return Response.json({
        uuid: ids.issue('chat'), context_tokens: compact.initial,
        messages: [{ uuid: 'first', parent_uuid: null, role: 'user', content: 'Вопрос' }],
      });
      throw Error('Unexpected request during setup');
    },
  });
  const chat = new ChatController(new ModelRouter(provider, new ThreadStore()),
    { hasToken: async () => true, onDidChangeToken: vi.fn() } as unknown as TokenManager,
    new ToolRegistry(), {} as DiffPreviewManager);
  let state!: ChatStateSnapshot;
  chat.attachWebview(msg => { if (msg.type === 'state') state = msg.state; });
  const open = async () => {
    recording = false;
    await chat.loadConversation(ids.issue('chat'));
    recording = true;
  };
  await open();
  expect(state.contextTokens).toEqual(compact.initial);
  return { chat, open, state: () => state, requests: () => ids.translate(requests.splice(0), 'toFixture') };
}

it('compares user_compact fetches and the context counter with the original ChatPage', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let current = compact.cases[0];
  const { chat, open, state, requests } = await compactDialog(async () => {
    if (current.name === 'timeout') return new Promise<Response>(() => {});
    return Response.json(current.response);
  });
  const rows = [];
  for (const scenario of compact.cases) {
    current = scenario;
    await open();
    const messages = state().messages;
    const operation = chat.handleWebviewMessage({ type: 'compactConversation', instruction: scenario.instruction });
    expect(state().compactStatus?.phase).toBe('pending');
    expect(vi.mocked(sleep).mock.lastCall?.[0]).toBe(compact.cancelMs);
    if (scenario.name === 'timeout') {
      await vi.advanceTimersByTimeAsync(compact.timeoutMs - 1);
      expect(state().compactStatus?.phase).toBe('running');
      await vi.advanceTimersByTimeAsync(1);
    }
    await operation;
    const actual = requests();
    const expected = { ...compact.request, body: { param: scenario.instruction ?? '' } };
    const tokens = { ...compact.initial, token_count: scenario.tokenCount };
    rows.push({ name: scenario.name, requests: actual.length,
      http: differences(actual, [expected]), counter: compareValues(state().contextTokens, tokens, 'context_tokens') });
    expect(state().messages).toEqual(messages);
    const status = state().compactStatus!;
    if (scenario.tokenCount < compact.initial.token_count) {
      expect(status.phase).toBe('done');
      expect(status.message).toContain(scenario.tokenCount.toLocaleString('ru-RU'));
    } else if (scenario.note || scenario.name === 'manual-limited') {
      expect(status.phase).toBe('warning');
      if (scenario.name === 'timeout') expect(status.message).toContain('4 минуты');
      else if (scenario.note?.includes('выполняется')) expect(status.message).toContain('уже выполняется');
      else if (scenario.note?.includes('Сжимать нечего')) expect(status.message).toContain('Сжимать нечего');
      else expect(status.message).toContain('слишком мал');
    } else {
      expect(status.phase).toBe('error');
    }
  }
  await report('compact', rows);
  expect(rows.flatMap(row => [...row.http, ...row.counter])).toEqual([]);
});

it('cancels before POST and ignores duplicate clicks and late answers after switching chats', async () => {
  let finish!: (response: Response) => void;
  const { chat, state, requests } = await compactDialog(() => new Promise(resolve => { finish = resolve; }));
  const start = () => chat.handleWebviewMessage({ type: 'compactConversation' });
  const cancelled = start();
  await chat.handleWebviewMessage({ type: 'cancelCompact' });
  await cancelled;
  expect(state().compactStatus).toBeNull();
  expect(requests()).toEqual([]);

  const running = start();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(state().compactStatus?.phase).toBe('running');
  await start();
  await chat.sendPromptFromCommand('Не отправлять во время сжатия');
  expect(requests()).toEqual([compact.request]);
  chat.startNewConversation();
  finish(Response.json(compact.cases[0].response));
  await running;
  expect(state()).toMatchObject({ activeConversationId: null, contextTokens: null, compactStatus: null });
});

it('shows a failed compact immediately and allows retry without changing the transcript', async () => {
  let attempt = 0;
  const { chat, state, requests } = await compactDialog(async () => attempt++ === 0
    ? Response.json({ error: 'Test failure' }, { status: 503 }) : Response.json(compact.cases[0].response));
  const messages = state().messages;
  await chat.compactActiveConversation();
  expect(state().compactStatus).toMatchObject({ phase: 'error', message: expect.stringContaining('503') });
  expect(state().contextTokens).toEqual(compact.initial);
  await chat.compactActiveConversation();
  expect(state().compactStatus?.phase).toBe('done');
  expect(state().messages).toEqual(messages);
  expect(requests()).toEqual([compact.request, compact.request]);
});

it('clears progress on cancelling a local summary and keeps the original messages after saving', async () => {
  const store = new ThreadStore();
  await store.save({
    uuid: 'local', create_time: '', last_activity: '', local: true,
    messages: [{ uuid: 'first', parent_uuid: null, role: 'user', content: 'Вопрос' }],
  });
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
  });
  const chat = new ChatController(new ModelRouter(provider, store),
    { onDidChangeToken: vi.fn() } as unknown as TokenManager, new ToolRegistry(), {} as DiffPreviewManager);
  let state!: ChatStateSnapshot;
  chat.attachWebview(msg => { if (msg.type === 'state') state = msg.state; });
  await chat.loadConversation('local');
  const messages = state.messages;
  host.custom.mockResolvedValueOnce(undefined).mockResolvedValueOnce('Сводка');
  await chat.compactActiveConversation();
  expect(state.compactStatus).toBeNull();
  expect((await store.get('local'))?.summary).toBeUndefined();
  await chat.compactActiveConversation();
  expect(state.compactStatus?.phase).toBe('done');
  expect(state.messages).toEqual(messages);
  expect((await store.get('local'))?.summary).toEqual({ count: 1, text: 'Сводка' });
});

type MessagePost =
  | { role: 'user'; parent_uuid: string | null; content: { tools: ClientTool[] } }
  | { role: 'tool'; parent_uuid: string; content: ToolContent[] };

async function toolDialog(mode: ToolApprovalMode,
  next: (post: MessagePost, chat: ChatController, state: ChatStateSnapshot) => ToolCall[],
  options: { plan?: boolean; approval?: 'once' | 'chat'; infobases?: projectInfobases.Infobases } = {}) {
  const { base, extras } = registry(new SkillRegistry(path.resolve('media/skills')));
  const preview = vi.fn(async () => true);
  extras.diffPreview.previewAndConfirm = preview;
  const notices: string[] = [];
  const requests: MessagePost[] = [];
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    getProject: () => host.root ? { name: 'Demo', root: host.root } : undefined,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/create_session')) return Response.json({ session_id: 'S:test' });
      if (!String(input).endsWith('/messages')) return Response.json({ uuid: 'chat', title: 'NPL' });
      const wire = serialized(input, init);
      expect(wire.method).toBe('POST');
      expect(wire.url).toBe('https://example.test/chat_api/v1/conversations/chat/messages');
      const post = wire.body as MessagePost;
      requests.push(post);
      const n = requests.length;
      const calls = next(post, chat, state);
      const events = [{ uuid: 'e' + n, role: post.role, finished: true },
        { uuid: 'a' + n, role: 'assistant', parent_uuid: 'e' + n, finished: true,
          content: calls.length ? { tool_calls: calls } : { content: 'Готово.' } }];
      return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
    },
  });
  const chat = new ChatController(new ModelRouter(provider, new ThreadStore()),
    { hasToken: async () => true, onDidChangeToken: vi.fn() } as unknown as TokenManager, base,
    extras.diffPreview, undefined, { ...extras, infobases: options.infobases });
  let state!: ChatStateSnapshot;
  chat.attachWebview(msg => {
    if (msg.type === 'toast') notices.push(msg.message);
    if (msg.type !== 'state') return;
    state = msg.state;
    if (state.pendingApproval) {
      const { requestId } = state.pendingApproval;
      const decision = options.approval
        ? { approved: true, dontAskInChat: options.approval === 'chat' }
        : { approved: false, comment: 'Без выполнения команды' };
      void chat.handleWebviewMessage({ type: 'resolveToolApproval', requestId, ...decision });
    }
  });
  await chat.setToolApprovalMode(mode);
  if (options.plan) chat.setWorkMode('plan');
  await chat.sendPromptFromCommand(questions[0]);
  expect(state.error).toBeNull();
  expect(state.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Готово.' });
  const [user, ...results] = requests;
  if (user.role !== 'user' || !results.every(p => p.role === 'tool')) throw Error('Unexpected messages');
  return { user, results, state, notices, preview };
}

function planCall(id: string, name: string, args: Record<string, unknown> = {}): ToolCall {
  return { id, function: { name, arguments: JSON.stringify(args) } };
}

it.each(['default', 'empty', 'declined', 'readonly'])('posts 1c_debug infobase results with debugging off (%s)', async scenario => {
  host.root = path.join(temp, 'Demo');
  await fs.mkdir(host.root);
  const version = '8.3.27.2342';
  const location = path.join(temp, '1cv8', version);
  const exe = path.join(location, 'bin', '1cv8.exe');
  vi.spyOn(projectInfobases, 'installedRuntimes').mockResolvedValue([{ version, location, exe, arch: 'x86_64' }]);
  const binding: Binding = { id: 'test-id', label: 'Demo Test', role: 'test', mode: 'strict',
    provider: 'designer', type: 'file', address: path.join(temp, 'bases', 'test-id'), exe };
  const bindings: Binding[] = [];
  const create = vi.fn<projectInfobases.Infobases['create']>(async (_root, _options, confirm) => {
    if (!await confirm(binding.address)) return;
    bindings.push(binding);
    return binding;
  });
  const approved = scenario === 'default' || scenario === 'empty';
  const mode = scenario === 'readonly' ? 'readonly' : 'auto';
  host.approve.mockResolvedValueOnce(approved ? 'Разрешить' : undefined);
  const projectName = 'Demo';
  const options = { infobaseName: binding.label, platformVersion: version,
    ...(scenario === 'empty' && { loadConfiguration: false }) };
  const list = (id: string) => planCall(id, '1c_debug', { command: 'listApplications', params: { projectName } });
  const batches = [
    [planCall('platforms', '1c_debug', { command: 'listRuntimes', params: {} }), list('before')],
    [planCall('create', '1c_debug', { command: 'createInfobase', params: { projectName, ...options } })],
    [list('after')],
  ];
  const { results, state } = await toolDialog(mode, () => batches.shift() ?? [],
    { infobases: { bindings: () => bindings, create } });
  expect(state).toMatchObject({ workMode: 'build', toolApprovalMode: mode });
  expect(results).toMatchObject([
    { parent_uuid: 'a1', content: [{ tool_call_id: 'platforms', status: 'ok' }, { tool_call_id: 'before', status: 'ok' }] },
    { parent_uuid: 'a2', content: [{ tool_call_id: 'create', status: approved ? 'ok' : 'rejected' }] },
    { parent_uuid: 'a3', content: [{ tool_call_id: 'after', status: 'ok' }] },
  ]);
  const [platforms, before] = results[0].content;
  expect(JSON.parse(platforms.content!)).toEqual({ success: true, action: 'listRuntimes', count: 1,
    runtimes: [{ version, arch: 'x86_64', location, name: expect.any(String) }], hint: expect.any(String) });
  const emptyList = { success: true, action: 'listApplications', projectFilter: projectName, count: 0,
    applications: [], hint: expect.any(String) };
  expect(JSON.parse(before.content!)).toEqual(emptyList);
  expect(create).toHaveBeenCalledTimes(mode === 'readonly' ? 0 : 1);
  expect(host.approve).toHaveBeenCalledTimes(mode === 'readonly' ? 0 : 1);
  if (mode === 'auto') {
    expect(create.mock.calls[0].slice(0, 2)).toEqual([host.root, { loadConfiguration: true, ...options }]);
    expect(host.approve).toHaveBeenCalledWith(expect.any(String), {
      modal: true, detail: binding.address + '\nПуть новой базы получит модель.',
    }, 'Разрешить');
  }
  const receipt = results[1].content[0];
  if (approved) {
    expect(receipt.details?.response_markdown).toBe('Команда отладки createInfobase выполнена');
    expect(JSON.parse(receipt.content!)).toEqual({ success: true, action: 'createInfobase', projectName,
      infobaseName: binding.label, platformVersion: version, infobaseLocation: binding.address,
      applicationId: binding.id, ...(scenario === 'default' && { updateState: 'UPDATED' }), hint: expect.any(String) });
  } else expect(receipt.name).toBe('1c_debug');
  expect(JSON.parse(results[2].content[0].content!)).toEqual(approved ? {
    ...emptyList, count: 1, applications: [{ applicationId: binding.id, name: binding.label,
      project: projectName, updateState: expect.any(String) }],
  } : emptyList);
});

it('posts 1c_debug update and launch by configuration on one branch with debugging off', async () => {
  host.root = path.join(temp, 'Demo');
  await fs.mkdir(host.root);
  const binding: Binding = {
    id: 'test-id', label: 'Demo Test', role: 'test', mode: 'strict', provider: 'designer', type: 'file',
    address: path.join(temp, 'private-base'), exe: path.join(temp, '1cv8', '8.3.27.2342', 'bin', '1cv8.exe'),
  };
  await fs.mkdir(binding.address);
  await fs.writeFile(path.join(binding.address, '1Cv8.1CD'), '1CDBMSV8');
  const state = { phase: 'ready', local: { root: {} }, dirty: [], changes: [], probe: { pending: false } };
  const service = {
    session: { binding, component: {}, valid: () => true, dirty: () => [] },
    state, refresh: vi.fn(async () => state),
  } as unknown as ProjectStateService;
  const resolve = vi.fn(async () => ({ service, valid: () => true }));
  const update = vi.spyOn(updates, 'updateInfobase').mockResolvedValue(undefined);
  const launch = vi.spyOn(enterprise, 'runEnterprise').mockResolvedValue(34567);
  host.approve.mockResolvedValue('Разрешить');
  const projectName = 'Demo';
  const batches = [
    [planCall('configs', '1c_debug', { command: 'listConfigurations', params: { projectName } })],
    [planCall('update', '1c_debug', { command: 'updateInfobase', params: { projectName, fullReload: true } })],
    [planCall('run', '1c_debug', { command: 'launchByConfigName',
      params: { launchConfigurationName: binding.label, mode: 'run', updateBeforeLaunch: false } })],
  ];
  const { user, results } = await toolDialog('auto', () => batches.shift() ?? [], {
    infobases: { bindings: () => [binding], create: vi.fn(), resolve },
  });
  expect(user.parent_uuid).toBeNull();
  expect(results).toMatchObject([
    { parent_uuid: 'a1', content: [{ tool_call_id: 'configs', status: 'ok' }] },
    { parent_uuid: 'a2', content: [{ tool_call_id: 'update', status: 'ok' }] },
    { parent_uuid: 'a3', content: [{ tool_call_id: 'run', status: 'ok' }] },
  ]);
  const [configs, updated, launched] = results.map(post => post.content[0]);
  expect(JSON.parse(configs.content!)).toEqual({ success: true, action: 'listConfigurations', count: 1,
    configurations: [{ name: binding.label, project: projectName, applicationId: binding.id,
      platformAuto: false, platform: '8.3.27.2342' }], projectFilter: projectName, hint: expect.any(String) });
  expect(JSON.parse(updated.content!)).toEqual({ action: 'updateInfobase', projectName,
    applicationId: binding.id, success: true, updateState: 'UPDATED' });
  expect(JSON.parse(launched.content!)).toEqual({ success: true, action: 'launch', projectName,
    applicationId: binding.id, applicationName: binding.label, launchConfigName: binding.label,
    mode: 'run', message: 'Application launched in run mode.', durationMs: expect.any(Number) });
  expect(launched.details?.response_markdown).toBe('Команда отладки launchByConfigName выполнена');
  expect(JSON.stringify(results)).not.toContain('private-base');
  expect(resolve.mock.calls).toEqual([[host.root, binding], [host.root, binding]]);
  expect(host.approve).toHaveBeenCalledTimes(2);
  expect(update).toHaveBeenCalledOnce();
  expect(update).toHaveBeenCalledWith(service, expect.objectContaining({ fullReload: true }));
  expect(launch).toHaveBeenCalledOnce();
  expect(launch).toHaveBeenCalledWith(binding, undefined, expect.any(AbortSignal));
});

it.each(['auto', 'changes', 'confirm', 'readonly'] as const)('restores write approval after plan (%s)', async mode => {
  host.root = path.join(temp, 'Demo');
  await fixture(host.root, 'project');
  host.approve.mockResolvedValueOnce('Перейти к исполнению');
  const batches = [
    [planCall('before', 'GetProjects'), planCall('read', 'Read', { path: moduleFile }),
      planCall('early', 'Write', { path: 'early.bsl', content: '// Запрещено' })],
    [planCall('exit', 'PlanExit', { plan_severity: 'normal', review_reason: 'Проверить план' })],
    [planCall('after', 'GetProjects'),
      planCall('edit', 'Edit', { path: moduleFile, old_content: 'NPL-754', new_content: 'Готово' }),
      planCall('write', 'Write', { path: 'new.bsl', content: '// Создано' })],
  ];
  const { results, state, notices, preview } = await toolDialog(mode, () => batches.shift() ?? [],
    { plan: true, approval: 'once' });
  expect(results).toHaveLength(3);
  expect(results[0].content.map(t => t.status)).toEqual(['ok', 'ok', 'rejected']);
  await expect(fs.stat(path.join(host.root, 'early.bsl'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(results[1]).toMatchObject({ user_content: { mode: 'build' } });
  expect(state).toMatchObject({ workMode: 'build', toolApprovalMode: mode });
  for (const post of [results[0], results[2]]) {
    expect(JSON.parse(post.content[0].content!)[0].read_only).toBe(false);
  }
  const locked = mode === 'readonly';
  expect(results[2].content.map(t => t.status)).toEqual(locked ? ['ok', 'rejected', 'rejected'] : ['ok', 'ok', 'ok']);
  expect(preview).toHaveBeenCalledTimes(mode === 'changes' || mode === 'confirm' ? 2 : 0);
  expect(await fs.readFile(path.join(host.root, moduleFile), 'utf8')).toBe(locked ? moduleText : moduleText.replace('NPL-754', 'Готово'));
  const written = fs.readFile(path.join(host.root, 'new.bsl'), 'utf8');
  if (locked) await expect(written).rejects.toMatchObject({ code: 'ENOENT' });
  else await expect(written).resolves.toBe('// Создано');
  expect(notices).toEqual(locked ? [expect.stringContaining('«Только чтение»')] : []);
});

it('honors a new readonly setting over prior chat approval at PlanExit', async () => {
  host.root = path.join(temp, 'Demo');
  await fixture(host.root, 'project');
  host.approve.mockResolvedValueOnce('Перейти к планированию').mockResolvedValueOnce('Перейти к исполнению');
  const { results, state } = await toolDialog('confirm', (post, chat, current) => {
    if (post.role === 'user') return [planCall('projects', 'GetProjects')];
    if (post.parent_uuid === 'a1') return [planCall('enter', 'EnterPlanMode', { reason: 'Проверка', plan_need: 'clear' })];
    if (post.parent_uuid === 'a2') {
      expect(current).toMatchObject({ workMode: 'plan', chatAutoApproved: true });
      host.toolMode = 'readonly';
      chat.syncConfig();
      return [planCall('exit', 'PlanExit', { plan_severity: 'normal', review_reason: 'Проверка' })];
    }
    if (post.parent_uuid === 'a3') return [planCall('write', 'Write', { path: 'blocked.bsl', content: '// Запрещено' })];
    return [];
  }, { approval: 'chat' });
  expect(state).toMatchObject({ workMode: 'build', toolApprovalMode: 'readonly', chatAutoApproved: false });
  expect(results[3].content[0].status).toBe('rejected');
  await expect(fs.stat(path.join(host.root, 'blocked.bsl'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each(['auto', 'readonly'] as const)('posts results for the server searches, rejects unknown names and runs local tools (%s)', async mode => {
  host.root = path.join(temp, 'Demo');
  await fs.mkdir(host.root);
  await fs.writeFile(path.join(host.root, 'Module.bsl'), '// NPL-754 UNIQUE_LOCAL_SOURCE');
  const calls = [
    ...webResults.slice(2).map(t => ({ id: t.tool_call_id, function: { name: t.name, arguments: '{}' } })),
    { id: 'unknown', function: { name: 'mcp__knowledge-hub__Other', arguments: '{}' } },
    { id: 'read', function: { name: 'Code', arguments: JSON.stringify({ code:
      'return (await tools.Read({path:"Module.bsl"})).content.trim()' }) } },
    { id: 'exec', function: { name: 'Execute', arguments: '{"executable":"node","args":["--version"]}' } },
  ];
  const { results } = await toolDialog(mode, post => post.role === 'user' ? calls : []);
  expect(results).toHaveLength(1);
  const result = results[0].content;
  expect(results[0].parent_uuid).toBe('a1');
  expect(result.map(t => t.tool_call_id)).toEqual(calls.map(c => c.id));
  if (mode === 'auto') expect(result.slice(0, 2)).toEqual(webResults.slice(2));
  else expect(result.slice(0, 2).map(t => t.status)).toEqual(['rejected', 'rejected']);
  expect(result[2].status).toBe('rejected');
  expect(result[3].status).toBe('ok');
  expect(result[3].content).toContain('UNIQUE_LOCAL_SOURCE');
  expect(result[4].status).toBe('rejected');
});

it('returns real JShell results on the same talks branch without JAVA_HOME', async () => {
  host.root = path.join(temp, 'Demo');
  await fs.mkdir(host.root);
  host.approve.mockResolvedValueOnce('Разрешить');
  const code = 'for (IProject p : workspaceRoot.getProjects()) { System.out.println(p.getName()); }';
  const { user, results } = await toolDialog('auto', post => {
    if (post.role === 'user') return [
      { id: 'session', function: { name: 'JShellSession', arguments: '{}' } },
      { id: 'manual', function: { name: 'JShellManual', arguments: '{"scenario":"workspace_projects"}' } },
    ];
    if (post.parent_uuid !== 'a1') return [];
    const session = JSON.parse(post.content[0].content!);
    const manual = JSON.parse(post.content[1].content!);
    return [{ id: 'projects', function: { name: 'JShell', arguments: JSON.stringify({
      repl_session_id: session.repl_session_id, manual_ids: [manual.matched_scenarios[0].manual_id],
      scope: 'eclipse', code, request_description: 'Read projects', response_description: 'Names',
    }) } }];
  });
  expect(user.parent_uuid).toBeNull();
  expect(user.content.tools.map(t => t.name)).toEqual(names);
  expect(results).toMatchObject([
    { role: 'tool', parent_uuid: 'a1', content: [
      { tool_call_id: 'session', status: 'ok' }, { tool_call_id: 'manual', status: 'ok' },
    ] },
    { role: 'tool', parent_uuid: 'a2', content: [{ tool_call_id: 'projects', status: 'ok' }] },
  ]);
  const [setup, result] = results;
  expect(host.approve).toHaveBeenCalledOnce();
  expect(host.approve).toHaveBeenCalledWith(expect.any(String), { modal: true, detail: code }, 'Разрешить');
  const sessionId = JSON.parse(setup.content[0].content!).repl_session_id;
  expect(sessionId).toMatch(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/);
  expect(JSON.parse(result.content[0].content!)).toMatchObject({
    repl_session_id: sessionId, std_out: expect.stringMatching(/^Demo\r?\n$/),
    std_err: '', compilation_errors: [], runtime_errors: [],
  });
});

it.each([false, true])('tracks the BSL caller loop depth across modules (provider=%s)', async provider => {
  const vscode = await import('vscode');
  const { callHierarchy } = await import('../src/tools/edtIde');
  host.root = temp;
  host.bsl = provider;
  const lines = [
    'Процедура Старт()',
    'Строка = "Для Каждого Тест() Цикл ""Тест()"""; // Пока Тест() Цикл',
    'Комментарий = "Тест()',
    '|Для Тест() Цикл";',
    'Пока Тест() Цикл',
    '  For I = 1 To 2 Do Тест(); EndDo;',
    '  Тест(); // КонецЦикла;',
    'КонецЦикла; Тест();',
    'КонецПроцедуры',
  ];
  const caller = lines.join('\r\n');
  const target = 'Функция Тест()\nВозврат Ложь;\nКонецФункции\n';
  const source = (file: string, text: string) => ({
    uri: vscode.Uri.file(path.join(temp, file)), getText: () => text,
    lineAt: () => ({ text: text.split('\n')[0] }),
    offsetAt: ({ line, character }: { line: number; character: number }) =>
      text.split('\n').slice(0, line).join('\n').length + (line ? 1 : 0) + character,
  }) as unknown as import('vscode').TextDocument;
  const a = source('Caller.bsl', caller), b = source('Target.bsl', target);
  await fs.writeFile(a.uri.fsPath, caller);
  await fs.writeFile(b.uri.fsPath, target);
  const fromRanges = [4, 5, 6, 7].map(line => {
    const character = lines[line].indexOf('Тест');
    return { start: { line, character }, end: { line, character: character + 4 } };
  });
  for (const direction of ['CALLERS', 'CALLEES']) {
    const incoming = direction === 'CALLERS';
    const doc = incoming ? b : a;
    const name = incoming ? 'Тест' : 'Старт';
    if (provider) {
      vi.mocked(vscode.workspace.openTextDocument).mockResolvedValueOnce(doc).mockResolvedValueOnce(incoming ? a : b);
      const selectionRange = { start: { line: 0 } };
      const from = { name: 'Старт', uri: a.uri, selectionRange }, to = { name: 'Тест', uri: b.uri, selectionRange };
      vi.mocked(vscode.commands.executeCommand).mockResolvedValueOnce([incoming ? to : from])
        .mockResolvedValueOnce([incoming ? { from, fromRanges } : { to, fromRanges }]);
    }
    const result = await callHierarchy({ project_name: 'Demo', module_path: path.basename(doc.uri.fsPath),
      method_signature: name, line_number: 1, max_depth: 1, direction }, { workspaceRoot: temp }, 'Demo');
    expect(result.entries.map(e => e.in_loop)).toEqual(incoming ? [true, true, true, false] : [true]);
    expect(result.entries.every(e => e.truncated && e.offset === 0 && e.length === 0)).toBe(true);
  }
});

async function report(key: string, value: unknown) {
  if (process.env.KENT_EDT_DIFF !== '1') return;
  const dir = process.env.KENT_EDT_REPORT_DIR || 'builds/edt111/harness';
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, key + '-diff.json'), JSON.stringify(value, null, 2) + '\n');
}

it.each(handlers as Batch[])('runs the handlers and checks the actual tool POST ($group)', async batch => {
  const history = new LocalHistoryStore();
  const { base, extras } = registry(new SkillRegistry(path.resolve('media/skills'),
    batch.group === 'markers' ? path.join(temp, 'EmptyBuiltin') : undefined), history);
  if (batch.group !== 'empty') {
    host.root = path.join(temp, 'Demo');
    const editor = await fixture(host.root, batch.group);
    if (batch.group === 'ide') {
      host.debugAccess = true;
      host.editor = editor;
      // Exercise Kent's own parser on the BSL graph supplied to IGetHierarchy.
      host.bsl = false;
      await fs.writeFile(path.join(host.root, 'Caller.bsl'), 'Процедура Старт()\nТест();\nКонецПроцедуры\n' +
        'Процедура Повтор()\nДля Каждого Элемент Из Список Цикл\n  Проверка();\nКонецЦикла;\nКонецПроцедуры\n' +
        'Процедура Проверка()\nКонецПроцедуры\n');
    }
    if (batch.group === 'file') {
      vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(-180);
      history.recordSnapshot(path.join(host.root, '.project'), 'old\n').timestamp = 1767225599000;
    }
    vi.spyOn(extras.navTracker, 'getEntries').mockReturnValue([moduleFile, '.project'].map((file, i) => ({
      path: file, absolutePath: path.join(host.root, file), timestamp: 2 - i, line: i ? 1 : 2, column: i ? 1 : 11,
    })));
  }
  if (batch.group === 'shell') host.approve.mockResolvedValueOnce('Разрешить');
  if (batch.group === 'external') {
    host.external = true;
    host.approve.mockResolvedValue('Разрешить');
    host.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    host.get.mockImplementation((_url, _options, resolve) => {
      resolve({ statusCode: 200, headers: { 'content-type': 'text/plain' },
        async *[Symbol.asyncIterator]() { yield Buffer.from('NPL-754 demo'); } });
      return { on: vi.fn() };
    });
    host.run.mockResolvedValue({ stdout: 'v22.0.0\n', stderr: '' });
  }
  if (batch.group === 'git') {
    host.approve.mockResolvedValueOnce('Включить в коммит');
    vi.stubEnv('HOME', host.home);
    vi.stubEnv('USERPROFILE', host.home);
    vi.stubEnv('XDG_CONFIG_HOME', host.home);
  }
  const disk: Batch['rows'][number]['disk'][] = [];
  const calls = batch.rows.map(r => localCall(r, host.root));
  const raw = new Map<string, ToolContent>();
  const executed: string[] = [], confirmations: string[] = [];
  const posts: Wire[] = [];
  let uuid = '';
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    getProject: () => host.root ? { name: 'Demo', root: host.root } : undefined,
    fetchImpl: async (input, init) => {
      const wire = serialized(input, init);
      if (wire.url.endsWith('/create_session')) {
        uuid = (wire.body as { project_parameters: { uuid: string } }).project_parameters.uuid;
        return Response.json({ session_id: 'S:test' });
      }
      if (!wire.url.endsWith('/messages')) return Response.json({ uuid: 'chat', title: 'NPL' });
      const first = (wire.body as MessagePost).role === 'user';
      if (!first) posts.push(wire);
      const sessionRound = batch.group === 'shell';
      let next = first ? (sessionRound ? calls.slice(0, 1) : calls) : undefined;
      if (sessionRound && posts.length === 1) {
        const session = JSON.parse((wire.body as { content: ToolContent[] }).content[0].content!).repl_session_id;
        // Only the actual POST can give the next assistant frame the session id.
        next = calls.slice(1).map(call => {
          const args = JSON.parse(call.function.arguments);
          if (args.repl_session_id) args.repl_session_id = session;
          return { ...call, function: { ...call.function, arguments: JSON.stringify(args) } };
        });
      }
      const events = [
        ...first ? [{ role: 'user', uuid: 'user1', parent_uuid: null, finished: true }] : [],
        { role: 'assistant', uuid: 'a' + (posts.length + 1), parent_uuid: first ? 'user1' : 'a' + posts.length,
          finished: true, content: next ? { content: null, tool_calls: next } : { content: 'Готово.' } },
      ];
      return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
    },
  });
  const chat = new ChatController(new ModelRouter(provider, new ThreadStore()),
    { hasToken: async () => true, onDidChangeToken: vi.fn() } as unknown as TokenManager, base,
    extras.diffPreview, undefined, extras);
  if (batch.group === 'ide' || batch.group === 'empty') {
    chat.attachWebview(() => {});
    const tabs = host.root ? [moduleFile, '.project'].map((file, i) => ({
      input: { uri: { scheme: 'file', fsPath: path.join(host.root, file) } }, isActive: !i,
    })) : [];
    host.tabGroups = { all: [{ tabs }] };
  }
  vi.spyOn(chat as unknown as { requestUserApproval(call: ToolCall): Promise<{ approved: boolean }> },
    'requestUserApproval').mockImplementation(async call => {
    confirmations.push(call.id);
    return { approved: batch.confirmations.includes(call.id) };
  });
  const execute = ToolRegistry.prototype.executeToolCallWithMeta;
  const spy = vi.spyOn(ToolRegistry.prototype, 'executeToolCallWithMeta').mockImplementation(async function (this: ToolRegistry, call, ctx) {
    host.focused = !call.id.startsWith('ide-visual-blurred') && call.id !== 'ide-visual-invalid-scope';
    if (call.id === 'ide-projects-description') {
      await fs.copyFile('test/fixtures/edt-chat/description.xml', path.join(host.root, '.project'));
    }
    if (call.id === 'metadata-object-module') {
      // The synthetic project's only BM object in MetadataProbe.
      await fs.mkdir(path.join(host.root, 'src/Configuration'), { recursive: true });
      await fs.writeFile(path.join(host.root, 'src/Configuration/Configuration.mdo'), '<Configuration><name>Demo</name></Configuration>');
      await fs.writeFile(path.join(host.root, 'src/CommonModules/Trace/Trace.mdo'),
        '<mdclass:CommonModule xmlns:mdclass="http://g5.1c.ru/v8/dt/metadata/mdclass" uuid="00000000-0000-4000-8000-000000000754">' +
        '<name>Trace</name><comment>Demo module</comment></mdclass:CommonModule>');
    }
    if (call.id === 'ide-profiling-overview') {
      // Mirror the two measured lines installed in IdeProbe after the empty cases.
      const nodes = [0, 1].map(lineNumber => ({
        id: lineNumber + 1, children: lineNumber ? [] : [2], hitCount: 1,
        callFrame: { url: moduleFile, functionName: 'Тест', lineNumber },
      }));
      await fs.writeFile(path.join(host.root, 'trace.cpuprofile'), JSON.stringify({
        nodes, samples: [1, 2], timeDeltas: [2000, 1000], startTime: 0, endTime: 4000,
      }));
    }
    const result = await execute.call(this, call, ctx);
    executed.push(call.id);
    if (batch.group === 'mutation') {
      const name = 'mutation.txt';
      const content = await fs.readFile(path.join(host.root, name), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      disk.push(content === undefined ? { name, exists: false } : { name, exists: true, content });
    }
    const output = edtResult(call.function.name, result.toolContent, 3, call.function.arguments, 'ru', result.meta);
    raw.set(call.id, { ...output, content: result.toolContent.content });
    return result;
  });
  await chat.setToolApprovalMode('auto');
  await chat.sendPromptFromCommand(questions[0]);
  spy.mockRestore();
  // This malformed command is denied by the web client. Compare the Java
  // dispatcher error independently without executing an unknown Git command.
  const invalid = calls.find(c => c.id === 'git-unknown');
  if (invalid) {
    const direct = await edtRegistry(base, { root: host.root });
    const out = await direct.executeToolCall(invalid, { workspaceRoot: host.root });
    raw.set(invalid.id, edtResult('JGit', out, 3, invalid.function.arguments));
  }
  const session = batch.rows.find(r => r.name === 'JShellSession');
  if (session) {
    // Bind the one generated UUID in both reference results to the actual
    // session. Leave the captured handler output and POST untouched.
    const generated = JSON.parse(raw.get(session.id)!.content!).repl_session_id;
    expect(generated).toMatch(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/);
    const sample = JSON.parse(session.result.content!).repl_session_id;
    expect(generated).not.toEqual(sample);
    batch = JSON.parse(JSON.stringify(batch).replaceAll(sample, generated));
  }
  if (batch.group === 'git') {
    // This fixture already has a staged BSL module when the turn starts.
    expect(host.approve).toHaveBeenCalledTimes(1);
    expect(host.approve).toHaveBeenCalledWith(expect.any(String),
      { modal: true, detail: moduleFile }, 'Включить в коммит');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    const git = (...args: string[]) => execFileSync('git', args, {
      cwd: host.root, env: { ...env, GIT_CONFIG_NOSYSTEM: '1' }, windowsHide: true, encoding: 'utf8',
    }).trim();
    expect(git('rev-list', '--count', 'HEAD')).toBe('1');
    expect(git('log', '-1', '--format=%an <%ae> %s')).toBe('Demo Author <demo@example.invalid> NPL-754: trace');
    expect(git('ls-tree', '-r', '--name-only', 'HEAD').split('\n')).toEqual(['.project', moduleFile]);
    const head = git('rev-parse', 'HEAD').slice(0, 7);
    batch = JSON.parse(JSON.stringify(batch).replaceAll('[main 1111111]', '[main ' + head + ']'));
  }
  const result = compareBatch(batch, posts, raw, host.root, uuid, executed, confirmations);
  if (batch.group === 'external') {
    expect(host.approve).toHaveBeenCalledTimes(2);
    expect(host.lookup.mock.calls).toEqual([['example.test', { all: true }]]);
    expect(host.get).toHaveBeenCalledTimes(1);
    expect(host.get.mock.calls[0][0].href).toBe('https://example.test/npl');
    expect(host.run.mock.calls).toEqual([[process.execPath, ['--version'],
      expect.objectContaining({ cwd: host.root, shell: false, windowsHide: true })]]);
  }
  const files: ReturnType<typeof compareValues>[] = [];
  if (batch.group === 'shell') expect(host.approve).toHaveBeenCalledWith(expect.any(String),
    { modal: true, detail: 'int total = 2 + 3;' }, 'Разрешить');
  if (batch.group === 'mutation') {
    batch.rows.forEach((row, i) => files.push(compareValues(disk[i], row.disk, row.id + '.disk')));
  }
  if (batch.group === 'visual') {
    const svg = await fs.readFile(path.join(host.root, 'visual.svg'), 'utf8');
    files.push(compareValues(svg, batch.rows.at(-1)!.saved, 'visual.svg'));
  }
  if (batch.group === 'archive') {
    const scratch = path.join(host.root, 'zip-test');
    for (const file of ['unpacked/' + moduleFile, 'complete/Module.bsl', 'complete/' + moduleFile]) {
      const data = await fs.readFile(path.join(scratch, file));
      files.push(compareValues(data.equals(Buffer.from(moduleText)), true, file));
    }
    for (const file of ['unpacked/Module.bsl', 'miss']) {
      const exists = await fs.stat(path.join(scratch, file)).then(() => true, e => {
        if (e.code !== 'ENOENT') throw e;
        return false;
      });
      files.push(compareValues(exists, false, file));
    }
  }
  await report('handlers-' + batch.group, { ...result, posts: posts.length, diskChecks: files.length, disk: files.flat() });
  expect([...result.handlers.flatMap(r => r.diff), ...result.decisions, ...result.http, ...files.flat()]).toEqual([]);
});

it.each([
  { key: 'empty', input: sseEmpty, reference: decisionsEmpty },
  { key: 'project', input: sseProject, reference: decisionsProject },
  { key: 'installed-empty', input: installedEmpty, reference: decisionsInstalledEmpty },
  { key: 'installed-project', input: installedProject, reference: decisionsInstalledProject },
  { key: 'title-retry', input: installedEmpty, reference: titleRetry },
  { key: 'transport-retry', input: { turns: [2], sse: transportRetry.sse },
    reference: { ...transportRetry, local: [{ id: 'r' }], confirmations: [] } },
  { key: 'integrated', input: sseProject, reference: decisionsIntegrated },
  { key: 'mixed', input: sseMixed, reference: decisionsMixed },
])('replays recorded SSE through the controller up to idle on every turn ($key)', async ({ key, input, reference }) => {
  const ids = new Ids();
  const integrated = key === 'integrated';
  const transport = key === 'transport-retry';
  let titleAttempts = 0;
  const failures = transport ? [...transportRetry.failures] : [];
  if (transport) vi.mocked(sleep).mockClear();
  const withProject = key === 'project' || key === 'installed-project' || integrated;
  let uuid = '';
  const resolved = new Map<string, string>();
  if (integrated) vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(-180);
  if (withProject) {
    host.root = path.join(temp, 'Demo');
    await fixture(host.root, 'project');
  }
  const skills = path.join(host.home, '.workmate/skills');
  await fs.mkdir(path.join(skills, 'review'), { recursive: true });
  await fs.writeFile(path.join(skills, 'review/SKILL.md'),
    '---\nname: BSL Review\ndescription: Review BSL code\n---\nRead the file.');
  const { base, extras } = registry(new SkillRegistry(skills, skills));
  const requests: Wire[] = [], calls: unknown[] = [], outcomes: unknown[] = [], confirmations: string[] = [];
  const streams = ids.translate(input.sse, 'toClient');
  const local: { id: string }[] = [];
  const echoes = new Map<string, ToolContent>();
  for (const event of streams.flat()) {
    if (event.role === 'tool' && event.finished && event.content && 'tool_call_id' in event.content) {
      const result = { role: 'tool', ...event.content } as ToolContent;
      echoes.set(result.tool_call_id, result);
    }
  }
  let step = 0;
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    getProject: () => withProject ? { name: 'Demo', root: host.root } : undefined,
    fetchImpl: async (url, init) => {
      const wire = serialized(url, init);
      if (wire.url.endsWith('/create_session')) {
        uuid = (wire.body as { project_parameters: { uuid: string } }).project_parameters.uuid;
        return Response.json({ session_id: ids.issue('S:test') });
      }
      requests.push(wire);
      if (key === 'title-retry' && wire.url.endsWith('/title') && ++titleAttempts <= 2) {
        return Response.json({ error: 'Not enough context', error_type: 'insufficient_context' }, { status: 424 });
      }
      if (!wire.url.endsWith('/messages')) return Response.json({ uuid: ids.issue('chat'), title: 'NPL', params: {} });
      const failure = step === 1 && failures.shift();
      if (failure) return Response.json(failure.body, { status: failure.status,
        headers: failure.retryAfter ? { 'retry-after': failure.retryAfter } : {} });
      const events = streams[step++];
      if (!events) throw Error('Unexpected continuation');
      const prefix = transport ? ': heartbeat 1\n' + transportRetry.malformed : '';
      const bytes = new TextEncoder().encode(prefix + events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
      return new Response(new ReadableStream({ start(controller) {
        for (let i = 0; i < bytes.length; i += 37) controller.enqueue(bytes.slice(i, i + 37));
        controller.close();
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  const chat = new ChatController(new ModelRouter(provider, new ThreadStore()),
    { hasToken: async () => true, onDidChangeToken: vi.fn() } as unknown as TokenManager, base,
    extras.diffPreview, undefined, extras);
  let state!: ChatStateSnapshot;
  chat.attachWebview(msg => { if (msg.type === 'state') state = msg.state; });
  vi.spyOn(chat as unknown as { requestUserApproval(call: ToolCall): Promise<{ approved: boolean }> },
    'requestUserApproval').mockImplementation(async call => { confirmations.push(call.id); return { approved: false }; });
  // The integrated run executes the actual registry. Only rebase the
  // synthetic drive prefix after recording exactly what the client requested.
  const execute = ToolRegistry.prototype.executeToolCallWithMeta;
  vi.spyOn(ToolRegistry.prototype, 'executeToolCallWithMeta').mockImplementation(async function (this: ToolRegistry, call, ctx) {
    local.push({ id: call.id });
    if (integrated) {
      const { name, arguments: raw } = call.function;
      if (!['GetProjects', 'SearchText', 'Read', 'Glob', 'JGit', 'LocalHistory'].includes(name)) {
        throw Error('Unexpected tool in recording ' + name);
      }
      const args = JSON.parse(raw);
      if (name === 'JGit' && JSON.stringify(args.args) !== '["status"]') throw Error('Expected git status');
      resolved.set(call.id, name);
      return execute.call(this, localCall({ id: call.id, name, args }, host.root), ctx);
    }
    const response = echoes.get(call.id);
    if (!response) throw Error('Missing recorded tool echo ' + call.id);
    return { toolContent: response };
  });
  if (!integrated) vi.spyOn(edt, 'edtResult').mockImplementation((_name, result) => result);
  const target = chat as unknown as { executeToolCalls(c: ToolCall[], ...rest: unknown[]): Promise<ToolContent[]> };
  const run = target.executeToolCalls.bind(chat);
  vi.spyOn(target, 'executeToolCalls').mockImplementation(async (batch, ...rest) => {
    const messageId = [...state.messages].reverse().find(m => m.role === 'assistant')?.id;
    calls.push(...batch.map(c => ({ messageId, ...c })));
    return run(batch, ...rest);
  });
  await chat.setToolApprovalMode('auto');
  for (const prompt of questions.slice(0, input.turns.length)) {
    await chat.sendPromptFromCommand(prompt);
    await new Promise<void>(resolve => setImmediate(resolve));
    const last = state.messages.at(-1);
    outcomes.push({ step, uuid: last?.id, text: last?.content, state: state.error ?? (state.isStreaming ? 'generating' : 'idle') });
  }
  for (const r of requests) {
    const content = (r.body as { content?: { tools?: ClientTool[] } })?.content;
    const write = content?.tools?.find(t => t.name === 'Write');
    if (write) write.description = write.description.replace(os.tmpdir(), '<temp>');
  }
  if (integrated) {
    const results = requests.map(r => r.body as MessagePost).filter(b => b?.role === 'tool');
    expect(results.filter(b => JSON.stringify(b).includes('TRACE_BSL_2f19'))).toHaveLength(3);
    for (const body of results) {
      const receipt = body as { content: ToolContent[] };
      receipt.content = receipt.content.map(t => canonical(t, host.root, uuid, resolved.get(t.tool_call_id) ?? '', ids.issue('S:test')));
    }
  }
  const expected = JSON.parse(JSON.stringify(reference.requests), (k, v) => k === 'tools' && v === '<catalog>' ? catalog : v);
  if (transport) expect(vi.mocked(sleep).mock.calls.map(([ms]) => ms)).toEqual(transportRetry.waits);
  if (key === 'title-retry') expect(titleAttempts).toBe(3);
  const reportData = {
    packets: streams.flat().length, streams: step, turns: outcomes.length, calls: calls.length, local: local.length, requests: requests.length,
    decisions: compareValues(ids.translate({ calls, local, outcomes, confirmations }, 'toFixture'),
      { calls: reference.calls, local: reference.local, outcomes: reference.outcomes, confirmations: reference.confirmations }, 'client'),
    http: differences(ids.translate(requests, 'toFixture'), expected),
  };
  await report('sse-' + key, reportData);
  expect([...reportData.decisions, ...reportData.http]).toEqual([]);
});


interface Answer {
  approved?: boolean; declined?: boolean; answer?: string; reject?: boolean; comment?: string;
  answers?: Record<string, string | string[]>;
}

it.each(webTools)('compares the web client decisions and tool messages ($key)', async scenario => {
  host.root = path.join(temp, 'Demo');
  await fixture(host.root, 'project');
  const skills = path.join(host.home, '.workmate/skills');
  await fs.mkdir(path.join(skills, 'review'), { recursive: true });
  await fs.writeFile(path.join(skills, 'review/SKILL.md'),
    '---\nname: BSL Review\ndescription: Review BSL code\n---\nRead the file.');
  const { base, extras } = registry(new SkillRegistry(skills, skills));
  const calls = scenario.sse.flatMap(events => events.flatMap(e => (e.content as {tool_calls?: ToolCall[]})?.tool_calls ?? []));
  const bridge: unknown[] = [];
  const plan = path.join(host.home, '.workmate', 'plans') + path.sep;
  const href = plan.replaceAll('\\', '/').replace(':', '%3A');
  const decisions = new Map<string, Answer>(scenario.choices.map(c => [c.id, c.action]));
  const requests: Wire[] = [], executed: string[] = [], confirmations: string[] = [], choices: string[] = [];
  let projectId = '';
  let step = 0;
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    getProject: () => ({ name: 'Demo', root: host.root }),
    fetchImpl: async (url, init) => {
      const wire = serialized(url, init);
      if (wire.url.endsWith('/create_session')) {
        projectId = (wire.body as { project_parameters: { uuid: string } }).project_parameters.uuid;
        return Response.json({ session_id: 'S:test' });
      }
      requests.push(wire);
      if (!wire.url.endsWith('/messages')) return Response.json({ uuid: 'chat', title: 'NPL',
        create_time: new Date(2026, 0, 1, 3, 0, 0).toISOString(), params: {} });
      const events = scenario.sse[step++];
      if (!events) throw Error('Unexpected continuation');
      return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
        { headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  const chat = new ChatController(new ModelRouter(provider, new ThreadStore()),
    { hasToken: async () => true, onDidChangeToken: vi.fn() } as unknown as TokenManager, base,
    extras.diffPreview, undefined, extras);
  let state!: ChatStateSnapshot;
  chat.attachWebview(msg => { if (msg.type === 'state') state = msg.state; });
  vi.spyOn(chat as unknown as { requestUserApproval(call: ToolCall): Promise<{ approved: boolean }> },
    'requestUserApproval').mockImplementation(async call => {
    const decision = decisions.get(call.id);
    if (decision?.reject) {
      choices.push(call.id);
      return { approved: false, comment: decision.comment };
    }
    confirmations.push(call.id);
    return { approved: (scenario.confirmations as string[]).includes(call.id) };
  });
  const execute = ToolRegistry.prototype.executeToolCallWithMeta;
  vi.spyOn(ToolRegistry.prototype, 'executeToolCallWithMeta').mockImplementation(async function (this: ToolRegistry, call, ctx) {
    if (scenario.key === 'code-worker' && call.id.startsWith('nested-')) {
      bridge.push({ function: call.function });
      return execute.call(this, call, ctx);
    }
    executed.push(call.id);
    if (scenario.key === 'plan-write' && ['GetProjects', 'Write', 'Edit'].includes(call.function.name)) {
      const messageId = state.messages.at(-1)?.id;
      bridge.push({ messageId, ...call });
      const { name, arguments: raw } = call.function;
      return execute.call(this, localCall({ id: call.id, name, args: JSON.parse(raw) }, host.root), ctx);
    }
    const out = await execute.call(this, call, ctx);
    if (out.meta?.planFile) {
      const args = { ...JSON.parse(call.function.arguments), path: out.meta.planFile.replace(plan, 'C:/Home/.workmate/plans/') };
      bridge.push({ id: call.id, messageId: [...state.messages].reverse().find(m => m.role === 'assistant')?.id,
        originalWrapperName: call.function.name,
        function: { name: call.function.name.replace(/PlanFile$/, ''), arguments: JSON.stringify(args) } });
    }
    return out;
  });
  // Only simulate UI selections, never the result returned by an adapter.
  const choose = () => {
    const id = executed.at(-1)!;
    if (choices.at(-1) !== id) choices.push(id);
    return decisions.get(id)!;
  };
  host.manual.mockImplementation(async (_message, _options, label) => choose().answer === 'done' ? label : undefined);
  host.approve.mockImplementation(async (_message, _options, label) => choose().approved ? label : undefined);
  host.pick.mockImplementation(async (options: { label: string }[], ui: { title: string }) => {
    const decision = choose();
    if (decision.declined) return undefined;
    const call = calls.find(c => c.id === choices.at(-1))!;
    const q = JSON.parse(call.function.arguments).questions.find((item: { text: string }) => item.text === ui.title);
    const selected = decision.answers?.[q.label || q.text] ?? decision.answer;
    if (Array.isArray(selected)) return options.filter(o => selected.includes(o.label));
    return options.find(o => o.label === selected) ?? options.find(o => o.label === 'Свой ответ…');
  });
  host.custom.mockImplementation(async () => choose().answer);
  await chat.setToolApprovalMode('auto');
  await chat.sendPromptFromCommand(questions[0]);
  await new Promise<void>(resolve => setImmediate(resolve));
  const last = [...state.messages].reverse().find(m => m.role === 'assistant');
  const outcome = { step, uuid: last?.id, text: last?.content, state: state.error ?? (state.isStreaming ? 'generating' : 'idle') };
  if (scenario.key === 'plan-write') {
    for (const wire of requests) {
      const body = wire.body as MessagePost;
      if (body?.role !== 'tool') continue;
      body.content = body.content.map(item => canonical(item, host.root, projectId,
        calls.find(c => c.id === item.tool_call_id)!.function.name));
    }
    expect(state.workMode).toBe('build');
    expect(await fs.readFile(path.join(host.root, 'mutation.txt'), 'utf8')).toBe('Один\r\nДва\r\nТри\r\n');
  }
  const expected = JSON.parse(JSON.stringify(scenario.requests), (k, v) => k === 'tools' && v === '<catalog>' ? catalog : v);
  const actual = JSON.parse(JSON.stringify(requests), (k, v) => {
    if (typeof v === 'number' && v >= 0 && bridge.length && scenario.key !== 'code-worker' && ['durationMs', 'duration_ms'].includes(k)) return 3;
    if (typeof v !== 'string') return v;
    return v.replaceAll(plan, 'C:/Home/.workmate/plans/').replaceAll(href, 'C%3A/Home/.workmate/plans/')
      .replace(path.join(skills, 'review'), 'C:/Home/.workmate/skills/review').replace(os.tmpdir(), '<temp>');
  });
  if (scenario.key === 'plan-file') await expect(fs.stat(plan)).rejects.toMatchObject({ code: 'ENOENT' });
  let validationEnvironments = 0;
  if (scenario.key === 'validate-query' || scenario.key === 'code-worker') {
    let index = 0;
    for (const [i, wire] of (actual as Wire[]).entries()) {
      const post = wire.body as MessagePost;
      if (post?.role !== 'tool') continue;
      const receipt = post.content[0];
      if (scenario.key === 'code-worker') {
        // Only the preflight import/require rejection has no worker timer.
        if (!JSON.parse(calls[index].function.arguments).code.includes('require(')) {
          const details = receipt.details!;
          for (const item of [details, ...(details.tool_calls as { duration_ms: number }[])]) {
            expect(item.duration_ms).toBeGreaterThanOrEqual(0);
            item.duration_ms = 3;
          }
        }
      } else {
        const original = expected[i].body.content[0];
        const output = JSON.parse(receipt.content!);
        const reference = JSON.parse(original.content);
        const args = JSON.parse(calls[index].function.arguments);
        // Compare validator provenance separately. Never claim Java/EDT in Kent.
        expect(output.environment).toEqual({ validator: 'Kent local metadata subset', dcs: args.dcs_mode });
        expect(reference.environment).toEqual({ edt: '2026.2.2.21', java: '25.0.4.1/25.0.4.1+5-LTS',
          qldcs: '7.0.101.v202610211527', resource: 'com._1c.g5.v8.dt.ql.dcs.resource.QlDcsResource',
          ql_api: 'parent,alias,dcs,' });
        if (JSON.stringify(output.environment) !== JSON.stringify(reference.environment)) validationEnvironments++;
        for (const [row, env] of [[receipt, output.environment], [original, reference.environment]]) {
          row.content = row.content.replace('"environment":' + JSON.stringify(env), '"environment":"<validator>"');
        }
      }
      index++;
    }
    expect(index).toBe(calls.length);
  }
  const result = {
    validationEnvironments,
    names: calls.map(c => c.function.name), requests: requests.length,
    decisions: compareValues({ outcome, executed, confirmations, choices, bridge },
      { outcome: scenario.outcome, bridge: ('bridge' in scenario && scenario.bridge) || [], executed: scenario.executed, confirmations: scenario.confirmations,
        choices: scenario.choices.map(c => c.id) }, 'client'),
    http: differences(actual, expected),
  };
  await report('web-' + scenario.key, result);
  expect([...result.decisions, ...result.http]).toEqual([]);
});
