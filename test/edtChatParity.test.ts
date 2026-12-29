import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThreadStore } from '../src/api/history';
import { ModelRouter } from '../src/api/modelRouter';
import { NaparnikProvider, naparnikConnection } from '../src/api/provider';
import type { ToolCall, ToolContent } from '../src/api/types';
import type { TokenManager } from '../src/auth/tokenManager';
import { talksRules, loadWorkmateRules } from '../src/chat/workmateRules';
import { ChatController } from '../src/chat/chatController';
import type { ChatStateSnapshot } from '../src/chat/protocol';
import type { DiffPreviewManager } from '../src/editor/diffPreview';
import { ToolRegistry } from '../src/tools/registry';
import { createIdeTools, NavigationHistoryTracker } from '../src/tools/ideTools';
import { createWorkspaceTools } from '../src/tools/workspaceTools';
import { describeProject } from '../src/tools/edtWorkspace';
import branch from './fixtures/edt-chat/branch.json';
import branchEmpty from './fixtures/edt-chat/reference/branch-empty.json';
import empty from './fixtures/edt-chat/empty.json';
import project from './fixtures/edt-chat/project.json';
import tools from './fixtures/edt-chat/tools.json';
import stream from './fixtures/edt-chat/stream.json';
import { differences, normalize, serialized, type Wire } from './support/edtWire';

const settings = vi.hoisted(() => ({ root: '', home: '', enabled: true }));
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(), homedir: () => settings.home,
  version: () => 'Windows 11 Pro', release: () => '10.0.26300', arch: () => 'x64',
}));
vi.mock('vscode', () => ({
  env: { appName: 'Visual Studio Code' },
  commands: {},
  workspace: {
    get workspaceFolders() { return settings.root ? [{ name: 'Demo', uri: { scheme: 'file', fsPath: settings.root } }] : []; },
    getConfiguration: () => ({ get: (key: string, fallback: unknown) => key === 'enableTools' ? settings.enabled : fallback }),
    textDocuments: [], isTrusted: true,
  },
  window: { state: { focused: true }, onDidChangeActiveTextEditor: vi.fn(), onDidChangeTextEditorSelection: vi.fn() },
}));

let temp: string;
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-talks-'));
  settings.root = '';
  settings.enabled = true;
  settings.home = path.join(temp, 'Home');
  vi.stubEnv('PROCESSOR_IDENTIFIER', 'AMD64 Family 25 Model 97 Stepping 2, AuthenticAMD');
  vi.stubGlobal('fetch', () => { throw new Error('Network disabled'); });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fs.rm(temp, { recursive: true, force: true });
});

function compare(actual: Wire[], expected: Wire[]) {
  const diff = differences(actual, expected);
  if (diff.length) throw Error(JSON.stringify(diff, null, 2));
}

