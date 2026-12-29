import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AiMarkersManager } from '../src/analysis/aiMarkersManager';
import { ThreadStore } from '../src/api/history';
import { ModelRouter } from '../src/api/modelRouter';
import { NaparnikProvider, naparnikConnection } from '../src/api/provider';
import type { ClientTool, ToolCall, ToolContent } from '../src/api/types';
import type { TokenManager } from '../src/auth/tokenManager';
import { ChatController } from '../src/chat/chatController';
import type { ChatStateSnapshot } from '../src/chat/protocol';
import type { DiffPreviewManager } from '../src/editor/diffPreview';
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
import { Ids, differences, serialized, type Wire } from './support/edtWire';
import catalog from './fixtures/edt-chat/reference/catalog.json';
import defaultSkill from './fixtures/edt-chat/reference/default-skill.json';
import empty from './fixtures/edt-chat/reference/empty.json';
import project from './fixtures/edt-chat/reference/project.json';
import retry from './fixtures/edt-chat/reference/retry.json';
import branch from './fixtures/edt-chat/reference/branch.json';
import { findShell } from '../src/tools/edtShell';
import webResults from './fixtures/edt-chat/reference/web-results.json';
import names from './fixtures/edt-chat/original-names.json';

const host = vi.hoisted(() => ({ root: '', home: '', bsl: true }));
vi.mock('node:os', async original => ({
  ...await original<typeof import('node:os')>(), homedir: () => host.home,
  cpus: () => Array(4).fill({ model: 'Test CPU' }), totalmem: () => 8589934592,
  EOL: '\r\n', arch: () => 'x64', version: () => 'Test OS', release: () => '10.0',
}));
vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }));
vi.mock('vscode', () => ({
  debug: { breakpoints: [] },
  commands: { getCommands: vi.fn(), executeCommand: vi.fn() },
  languages: { getLanguages: async () => host.bsl ? ['bsl'] : [], createDiagnosticCollection: vi.fn() },
  workspace: {
    get workspaceFolders() { return host.root ? [{ name: 'Demo', uri: { scheme: 'file', fsPath: host.root } }] : []; },
    getConfiguration: () => ({ get: (_: unknown, fallback: unknown) => fallback }),
    textDocuments: [], isTrusted: true, updateWorkspaceFolders: vi.fn(),
  },
  window: {
    createWebviewPanel: vi.fn(), showWarningMessage: vi.fn(), showQuickPick: vi.fn(), showInformationMessage: vi.fn(),
    onDidChangeActiveTextEditor: vi.fn(), onDidChangeTextEditorSelection: vi.fn(),
  },
}));

let temp: string;
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-reference-'));
  host.home = path.join(temp, 'Home');
  host.root = '';
  vi.stubGlobal('fetch', () => { throw Error('Network disabled'); });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await fs.rm(temp, { recursive: true, force: true });
});

const questions = ['Что было сделано в рамках задачи NPL-754?',
  'Мне нужна информация на основе исходников конфигурации в данном каталоге', 'А сейчас?'];
function registry(skillRegistry: SkillRegistry) {
  const base = new ToolRegistry(), navTracker = new NavigationHistoryTracker(), aiMarkers = new AiMarkersManager();
  const deps = { fileTracker: new FileModificationTracker(), diffPreview: {} as DiffPreviewManager,
    readOnlyGuard: new ReadOnlyPathGuard(() => []), rollbackStack: new EditRollbackStack() };
  for (const t of [
    ...createWorkspaceTools(deps.fileTracker), ...createOneCTools(), ...createIdeTools(navTracker), ...aiMarkers.createTools(),
    ...createGitTools(), ...createLocalHistoryTools(new LocalHistoryStore()), ...createEditTools(deps),
    ...createMetadataEditTools(deps),
  ]) base.register(t);
  return { base, extras: { ...deps, aiMarkers, navTracker, skillRegistry } };
}

type Trace = typeof empty | typeof project | typeof retry | typeof branch;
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
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    getProject: () => withProject ? { name: 'Demo', root: host.root, workspace: { name: 'Demo', path: 'C:\\Demo' } } : undefined,
    fetchImpl: async (input, init) => {
      const r = serialized(input, init);
      output.push(r);
      if (r.url.endsWith('/create_session')) {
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
      seen.push(...calls);
      return ids.translate(calls, 'toFixture').map(call => {
        const result = trace.results.find(r => r.tool_call_id === call.id);
        if (!result) throw Error('Unexpected tool call');
        return ids.translate(result, 'toClient') as ToolContent;
      });
    });
  await chat.initialize();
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