it.each(['send_method', 'parent_uuid', 'extra'])('reports a mismatched request and JSON path (%s)', field => {
  const changed = structuredClone(empty);
  if (field === 'extra') changed.push(changed[0]);
  else if (field === 'parent_uuid') Object.assign(changed[1].body!, { parent_uuid: 'wrong' });
  else Reflect.deleteProperty(changed[1].body!.content!, field);
  expect(() => compare(changed, empty)).toThrow(field === 'extra' ? /HTTP #7/ : new RegExp('HTTP #2.*' + field));
});

const prompts = ['Что было сделано в рамках задачи NPL-754?',
  'Мне нужна информация на основе исходников конфигурации в данном каталоге', 'А сейчас?'];

async function replay(withProject: boolean, isolated: boolean) {
  const expected: Wire[] = JSON.parse(JSON.stringify(withProject ? project : empty),
    (_, value) => value === '<tools>' ? tools : value);
  const labels = new Map(['chat', 'user1', 'user2', 'user3', 'a1', 'a2', 'a3', 'a4', 'call1', 'call2', 'result1', 'S:test']
    .map(label => [label, randomUUID() as string]));
  const dynamic = (value: unknown) => JSON.parse(JSON.stringify(value, (k, v) => k === 'plan_view' ? v : labels.get(v) ?? v));
  const actual: Wire[] = [];
  let round = 0;
  const marker = 'Контроль_' + randomUUID();
  if (withProject) {
    settings.root = path.join(temp, 'Demo');
    const dir = path.join(settings.root, 'src/CommonModules/Trace');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'Module.bsl'), 'Процедура Тест()\n// NPL-754 ' + marker + '\nКонецПроцедуры\n');
  }
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    getProject: () => withProject ? { root: settings.root, name: 'Demo' } : undefined,
    fetchImpl: async (input, init) => {
      const url = String(input);
      const r = { url, method: init!.method!, headers: init!.headers as Record<string, string>,
        ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) };
      actual.push(r);
      if (url.endsWith('/create_session')) return Response.json({ session_id: labels.get('S:test') });
      if (url.endsWith('/messages')) {
        return new Response(dynamic(stream[round++]).map((p: unknown) => 'data: ' + JSON.stringify(p) + '\n\n').join(''));
      }
      return Response.json({ uuid: labels.get('chat'), title: 'NPL', params: {} });
    },
  });
  const registry = new ToolRegistry();
  for (const tool of createWorkspaceTools()) if (!isolated || tool.definition.name === 'search_text') registry.register(tool);
  const controller = new ChatController(new ModelRouter(provider, new ThreadStore()),
    { hasToken: async () => true, onDidChangeToken: vi.fn() } as unknown as TokenManager, registry, {} as DiffPreviewManager);
  let state!: ChatStateSnapshot;
  controller.attachWebview(msg => { if (msg.type === 'state') state = msg.state; });
  if (isolated) {
    const reply = expected.find(r => (r.body as {role?:string})?.role === 'tool')!.body as { content: ToolContent[] };
    vi.spyOn(controller as unknown as { executeToolCalls(calls: ToolCall[]): Promise<ToolContent[]> }, 'executeToolCalls')
      .mockResolvedValue(dynamic(reply.content));
  }
  await controller.setToolApprovalMode('auto');
  for (const prompt of prompts) {
    await controller.sendPromptFromCommand(prompt);
    expect(state.error).toBeNull();
  }
  const requests = actual.filter(r => !r.url.endsWith('/create_session'));
  expect(actual.length - requests.length).toBe(Number(withProject));
  if (withProject) {
    const session = actual[0];
    expect(session.url).toBe('https://example.test/api/v1/create_session');
    const uuid = expect.stringMatching(/^[a-f0-9-]{36}$/);
    expect(normalize([session])[0]).toEqual({
      method: 'POST', url: session.url, headers: {
        authorization: '<test>', 'unique-id': uuid, plugin_version: '1.1.1.v202612241433', edt_version: '2026.2.2.21',
        accept: 'application/json', 'content-type': 'application/json',
      },
      body: {
        user_parameters: {
          edt_version: '2026.2.2.21', plugin_version: '1.1.1.v202612241433', tab_width: 4,
          code_completion_lines_count: 5, code_completion_policy: 'moderate', is_continuous_code_completion: true,
          min_request_delay_ms: 300, timeout_ms: 15000, line_separator: os.EOL, language: 'Russian',
        },
        service_parameters: { stop: [], url: 'https://example.test/', update_url: 'https://example.test/plugin/' },
        system_info: {
          os_name: 'Windows 11', os_version: '10.0', arch: 'amd64',
          available_processors: os.cpus().length, processor_name: 'AMD64 Family 25 Model 97 Stepping 2, AuthenticAMD',
          total_physical_memory_size: os.totalmem(),
        },
        project_parameters: { uuid }, workspace_parameters: { path: settings.root, name: 'Demo', uuid },
      },
    });
  }
  if (isolated) {
    const reference = dynamic(expected) as Wire[];
    for (const r of reference) r.url = r.url.replace('/chat/', '/' + labels.get('chat') + '/');
    compare(requests, reference);
  } else {
    const posts = requests.filter(r => r.url.endsWith('/messages')).map(r => r.body as {role:string; content: ToolContent[]});
    expect(posts.map(p => p.role)).toEqual(['user', 'tool', 'user', 'user']);
    const results = posts[1].content;
    expect(results.map(r => r.status)).toEqual(['ok', 'ok']);
    expect(results.map(r => r.tool_call_id)).toEqual([labels.get('call1'), labels.get('call2')]);
    expect(JSON.stringify(posts[0])).not.toContain(marker);
    const projects = JSON.parse(results[0].content!);
    const search = JSON.parse(results[1].content!);
    expect(results[1].details?.hide_after).toBe(!withProject);
    expect(results[1].details?.response_markdown).toContain('Запрос: \x60NPL-754\x60');
    expect(results[0].details?.response_markdown).toContain('<span style="color: green; font-weight: bold">' +
      (withProject ? '1' : '0') + '</span>');
    if (withProject) {
      expect(results[1].details?.response_markdown).toContain('edt-file://');
      expect(projects[0]).toMatchObject({ name: 'Demo', session_id: labels.get('S:test'), is_current: true });
      expect(search.results[0]).toMatchObject({ line_content: '// NPL-754 ' + marker, line_number: 2 });
    } else {
      expect(projects).toEqual([]);
      expect(search.results).toEqual([]);
    }
  }
  expect(round).toBe(4);
}

it.each([true, false])('compares serialized EDT transport requests, project=%s', p => replay(p, true));
it.each([true, false])('executes the NPL-754 tool round on real files, project=%s', p => replay(p, false));

it.each(['.', 'src/cf', 'cf', 'src'])('creates an independent workspace session before the XML project in %s', async dir => {
  await fs.mkdir(path.join(temp, dir), { recursive: true });
  await fs.writeFile(path.join(temp, dir, 'Configuration.xml'),
    '<MetaDataObject xmlns:v8="http://v8.1c.ru/8.1/data/core"><Configuration>' +
    '<InternalInfo><Vendor>PRIVATE</Vendor></InternalInfo><Properties><Name>Test</Name><Version>1.2</Version>' +
    '<Comment>Demo &lt;1&gt;</Comment><ScriptVariant>Russian</ScriptVariant><Vendor>A &amp; B</Vendor>' +
    '<BriefInformation><v8:item><v8:lang>ru</v8:lang><v8:content>Стенд</v8:content></v8:item></BriefInformation>' +
    '<CompatibilityMode>Version8_3_27</CompatibilityMode></Properties>' +
    '<ChildObjects><Comment>PRIVATE</Comment></ChildObjects></Configuration></MetaDataObject>');
  const requests: Wire[] = [];
  const workspace = { name: 'Sandbox', path: temp + '.code-workspace' };
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    getProject: () => ({ name: 'Demo', root: temp }), getWorkspace: () => workspace,
    fetchImpl: async (input, init) => {
      const r = serialized(input, init);
      requests.push(r);
      return Response.json(r.url.endsWith('/create_session')
        ? { session_id: requests.length === 1 ? 'workspace-only' : 'project-only' }
        : { folders: [], conversations: [] });
    },
  });
  const view = provider.createTalksView({ refresh: vi.fn(), children: vi.fn() });
  try {
    await view.list(10);
    await view.list(10);
    const sessions = requests.filter(r => r.url.endsWith('/create_session'));
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toBe(requests[0]);
    expect(requests[1].url).toBe('https://example.test/api/v1/info');
    const expected = structuredClone(sessions[1]);
    const b = expected.body as { user_parameters: { configuration_parameters?: unknown }; project_parameters?: unknown };
    const parameters = {
      name: 'Demo', type: 'Configuration', script_language: 'Russian', version: '1.2', vendor: 'A & B',
      compatibility: '8.3.27', comment: 'Demo <1>', brief_information: { ru: 'Стенд' },
    };
    expect(b.user_parameters.configuration_parameters).toEqual(parameters);
    const [project] = await describeProject(temp, provider.talksIdentity);
    expect(JSON.stringify(project.details)).toBe(JSON.stringify({ '1C project details': parameters }));
    expect(b.project_parameters).toEqual({ uuid: expect.any(String), configuration_name: 'Demo',
      configuration_version: '1.2', compatibilityMode: '8.3.27' });
    delete b.project_parameters;
    delete b.user_parameters.configuration_parameters;
    expect(sessions[0]).toEqual(expected);
    expect(sessions[0].body).toMatchObject({ workspace_parameters: { ...workspace, uuid: expect.any(String) } });
    expect(requests.some(r => r.headers['session-id'] === 'workspace-only')).toBe(false);
    expect(requests.at(-1)?.headers['session-id']).toBe('project-only');
  } finally { view.close(); }
});