const scenarios = [
  { name: 'empty', trace: empty, defaults: false },
  { name: 'project', trace: project, defaults: false },
  { name: 'retry', trace: retry, defaults: false },
  { name: 'branch', trace: branch, defaults: false },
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
  if (process.env.KENT_EDT_DIFF === '1') {
    const dir = 'builds/edt111/harness';
    await fs.mkdir(dir, { recursive: true });
    const report = {
      requests: {
        startup: { edt: expectedStartup.length, kent: actual.startup.length },
        dialog: { edt: expected.length, kent: actual.requests.length },
      },
      startup, dialog,
    };
    await fs.writeFile(path.join(dir, name + '-diff.json'), JSON.stringify(report, null, 2) + '\n');
  }
  if (process.env.KENT_EDT_STRICT === '1') {
    expect({ startup, dialog }).toEqual({ startup: [], dialog: [] });
    return;
  }
  // These are open differences, not filters on the reference. Any change (including
  // closing a gap) requires reviewing the numbered paths and updating the baseline.
  const api = 'https://example.test/chat_api/v1/';
  const skipped = [
    [1, 'https://example.test/api/v1/info'],
    [2, api + 'conversations/?limit=101&offset=0&ui_language=russian'],
    [3, api + 'conversations/workspaces?ui_language=russian'],
    [withProject ? 5 : 4, api + 'year-review/status?year=2026'],
    [withProject ? 9 : 7, api + 'conversations/folders'],
  ];
  if (withProject) skipped.push([10, api + 'subagents']);
  expect(startup).toHaveLength(skipped.length);
  expect(startup).toMatchObject(skipped.map(([n, url]) => ({
    path: 'HTTP #' + n, kind: 'missing', expected: { method: n === 10 ? 'POST' : 'GET', url },
  })));
  const children = dialog.filter(d => d.path === 'HTTP #3' && d.kind === 'missing');
  expect(children.map(d => (d.expected as Wire).body)).toEqual('history' in trace
    ? [{ action: 'list_children', parent_uuid: 'chat' }] : []);
  const omitted = await findShell(host.root) ? [] : ['JShellManual', 'JShellSession', 'JShell'];
  const unavailable = expected.flatMap((r, i) => (r.body as { role?: string })?.role === 'user'
    ? omitted.map(t => ({ path: 'HTTP #' + (i + 1) + '.body.content.tools[' + names.indexOf(t) + ']',
      kind: 'missing', expected: t })) : []);
  expect(dialog.filter(d => !children.includes(d))).toEqual(unavailable);
  if (process.env.KENT_EDT_REQUIRE_TOOLS === '1') expect(unavailable).toHaveLength(0);
});

it.each(['auto', 'readonly'] as const)('posts results for the server searches, rejects unknown names and runs local tools (%s)', async mode => {
  host.root = path.join(temp, 'Demo');
  await fs.mkdir(host.root);
  await fs.writeFile(path.join(host.root, 'Module.bsl'), '// NPL-754 UNIQUE_LOCAL_SOURCE');
  const calls = [
    ...webResults.slice(2).map(t => ({ id: t.tool_call_id, function: { name: t.name, arguments: '{}' } })),
    { id: 'unknown', function: { name: 'mcp__knowledge-hub__Other', arguments: '{}' } },
    { id: 'read', function: { name: 'Code', arguments: JSON.stringify({ code:
      'return (await tools.Read({path:"Module.bsl"})).split("---")[1].trim()' }) } },
    { id: 'exec', function: { name: 'Execute', arguments: '{"executable":"node","args":["--version"]}' } },
  ];
  const { base, extras } = registry(new SkillRegistry(path.resolve('media/skills')));
  const requests: { role: string; parent_uuid: string; content: ToolContent[] }[] = [];
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    fetchImpl: async (input, init) => {
      if (!String(input).endsWith('/messages')) return Response.json({ uuid: 'chat', title: 'NPL' });
      const wire = serialized(input, init);
      requests.push(wire.body as typeof requests[number]);
      const n = requests.length;
      const events = [{ uuid: 'e' + n, role: requests[n - 1].role, finished: true },
        { uuid: 'a' + n, role: 'assistant', parent_uuid: 'e' + n, finished: true,
          content: n === 1 ? { tool_calls: calls } : { content: 'Готово.' } }];
      return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
    },
  });
  const chat = new ChatController(new ModelRouter(provider, new ThreadStore()),
    { hasToken: async () => true, onDidChangeToken: vi.fn() } as unknown as TokenManager, base,
    extras.diffPreview, undefined, extras);
  await chat.setToolApprovalMode(mode);
  await chat.sendPromptFromCommand(questions[0]);
  expect(requests.map(r => r.role)).toEqual(['user', 'tool']);
  const result = requests[1].content;
  expect(requests[1].parent_uuid).toBe('a1');
  expect(result.map(t => t.tool_call_id)).toEqual(calls.map(c => c.id));
  if (mode === 'auto') expect(result.slice(0, 2)).toEqual(webResults.slice(2));
  else expect(result.slice(0, 2).map(t => t.status)).toEqual(['rejected', 'rejected']);
  expect(result[2].status).toBe('rejected');
  expect(result[3].status).toBe('ok');
  expect(result[3].content).toContain('UNIQUE_LOCAL_SOURCE');
  expect(result[4].status).toBe('rejected');
});