it('reloads folders on the session event and keeps the session for later history refreshes', async () => {
  const log: string[] = [];
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    getProject: () => ({ name: 'Demo', root: temp }),
    fetchImpl: async (input, init) => {
      const url = String(input);
      const id = new Headers(init?.headers).get('Session-Id');
      if (url.endsWith('/create_session')) {
        log.push('session');
        return Response.json({ session_id: 'test' });
      }
      if (url.endsWith('/folders')) {
        log.push('folders/' + id);
        if (!id) return new Response('', { status: 503 });
        return Response.json({ folders: [{ uuid: 'f', title: 'Проект' }], chats: [] });
      }
      log.push('list/' + id);
      return Response.json({ conversations: [{ uuid: 'chat', parent_uuid: 'f' }] });
    },
  });
  for (let n = 0; n < 2; n++) {
    expect(await provider.listChatApiConversations()).toMatchObject([{ uuid: 'chat', folder_title: 'Проект' }]);
  }
  expect(log).toEqual(['session', 'list/', 'folders/', 'folders/test', 'list/test', 'folders/test']);
});

it('stops the startup sequence if cancelled while loading the first folders', async () => {
  const cancel = new AbortController();
  const folders: (string | null)[] = [];
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    getProject: () => ({ name: 'Demo', root: temp }),
    fetchImpl: async (input, init) => {
      if (String(input).endsWith('/create_session')) return Response.json({ session_id: 'test' });
      if (String(input).endsWith('/folders')) {
        folders.push(new Headers(init?.headers).get('Session-Id'));
        cancel.abort();
        throw cancel.signal.reason;
      }
      return Response.json({ conversations: [] });
    },
  });
  await expect(provider.listChatApiConversations(100, 0, cancel.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(folders).toEqual(['']);
});

it('creates independent project sessions, preserves a loaded chat and never falls back on error', async () => {
  let root = path.join(temp, 'A'), token = 'TEST-ONLY';
  const sessionIds: string[] = [], projects: string[] = [], clients = new Set<string>();
  const calls: string[] = [];
  const dir = path.join(root, 'src/Configuration');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'Configuration.mdo'),
    '<configuration><name>A</name><version>2.1</version><scriptVariant>Russian</scriptVariant></configuration>');
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => token, getApiMode: () => 'auto',
    getProject: () => root ? { root, name: path.basename(root) } : undefined,
    fetchImpl: async (input, init) => {
      const url = new URL(String(input)).pathname;
      calls.push(url);
      const h = init!.headers as Record<string, string>;
      expect(h.Authorization === token).toBe(true);
      if (url.endsWith('/create_session')) {
        clients.add(h['Unique-Id']);
        const body = JSON.parse(String(init!.body));
        if (!projects.length) {
          expect(body.project_parameters).toMatchObject({ configuration_name: 'A', configuration_version: '2.1' });
          expect(body.user_parameters.configuration_parameters).toEqual({
            type: 'Configuration', name: 'A', version: '2.1', script_language: 'Russian',
          });
        }
        projects.push(body.project_parameters.uuid);
        return Response.json({ session_id: 'S' + projects.length });
      }
      if (!url.endsWith('user_parameters')) sessionIds.push(h['Session-Id']);
      if (url.endsWith('/broken')) return new Response('', { status: 404 });
      return Response.json({ uuid: 'dialog', messages: [] });
    },
  });
  await Promise.all([provider.getConversation('dialog'), provider.getConversation('dialog')]);
  root = path.join(temp, 'B');
  await provider.getConversation('dialog');
  token = 'ANOTHER-TEST';
  await provider.getConversation('dialog');
  root = '';
  await expect(provider.getConversation('broken')).rejects.toMatchObject({ statusCode: 404 });
  expect(sessionIds).toEqual(['S1', 'S1', 'S2', 'S3', '']);
  expect(clients.size).toBe(1);
  expect(projects[0]).not.toBe(projects[1]);
  expect(projects[1]).toBe(projects[2]);
  expect(calls.every(url => url === '/api/v1/create_session' || url.startsWith('/chat_api/v1/conversations/'))).toBe(true);
  expect(calls.filter(url => url.endsWith('/broken'))).toHaveLength(1);
});

it('serializes the three WORKMATE levels and the parent folder only at creation', async () => {
  const root = path.join(temp, 'Demo'), component = path.join(root, 'One');
  async function write(folder: string, text: string) {
    const file = path.join(folder, '.workmate', 'WORKMATE.md');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '# Правила работы с 1С:Напарником\n\n' + text);
    return { path: file, content: text };
  }
  const common_rules = await write(settings.home, 'Общие');
  const workspace_rules = await write(root, 'Рабочие');
  const One = await write(component, 'Проект');
  const rules = await talksRules(await loadWorkmateRules(root), root, component);
  const bodies: unknown[] = [];
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    fetchImpl: async (input, init) => {
      bodies.push(JSON.parse(String(init!.body)));
      return String(input).endsWith('/messages') ? new Response(
        'data: {"uuid":"a","role":"assistant","finished":true,"content":{"content":"done"}}\n\n'
      ) : Response.json({ uuid: 'chat' });
    },
  });
  await provider.createConversation({ parent_uuid: 'folder', user_instruct: rules, title_mode: 'manual' });
  for await (const _ of provider.streamMessage('chat', {
    role: 'user', parent_uuid: null, content: 'Пример', mode: 'plan', code: [{ content: 'x', path: 'm.bsl' }],
    attachments: [{uuid: 'file'}], send_method: 'command', command_name: 'test', command_args: '',
    plan_file_exists: false, plan_file_path: 'test.md',
  })) { /* drain */ }
  expect(bodies).toEqual([
    { parent_uuid: 'folder', user_instruct: { common_rules, workspace_rules, projects_rules: { One } },
      is_chat: true, programming_language: '', ui_language: 'russian', skill_name: 'custom', title_mode: 'manual' },
    { role: 'user', parent_uuid: null, content: {
      content: { instruction: 'Пример', code: [{ content: 'x', path: 'm.bsl' }] }, tools: [],
      attachments: [{ uuid: 'file' }], mode: 'plan', plan_view: 'chat', auto_memory_enabled: true,
      send_method: 'command', command_name: 'test', command_args: '', plan_file_path: 'test.md', plan_file_exists: false,
    } },
  ]);
});

it('compares startup, reopening a branch, plan, attachments, regenerate and a command with EDT fetch', async () => {
  // This transport fixture uses 'chosen' as the outgoing parent with tools disabled.
  // reference/branch.json covers the opposite sibling order with the full web client.
  settings.enabled = false;
  const requests: Wire[] = [];
  let turn = 0;
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'auto',
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/attachments')) return Response.json({ uuid: 'note', status: 'ready' });
      requests.push({ url, method: init!.method!, headers: init!.headers as Record<string, string>,
        ...(init?.body && { body: JSON.parse(String(init.body)) }) });
      if (url.endsWith('/messages')) {
        const body = JSON.parse(String(init?.body));
        const parent = body.regenerate ? body.parent_uuid : 'u' + (turn + 1);
        const packets = [
          ...body.regenerate ? [] : [{ role: 'user', uuid: parent, parent_uuid: body.parent_uuid, finished: true }],
          { role: 'assistant', uuid: 'a' + ++turn, parent_uuid: parent, finished: true, content: { content: 'Ок' } },
        ];
        return new Response(packets.map(p => 'data: ' + JSON.stringify(p) + '\n\n').join(''));
      }
      if (url.endsWith('/chat')) return Response.json({
        uuid: 'chat', current_branch_uuid: 'chosen', title: 'NPL',
        messages: [
          { role: 'user', uuid: 'first', parent_uuid: null, content: 'Первое' },
          { role: 'assistant', uuid: 'other', parent_uuid: 'first', content: { content: 'Соседняя ветка' } },
          { role: 'assistant', uuid: 'chosen', parent_uuid: 'first', content: { content: 'Текущая ветка' } },
        ],
      });
      return Response.json({ conversations: [{ uuid: 'chat', title: 'NPL' }] });
    },
  });
  const chat = new ChatController(new ModelRouter(provider, new ThreadStore()),
    { hasToken: async () => true, onDidChangeToken: vi.fn() } as unknown as TokenManager,
    new ToolRegistry(), {} as DiffPreviewManager);
  let state!: ChatStateSnapshot;
  chat.attachWebview(msg => { if (msg.type === 'state') state = msg.state; });
  await chat.initialize();
  await chat.loadConversation('chat');
  chat.setWorkMode('plan');
  // Like the original UI, resolve the upload before sending the same file twice.
  await provider.uploadTalksAttachment('note.txt', new Blob(['Note']));
  expect(requests.pop()?.url).toBe('https://example.test/chat_api/v1/attachments/note');
  const note = { id: 'att', label: 'note', kind: 'file' as const, content: '', uuid: 'note' };
  await chat.handleWebviewMessage({ type: 'sendMessage', text: '  План  ', attachments: [
    { id: 'code', label: 'code', kind: 'selection', code: { path: 'Demo/m.bsl', content: 'A = 1;' }, content: 'other' },
    note, note,
  ] });
  await chat.regenerateMessage('a1');
  await chat.sendSkillPrompt({ prompt: 'Проверить', commandName: '/check', commandArgs: '', allowedTools: [] });
  await chat.handleWebviewMessage({ type: 'sendMessage', text: '', attachments: [note] });
  expect(state.error).toBeNull();
  expect(state.messages.map(m => m.id)).toEqual(['first', 'chosen', 'u1', 'a2', 'u3', 'a3', 'u4', 'a4']);
  chat.detachWebview();
  compare(requests, [...branchEmpty.boot, ...branchEmpty.startup, branch[2], branchEmpty.requests[1], ...branch.slice(3)]);
});

it('replays the six client calls observed in the EDT history of 28 December along one branch', async () => {
  const sequence = [['GetProjects', 'SearchText'], ['GetVisualContext', 'NavigationHistory'],
    ['GetProjects', 'GetVisualContext']];
  const requests: { role: string; parent_uuid: string | null; content: unknown }[] = [];
  const p = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    fetchImpl: async (url, init) => {
      if (!String(url).endsWith('/messages')) return Response.json({ uuid: 'c', title: 'NPL' });
      const request = JSON.parse(String(init!.body));
      const round = requests.length, turn = Math.floor(round / 2);
      requests.push(request);
      const calls = sequence[turn].map((name, i) => ({
        id: 'call' + (turn * 2 + i), function: { name, arguments: name === 'SearchText' ? '{"search_query":"NPL-754"}' : '{}' },
      }));
      return new Response([
        { uuid: 'e' + round, role: request.role, parent_uuid: request.parent_uuid, finished: true },
        { uuid: 'a' + round, parent_uuid: 'e' + round, role: 'assistant', finished: true,
          content: round % 2 ? { content: 'Готово.' } : { tool_calls: calls } },
      ].map(packet => 'data: ' + JSON.stringify(packet) + '\n\n').join(''));
    },
  });
  const registry = new ToolRegistry();
  const navTracker = new NavigationHistoryTracker();
  for (const tool of [...createWorkspaceTools(), ...createIdeTools(navTracker)]) registry.register(tool);
  const chat = new ChatController(new ModelRouter(p, new ThreadStore()),
    { hasToken: async () => true, onDidChangeToken: vi.fn() } as unknown as TokenManager,
    registry, {} as DiffPreviewManager, undefined, { navTracker });
  await chat.setToolApprovalMode('auto');
  for (const prompt of prompts) await chat.sendPromptFromCommand(prompt);
  expect(requests.map(r => r.parent_uuid)).toEqual([null, 'a0', 'a1', 'a2', 'a3', 'a4']);
  expect(requests.map(r => r.role)).toEqual(['user', 'tool', 'user', 'tool', 'user', 'tool']);
  const results = requests.filter(r => r.role === 'tool').flatMap(r => r.content as ToolContent[]);
  expect(results.map(r => r.tool_call_id)).toEqual(Array.from({length: 6}, (_, i) => 'call' + i));
  expect(results.every(r => r.status === 'ok')).toBe(true);
  expect(JSON.parse(results[0].content!)).toEqual([]);
  expect(JSON.parse(results[1].content!)).toMatchObject({ total_results: 0, results: [] });
  expect(JSON.parse(results[2].content!)).toHaveProperty('windows');
  expect(JSON.parse(results[3].content!)).toEqual({ entries: [], has_more: false });
});

it('tears down page requests on detach, token change and project switch, and scopes child lists to the parent', async () => {
  const log: (Wire & { signal: AbortSignal })[] = [];
  let key = '';
  let changed!: (ready: boolean) => Promise<void>;
  const tokens = {
    hasToken: async () => !!key,
    onDidChangeToken: (cb: typeof changed) => { changed = cb; },
  } as unknown as TokenManager;
  const provider = (name: string) => new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => key, getApiMode: () => 'chat_api',
    getProject: () => ({ name, root: temp, configuration: { name, type: 'Configuration' } }),
    fetchImpl: async (input, init) => {
      const r = serialized(input, init);
      log.push({ ...r, signal: init!.signal! });
      if (r.url.endsWith('/create_session')) return Response.json({ session_id: 'S:' + name });
      if (r.url.endsWith('/subagents')) {
        if ((r.body as { action: string }).action === 'pending') {
          return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(Error('closed'))));
        }
        return Response.json({ ok: true, data: { children: [{ uuid: 'child', status: 'running' }] } });
      }
      if (r.url.endsWith('/child')) return Response.json({
        uuid: 'child', parent_uuid: 'parent', is_subagent: true, messages: [],
      });
      return Response.json({ conversations: [], folders: [] });
    },
  });
  const router = new ModelRouter(provider('A'), new ThreadStore());
  const chat = new ChatController(router, tokens, new ToolRegistry(), {} as DiffPreviewManager);
  let state!: ChatStateSnapshot;
  chat.attachWebview(msg => { if (msg.type === 'state') state = msg.state; });
  await chat.initialize();
  expect(log).toEqual([]);
  key = 'first';
  await changed(true);
  await chat.loadConversation('child');
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(state.activeSubagents).toBe(1);
  expect(log.find(r => (r.body as { action?: string })?.action === 'list_children')).toMatchObject({
    headers: { authorization: key, 'session-id': 'S:A' }, body: { action: 'list_children', parent_uuid: 'parent' },
  });
  expect(router.temporary().talksView).toBeUndefined();
  const first = router.talksView!;
  await chat.changeModel(provider('B'), new ThreadStore());
  await vi.waitFor(() => expect(log.some(r => r.headers['session-id'] === 'S:B' && r.url.endsWith('/folders'))).toBe(true));
  expect(first.signal.aborted).toBe(true);
  expect(state.activeSubagents).toBe(0);
  expect(log.filter(r => r.url.endsWith('/info'))).toHaveLength(1);
  expect(log.filter(r => r.url.includes('year-review'))).toHaveLength(1);
  const start = log.map(r => r.url.endsWith('/create_session')).lastIndexOf(true);
  expect(log.slice(start + 1).map(r => r.headers['session-id'])).toEqual(['S:B', 'S:B']);
  const second = router.talksView!;
  second.agents.nudge();
  await vi.waitFor(() => expect(log.at(-1)?.url).toMatch(/subagents$/));
  const pending = log.find(r => r.headers['session-id'] === 'S:B' && r.url.endsWith('/subagents'))!;
  key = 'second';
  const checkpoint = log.length;
  await changed(true);
  expect(second.signal.aborted).toBe(true);
  expect(pending.signal.aborted).toBe(true);
  expect(log.slice(checkpoint).every(r => r.headers.authorization !== 'first')).toBe(true);
  expect(log.filter(r => r.url.includes('year-review')).map(r => r.headers.authorization)).toEqual(['first', 'second']);
  const third = router.talksView!;
  key = '';
  await changed(false);
  expect(third.signal.aborted).toBe(true);
  expect(router.talksView).toBeUndefined();
  key = 'last';
  await changed(true);
  const last = router.talksView!;
  chat.detachWebview();
  expect(last.signal.aborted).toBe(true);
  expect(router.talksView).toBeUndefined();
  router.stop();
});

it('shows delayed attachment names on the current branch only, and keeps feedback and token usage on reopen', async () => {
  const requests: Wire[] = [];
  let resolveAttachment!: (value: Response) => void;
  const waiting = new Promise<Response>(resolve => { resolveAttachment = resolve; });
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    fetchImpl: async (url, init) => {
      const r = serialized(url, init);
      requests.push(r);
      if (r.url.endsWith('/chat')) return Response.json({
        uuid: 'chat', title: 'Тест', context_tokens: { token_count: 7, max_context_length: 100 },
        messages: [{ role: 'user', uuid: 'first', parent_uuid: null,
          content: { content: { instruction: 'Что в отчёте?' }, attachments: [{ uuid: 'note' }, { uuid: '../secret' }] } }],
      });
      if (r.url.endsWith('/attachments/note')) return waiting;
      if (r.url.endsWith('/messages')) return new Response([
        { role: 'user', uuid: 'second', parent_uuid: 'first', finished: true },
        { role: 'assistant', uuid: 'answer', parent_uuid: 'second', finished: true,
          content: { content: 'Готово' }, usage: { total_tokens: 45 } },
      ].map(p => 'data: ' + JSON.stringify(p) + '\n\n').join(''));
      return Response.json({ conversations: [], folders: [] });
    },
  });
  const store = new ThreadStore();
  const router = new ModelRouter(provider, store);
  const chat = new ChatController(router,
    { hasToken: async () => true, onDidChangeToken: vi.fn() } as unknown as TokenManager,
    new ToolRegistry(), {} as DiffPreviewManager);
  let state!: ChatStateSnapshot;
  chat.attachWebview(msg => { if (msg.type === 'state') state = msg.state; });
  try {
    await chat.initialize();
    await chat.loadConversation('chat');
    expect(state.messages[0].content).toBe('Что в отчёте?');
    chat.startNewConversation();
    resolveAttachment(Response.json({ filename: 'report.txt', status: 'ready', details: { preview: 'PRIVATE' } }));
    await new Promise(resolve => setImmediate(resolve));
    expect(state.messages).toEqual([]);
    await chat.loadConversation('chat');
    expect(state.messages[0].content).toBe('[report.txt]\n\nЧто в отчёте?');
    await chat.handleWebviewMessage({ type: 'sendMessage', text: 'Продолжи', attachments: [] });
    await chat.likeMessage('answer', 1);
    chat.startNewConversation();
    await chat.loadConversation('chat');
    expect(state.messages.at(-1)).toMatchObject({ content: 'Готово', like: true });
    expect((await store.get('chat'))?.context_tokens?.token_count).toBe(45);
    expect(requests.filter(r => r.url.endsWith('/chat'))).toHaveLength(1);
    expect(requests.filter(r => r.url.includes('/attachments/'))).toHaveLength(1);
    expect(JSON.stringify(requests)).not.toMatch(/secret|report\.txt|PRIVATE/);
  } finally { chat.detachWebview(); router.stop(); }
});

it('retries a failed history GET manually and cancels the scheduled retry without sending a user message', async () => {
  const requests: Wire[] = [];
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    fetchImpl: async (url, init) => {
      const r = serialized(url, init);
      if (r.url.endsWith('/chat') || r.url.endsWith('/messages')) {
        requests.push(r);
        if (requests.length === 1) return Response.json({ error_type: 'access_denied' }, { status: 403 });
        return Response.json({ uuid: 'chat', messages: [] });
      }
      return Response.json({ conversations: [], folders: [] });
    },
  });
  const router = new ModelRouter(provider, new ThreadStore());
  const chat = new ChatController(router,
    { hasToken: async () => true, onDidChangeToken: vi.fn() } as unknown as TokenManager,
    new ToolRegistry(), {} as DiffPreviewManager);
  let state!: ChatStateSnapshot;
  chat.attachWebview(msg => { if (msg.type === 'state') state = msg.state; });
  vi.useFakeTimers();
  try {
    await chat.initialize();
    const original = chat.loadConversation('chat');
    await vi.advanceTimersByTimeAsync(0);
    expect(state.canRetryError).toBe(true);
    await chat.handleWebviewMessage({ type: 'retryLastMessage' });
    await original;
    await vi.advanceTimersByTimeAsync(40000);
    expect(state.error).toBeNull();
    expect(state.canRetryError).toBe(false);
    expect(requests.map(r => r.method)).toEqual(['GET', 'GET']);
  } finally {
    chat.detachWebview();
    router.stop();
    vi.useRealTimers();
  }
});
