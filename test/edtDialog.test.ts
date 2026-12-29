import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { edtRegistry, edtResult } from '../src/tools/edtTools';
import { EdtDialogs, type DialogContext } from '../src/tools/edtDialog';
import { assertExternal, pageContent, pageUrl } from '../src/tools/edtExternal';
import { SkillRegistry } from '../src/skills/skillRegistry';
import { ToolRegistry } from '../src/tools/registry';
import * as enterprise from '../src/project/enterprise';
import * as updates from '../src/project/updateInfobase';
import type { Binding } from '../src/project/model';
import { Declined, type ProjectStateService } from '../src/project/service';
import { createOneCTools } from '../src/tools/oneCTools';
import { createWorkspaceTools } from '../src/tools/workspaceTools';
import { talksMessage } from '../src/api/talks';
import webResults from './fixtures/edt-chat/reference/web-results.json';

const host = vi.hoisted(() => ({
  root: '', editor: '', approve: vi.fn(), update: vi.fn(), add: vi.fn(), remove: vi.fn(), points: [] as unknown[],
  requests: vi.fn(), active: false, dns: vi.fn(), get: vi.fn(),
}));
vi.mock('node:dns/promises', () => ({ lookup: host.dns }));
vi.mock('node:https', async original => ({ ...await original<typeof import('node:https')>(), get: host.get }));
vi.mock('vscode', () => {
  const file = (fsPath: string) => ({ scheme: 'file', fsPath, toString: () => fsPath });
  return {
    workspace: {
      get workspaceFolders() { return [{ name: 'Demo', uri: file(host.root) }]; },
      getConfiguration: () => ({ get: () => [] }), updateWorkspaceFolders: host.update,
      isTrusted: true, textDocuments: [],
    },
    Uri: { file },
    commands: { getCommands: async () => ['editor.action.formatDocument'], executeCommand: vi.fn() },
    languages: { getLanguages: async () => [] },
    window: { showWarningMessage: host.approve,
      get activeTextEditor() { return host.editor ? { document: { uri: file(host.editor) } } : undefined; } },
    Position: class { constructor(public line: number, public character: number) {} },
    Location: class { range; constructor(public uri: unknown, start: unknown) { this.range = { start }; } },
    SourceBreakpoint: class { enabled = true; constructor(public location: unknown) {} },
    debug: { get breakpoints() { return host.points; }, addBreakpoints: host.add, removeBreakpoints: host.remove,
      get activeDebugSession() { return host.active ? session : undefined; } },
  };
});
const session = { type: 'bsl', name: 'BSL', customRequest: host.requests,
  get workspaceFolder() { return { uri: { scheme: 'file', fsPath: host.root } }; } };
let base: ToolRegistry, registry: ToolRegistry, dialog: DialogContext, skills: SkillRegistry;
let mode: 'plan' | 'build', permit: boolean;
const store = new EdtDialogs();
const bsl = 'Процедура Первый()\n  Второй();\nКонецПроцедуры\nПроцедура Второй()\n  Первый();\nКонецПроцедуры\n';

beforeEach(async () => {
  vi.clearAllMocks();
  // Windows runners can expose TEMP through an 8.3 alias. Bind the actual directory.
  host.root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'kent-dialog-'));
  host.points = [];
  host.active = false;
  host.editor = '';
  host.approve.mockResolvedValue('Разрешить');
  host.update.mockReturnValue(true);
  mode = 'build';
  permit = true;
  await fs.writeFile(path.join(host.root, 'Example.bsl'), bsl);
  await fs.writeFile(path.join(host.root, '.project'), '<projectDescription><name>Demo</name></projectDescription>');
  base = new ToolRegistry();
  for (const t of [...createWorkspaceTools(), ...createOneCTools()]) base.register(t);
  dialog = { state: store.get('chat', host.root), mode: () => mode, permitNested: () => permit, permitExternal: () => permit };
  skills = new SkillRegistry(path.resolve('media/skills'));
  registry = await edtRegistry(base, { root: host.root, dialog, skillRegistry: skills });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  store.clear();
  await fs.rm(host.root, { recursive: true, force: true });
});

async function run(name: string, args: Record<string, unknown> = {}, id = 'call') {
  const raw = JSON.stringify(args);
  const call = { id, function: { name, arguments: raw } };
  const { toolContent, meta } = await registry.executeToolCallWithMeta(call, { workspaceRoot: host.root, autoApprove: true });
  return edtResult(name, toolContent, 3, raw, 'ru', meta);
}
async function json(name: string, args: Record<string, unknown> = {}) {
  const result = await run(name, args);
  expect(result.status, result.content ?? '').toBe('ok');
  return JSON.parse(result.content!);
}

it('matches original Skill and NoCall results on the tool POST and keeps the command palette separate', async () => {
  expect((await skills.listSkills()).some(s => s.id === 'git-commit')).toBe(true);
  expect((await skills.listEdtSkills()).map(s => s.id)).toEqual(['element', 'explain', 'review', 'docstring']);
  const builtin = (await run('Skill', { name: 'review' })).content!;
  expect(builtin).toContain('Ревью кода');
  expect(builtin).toContain('[Skill path: ' + path.resolve('media/edt/skills/review') + ']');
  const dir = path.join(host.root, 'common', 'review');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'SKILL.md'), '---\nname: BSL Review\n---\nRead the file.');
  registry = await edtRegistry(base, { root: host.root, dialog, skillRegistry: new SkillRegistry('', path.dirname(dir)) });
  const skill = await run('Skill', { name: 'review' }, 'call1');
  expect(skill.content).toContain(dir);
  skill.content = skill.content!.replace(dir, 'C:/Home/.workmate/skills/review');
  const message = talksMessage({ role: 'tool', parent_uuid: 'a1', content: [skill, await run('NoCall', {}, 'call2')] });
  expect(message.content).toEqual(webResults.slice(0, 2));
  expect((await run('NoCall', { command: 'x' })).status).toBe('error');
});

it('keeps both copies of a scoped skill and prefers the workspace copy for a short id', async () => {
  const dir = path.join(host.root, '.workmate/skills/review');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'SKILL.md'), '---\nname: review\ndisplay_name: Review here\n---\nMy local rules.');
  registry = await edtRegistry(base, { root: host.root, dialog, skillRegistry: skills });
  expect(registry.get('Skill')!.definition.description).toContain('review-workspace\x60 — Review here [workspace]');
  expect((await run('Skill', { name: 'review' })).content).toContain('My local rules.');
  expect((await run('Skill', { name: 'review-common' })).content).not.toContain('My local rules.');
});

it('isolates the four plan actions per conversation, rejects paths and never writes files', async () => {
  expect((await run('WritePlanFile', { content: 'Step' })).status).toBe('error');
  mode = 'plan';
  expect((await run('WritePlanFile', { path: '../bad', content: 'Step' })).status).toBe('error');
  expect((await run('WritePlanFile', { content: 'Step' })).status).toBe('ok');
  expect((await run('WritePlanFile', { content: 'Replace' })).status).toBe('error');
  expect((await run('EditPlanFile', { old_content: 'Step', new_content: 'Next' })).status).toBe('ok');
  expect((await run('ReadPlanFile')).plain_content).toContain('1:Next');
  expect(store.get('other', host.root).plan.text).toBeUndefined();
  expect(store.get('chat', 'other').plan.text).toBeUndefined();
  expect(await run('DeletePlanFile')).toMatchObject({ status: 'error', content: expect.stringContaining('was not deleted') });
  expect(dialog.state.plan.text).toBe('Next');
  registry = await edtRegistry(base, { root: host.root, dialog: { ...dialog, instruction: 'Удали файл плана' } });
  expect((await run('DeletePlanFile')).status).toBe('ok');
  expect((await run('ReadPlanFile')).status).toBe('error');
  expect(await fs.readdir(host.root)).toEqual(['.project', 'Example.bsl']);
});

it('preserves CRLF in a private plan and keeps invalid edits from changing it', async () => {
  mode = 'plan';
  const content = 'Один\r\nДва\r\nТри\r\n';
  expect((await run('WritePlanFile', { content })).status).toBe('ok');
  for (const args of [
    { old_content: content, new_content: 'всё' },
    { old_content: 'Один', new_content: '      1:Раз' },
    { old_content: 'Два', new_content: 'шаг', path: 'somewhere' },
    { old_content: 'Три', new_content: 'x'.repeat(256 * 1024) },
  ]) {
    expect((await run('EditPlanFile', args)).status).toBe('error');
    expect(dialog.state.plan.text).toBe(content);
  }
  expect((await run('EditPlanFile', { old_content: '      2:Два\n      3:Три', new_content: 'B\nC' })).status).toBe('ok');
  expect(dialog.state.plan.text).toBe('Один\r\nB\r\nC\r\n');
});

it('runs JS and TS only in QuickJS, awaits reads and rejects recursion, hidden tools and denied calls', async () => {
  const result = await run('Code', {
    language: 'ts', code: `
      const files: string[] = (await tools.Glob({pattern:'*.bsl'})).items.map((i:any)=>i.path);
      const text = await Promise.all(files.map(path=>tools.Read.raw({path})));
      console.log(files.length);
      return [text[0].includes('Второй'), typeof process, typeof require, typeof fetch, listTools().includes('Code'),
        describeTool('Read').parameters.type, (await tools.safe('Execute',{})).kind];`,
  });
  expect(result.status).toBe('ok');
  expect(result.content).toEqual('[true,"undefined","undefined","undefined",false,"object","unknown_tool"]\n\n[console]\nlog: 1');
  expect(result.details).toMatchObject({ language: 'ts', code_mode: true, console: [{ level: 'log', text: '1' }],
    stats: { tool_calls: 2, return_chars: result.content!.length }, tool_calls: [
      { name: 'Glob', decision: 'allow', status: 'ok' }, { name: 'Read', decision: 'allow', status: 'ok' },
    ] });
  permit = false;
  expect(await json('Code', { code: 'return await tools.safe("GetProjects",{});' })).toEqual({
    ok: false, tool: 'GetProjects', call: 1, kind: 'permission_required',
    message: 'Tool "GetProjects" requires confirmation in the current mode; code mode cannot show a prompt. Call it directly instead.',
  });
  permit = true;
  registry = await edtRegistry(base, { root: host.root, dialog }, new Set(['code']));
  expect(await json('Code', { code: 'return [listTools(),(await tools.safe("Read",{})).kind]' }))
    .toEqual([[], 'unknown_tool']);
  expect(host.approve).not.toHaveBeenCalled();
});

it.each([
  ['throw Error("Boom");', 'exception', 'Snippet failed: Boom\nat <anonymous> (code-mode.js:5:12)\n' +
    '    at <anonymous> (code-mode.js:6:23)\n    at <eval> (code-mode.js:14:15)'],
  ['const bad;', 'syntax', JSON.stringify({ name: 'SyntaxError', message: 'missing initializer for const variable',
    stack: '    at code-mode.js:5:10\n', fileName: 'code-mode.js', lineNumber: 5 })],
  ['const x={}; x.x=x; return x;', 'serialization', 'Result is not JSON-serializable: TypeError: circular reference'],
])('returns the worker diagnostic for %s', async (code, kind, message) => {
  expect(await run('Code', { code })).toMatchObject({ status: 'error', content: message,
    details: { error: { kind, message }, stats: { return_chars: message.length }, truncated: false } });
});

it('applies the worker output limit after serializing the clipped return value', async () => {
  const result = await run('Code', { code: 'return "s".repeat(8010);' });
  expect(result.status).toBe('ok');
  expect(result.content).toBe(JSON.stringify('"' + 's'.repeat(7999)).slice(0, 8000) + '\n…[output truncated]');
  expect(result.details).toMatchObject({ truncated: true, stats: { return_chars: 8020 } });
});

it('intersects the conversation tool list with local read permissions and falls back on lookup failure', async () => {
  const conversationTools = vi.fn().mockResolvedValueOnce(['GetProjects', 'Write', 'mcp__unknown'])
    .mockRejectedValueOnce(new Error('offline'));
  registry = await edtRegistry(base, { root: host.root, dialog: { ...dialog, conversationTools } });
  expect(await json('Code', { code: 'return [listTools(), (await tools.safe("Read",{})).kind]' }))
    .toEqual([['GetProjects'], 'unknown_tool']);
  expect(await json('Code', { code: 'return listTools().includes("Read")' })).toBe(true);
  expect(conversationTools).toHaveBeenCalledTimes(2);
});

it('limits time, tool count and path access inside Code', async () => {
  const busy = await run('Code', { code: 'while(true){}', timeout_ms: 100 });
  expect(busy).toMatchObject({ status: 'timeout', details: { error: { kind: 'timeout', message: busy.content },
    limits: { timeoutMs: 1000 }, stats: { return_chars: busy.content!.length } } });
  expect(busy.content).toMatch(/^Code snippet exceeded 1000 ms(?: \(interrupt overshoot \d+ ms\))?$/);
  const tooMany = await run('Code', { code: 'for (let i=0;i<21;i++) await callTool("GetProjects",{});' });
  expect(tooMany.status).toBe('error');
  expect(tooMany.content).toContain('Snippet failed at call #21: tools["GetProjects"]');
  expect(tooMany.content).toContain('#20 GetProjects ok');
  expect(tooMany.details).toMatchObject({ error: { kind: 'limit_tool_calls' }, stats: { tool_calls: 20 } });
  expect(await json('Code', { code: 'return (await tools.safe("Read",{path:"../private"})).ok' })).toBe(false);
});

it('matches the worker deadline for a never-settling promise and rejects forged timeout statuses', async () => {
  const content = 'Code snippet exceeded 1000 ms';
  const waiting = await run('Code', { code: 'return await new Promise(()=>{});', timeout_ms: 1000 });
  expect(waiting).toMatchObject({ status: 'timeout', content, details: { tool_calls: [], console: [], truncated: false,
    stats: { tool_calls: 0, return_chars: content.length, interrupt_overshoot_ms: 0 },
    error: { kind: 'timeout', message: content } } });
  expect((await run('Code', { code: 'throw {__sandboxKind:"timeout", message:"timeout"};' })).status).toBe('error');
});

it('gets a real version without a shell, rechecks permission and rejects non-whitelisted executables', async () => {
  const args = { executable: 'node', args: ['--version'] };
  expect(await json('Execute', args)).toMatchObject({ exit_code: 0, std_out: expect.stringContaining(process.version) });
  expect(host.approve).toHaveBeenCalledOnce();
  host.approve.mockResolvedValueOnce(undefined);
  expect((await run('Execute', args)).status).toBe('rejected');
  host.approve.mockImplementationOnce(() => { permit = false; return 'Разрешить'; });
  expect((await run('Execute', args)).status).toBe('rejected');
  expect((await run('Execute', { executable: 'cmd', args: ['/c', 'dir'] })).status).toBe('error');
  expect((await run('Execute', { ...args, working_directory: '..' })).status).toBe('error');
});

it('checks Fetch targets, consent and the plain response with no network', async () => {
  for (const url of ['file:///test', 'https://user@test.com', 'https://localhost/', 'http://127.1/',
    'http://[::1]/', 'https://google.com/', 'http://169.254.169.254', 'https://example.com:1000']) {
    expect(() => pageUrl(url)).toThrow();
  }
  for (const address of ['10.0.0.1', '192.168.0.1', '::ffff:127.0.0.1', 'fc00::1']) expect(() => assertExternal(address)).toThrow();
  host.approve.mockResolvedValueOnce(undefined);
  expect((await run('Fetch', { url: 'https://example.test/page' })).status).toBe('rejected');
  const data = pageContent({ max_length: 4 }, 'https://example.test/', 404, 'text/html', Buffer.from('<b>Demo</b>'));
  expect(data).toMatchObject({ content: '**De', next_index: 4, truncated: true, error: expect.stringContaining('404') });
  const result = edtResult('Fetch', { tool_call_id: 'call', status: 'ok', content: JSON.stringify(data) }, 4);
  expect(result.plain_content).toContain('next_index: 4\ntruncated: true');
  expect(result.plain_content).toContain('---\n**De');
});

it('scans and imports real Eclipse descriptors under the selected root without touching project sources', async () => {
  const child = path.join(host.root, 'Child');
  await fs.mkdir(child);
  await fs.writeFile(path.join(child, '.project'), '<projectDescription><name>Child</name></projectDescription>');
  expect((await json('Glob', { pattern: '**/.project' })).items).toHaveLength(2);
  const scan = await json('ImportProjects', { operation: 'scan' });
  expect(scan.projects.map((p: { name: string }) => p.name)).toEqual(['Demo', 'Child']);
  expect(host.update).not.toHaveBeenCalled();
  expect((await json('ImportProjects', { path: child })).imported_count).toBe(1);
  expect(host.update).toHaveBeenCalledWith(1, 0, expect.objectContaining({ name: 'Child' }));
  expect((await run('ImportProjects', { path: '..' })).status).toBe('error');
  expect((await run('ImportProjects', { operation: 'remove', delete_contents: true, projects: ['Child'] })).status).toBe('error');
  expect(await fs.readFile(path.join(child, '.project'), 'utf8')).toContain('Child');
});

it('limits infobase creation to the current project and never exposes existing connection details', async () => {
  const create = vi.fn();
  const bindings: import('../src/project/model').Binding[] = [];
  dialog.infobases = { bindings: () => bindings, create };
  registry = await edtRegistry(base, { root: host.root, dialog });
  const command = 'createInfobase';
  const projectName = 'Demo';
  expect(await json('1c_debug', { command, params: { projectName: 'Other' } })).toEqual({
    success: false, error: 'Project not found or not open: Other',
  });
  expect(await json('1c_debug', { command, params: { projectName } })).toMatchObject({
    success: false, error: expect.stringContaining('listRuntimes'),
  });
  bindings.push({ id: 'id', label: 'Занято', type: 'server', mode: 'read', provider: 'designer',
    role: 'production', address: 'secret-address', user: 'secret-user' });
  expect(await json('1c_debug', { command, params: JSON.stringify({ params: { projectName } }) }))
    .toMatchObject({ success: false, applicationId: 'id' });
  expect((await json('1c_debug', { command: 'listApplications' })).applications).toEqual([
    { applicationId: 'id', name: 'Занято', project: projectName, updateState: 'UNKNOWN' },
  ]);
  expect((await json('1c_debug', { command: 'listApplications', params: { projectName: 'Other' } })).count).toBe(0);
  expect(create).not.toHaveBeenCalled();
  expect(host.approve).not.toHaveBeenCalled();
  expect(host.requests).not.toHaveBeenCalled();
});

it('creates an explicitly named XML stand beside a binding without passing private or model-supplied paths', async () => {
  const existing: Binding = { id: 'prior', label: 'Тест', type: 'file', provider: 'designer', role: 'test',
    mode: 'strict', address: 'private-address' };
  const create = vi.fn(async () => ({ ...existing, address: 'fresh-test-directory', id: 'fresh' }));
  dialog.infobases = { bindings: () => [existing], create };
  registry = await edtRegistry(base, { root: host.root, dialog });
  const command = 'createInfobase';
  const params = { projectName: 'Demo', platformVersion: '8.3.27', infobaseName: 'тест' };
  expect(await json('1c_debug', { command, params })).toMatchObject({ success: false, applicationId: 'prior' });
  expect(create).not.toHaveBeenCalled();
  const result = await json('1c_debug', { command, params: { ...params, infobaseName: 'VA',
    copyFromId: 'prior', address: 'other', working_directory: '..' } });
  expect(result).toMatchObject({ success: true, applicationId: 'fresh', updateState: 'UPDATED' });
  expect(JSON.stringify(result)).not.toContain(existing.address);
  expect(create).toHaveBeenCalledWith(host.root, { platformVersion: '8.3.27', infobaseName: 'VA', loadConfiguration: true },
    expect.any(Function), expect.any(AbortSignal), expect.any(Function));
});

async function application() {
  const binding: Binding = { id: 'db', label: 'Тест', role: 'test', type: 'file', provider: 'designer',
    mode: 'strict', address: path.join(host.root, 'db'), exe: path.join(host.root, 'bin', '1cv8.exe') };
  await fs.mkdir(binding.address);
  await fs.writeFile(path.join(binding.address, '1Cv8.1CD'), '1CDBMSV8');
  const valid = vi.fn(() => true);
  const state = { phase: 'ready', changes: [], dirty: [], local: { root: {} }, probe: { pending: false } };
  const refresh = vi.fn(async () => state);
  const service = { refresh, state, session: { binding, component: {}, valid, dirty: () => [] } } as unknown as ProjectStateService;
  dialog.infobases = { bindings: () => [binding], active: () => binding.id, create: vi.fn(),
    current: () => service, resolve: async () => ({ service, valid }) };
  const launch = vi.spyOn(enterprise, 'runEnterprise').mockResolvedValue(12345);
  const update = vi.spyOn(updates, 'updateInfobase').mockResolvedValue();
  return { binding, launch, update, valid, state, refresh, service };
}
const runParams = { projectName: 'Demo', applicationId: 'db', mode: 'run' };

it.each(['launch', 'launchByProjectNameAndAppId', 'launchByConfigName', 'launchByProjectAndObjectNames'])(
  'runs %s after a verified update, without a debugging session', async command => {
    const { launch, update, binding, service } = await application();
    const file = path.join(host.root, 'Пример.epf');
    await fs.writeFile(file, 'example');
    const external = command === 'launchByProjectAndObjectNames';
    const params = command === 'launchByConfigName' ? { launchConfigurationName: 'тест', mode: 'run' }
      : { ...runParams, ...(external && { objectName: 'ExternalDataProcessor.Пример' }) };
    expect(await json('1c_debug', { command, params })).toMatchObject({
      success: true, action: 'launch', launchConfigName: 'Тест', mode: 'run', applicationId: 'db',
      ...(external && { externalObject: 'ExternalDataProcessor.Пример', externalObjectProject: 'Demo' }),
    });
    expect(host.approve).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledWith(service, expect.objectContaining({ fullReload: false }));
    expect(update.mock.invocationCallOrder[0]).toBeLessThan(launch.mock.invocationCallOrder[0]);
    expect(launch).toHaveBeenCalledWith(binding, external
      ? { file, bytes: Buffer.from('example'), valid: expect.any(Function) } : undefined, expect.any(AbortSignal));
    expect(host.requests).not.toHaveBeenCalled();
    expect((await json('1c_debug', { command: 'listApplications' })).applications[0].updateState).toBe('UPDATED');
  });

it('does not launch when update fails, is refused or was skipped with pending changes', async () => {
  const { launch, update, state, refresh } = await application();
  const command = 'launch';
  update.mockRejectedValueOnce(new Error('Ошибка сверки')).mockRejectedValueOnce(new Declined());
  expect(await json('1c_debug', { command, params: runParams })).toMatchObject({ success: false, error: 'Ошибка сверки' });
  expect((await run('1c_debug', { command, params: runParams })).status).toBe('rejected');
  state.probe.pending = true;
  expect(await json('1c_debug', { command, params: { ...runParams, updateBeforeLaunch: false } }))
    .toMatchObject({ success: false, updateState: 'INCREMENTAL_UPDATE_REQUIRED' });
  expect(refresh).toHaveBeenCalledOnce();
  expect(update).toHaveBeenCalledTimes(2);
  expect(launch).not.toHaveBeenCalled();
});

it('refuses implicit debugging, other projects, stale IDs, protected bases and revoked permissions', async () => {
  const { launch, update, binding, valid } = await application();
  const command = 'launch';
  for (const p of [{ mode: undefined }, { mode: 'debug' }, { applicationId: 'other' },
    { projectName: 'other' }, { launchConfigurationName: 'unknown' }, { updateBeforeLaunch: 'false' },
    { args: ['/Execute', 'other.epf'] }]) {
    expect((await json('1c_debug', { command, params: { ...runParams, ...p } })).success).toBe(false);
  }
  binding.role = 'production';
  expect((await json('1c_debug', { command, params: runParams })).success).toBe(false);
  binding.role = 'test';
  binding.mode = 'read';
  expect((await json('1c_debug', { command: 'updateInfobase', params: runParams })).success).toBe(false);
  binding.mode = 'auto';
  expect(host.approve).not.toHaveBeenCalled();
  host.approve.mockImplementationOnce(async () => { valid.mockReturnValue(false); return 'Разрешить'; });
  expect((await run('1c_debug', { command, params: runParams })).status).toBe('rejected');
  expect(launch).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it('blocks replacing the database while the prompt is open', async () => {
  const { launch, update, binding } = await application();
  host.approve.mockImplementationOnce(async () => {
    await fs.rename(binding.address, binding.address + '-old');
    await fs.mkdir(binding.address);
    await fs.writeFile(path.join(binding.address, '1Cv8.1CD'), 'replacement');
    return 'Разрешить';
  });
  expect((await run('1c_debug', { command: 'launch', params: runParams })).status).toBe('rejected');
  expect(launch).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it('blocks paths, ambiguous or replaced external objects', async () => {
  const { launch } = await application();
  const command = 'launchByProjectAndObjectNames';
  for (const ext of ['erf', 'epf']) await fs.writeFile(path.join(host.root, 'Example.' + ext), 'a');
  for (const objectName of ['../Example', 'Example', 'absent']) {
    expect((await json('1c_debug', { command, params: { ...runParams, objectName } })).success).toBe(false);
  }
  expect(host.approve).not.toHaveBeenCalled();
  host.approve.mockImplementationOnce(async () => {
    await fs.writeFile(path.join(host.root, 'Example.erf'), 'other');
    return 'Разрешить';
  });
  expect(await json('1c_debug', { command, params: { ...runParams, objectName: 'ExternalReport.Example' } }))
    .toMatchObject({ success: false, error: expect.stringContaining('изменился') });
  expect(launch).not.toHaveBeenCalled();
});

it('uses VS Code breakpoints and filters out stack frames outside the project', async () => {
  const params = { modulePath: 'Example.bsl', lineNumber: 2 };
  expect(await json('1c_debug', { command: 'status', params: {} })).toMatchObject({ sessions: [] });
  await json('1c_debug', { command: 'addBreakpoint', params });
  host.points = host.add.mock.calls[0][0];
  expect(await json('1c_debug', { command: 'listBreakpoints', params: {} })).toMatchObject({
    success: true, action: 'listBreakpoints', breakpoints: [{ file: params.modulePath, lineNumber: params.lineNumber }], totalCount: 1,
  });
  await json('1c_debug', { command: 'removeBreakpoint', params });
  expect(host.remove).toHaveBeenCalledWith(host.points);
  host.active = true;
  host.requests.mockResolvedValueOnce({ threads: [{ id: 1 }] }).mockResolvedValueOnce({ stackFrames: [
    { source: { path: '../outside.bsl' }, line: 3 }, { name: 'Test', source: { path: 'Example.bsl' }, line: 2 },
  ] });
  expect(await json('1c_debug', { command: 'getState', params: {} })).toMatchObject({ frames: [params] });
  expect((await run('1c_debug', { command: 'evaluate', params: {} })).status).toBe('error');
});

it('reads CPU profile samples with line selection and excludes unrelated files', async () => {
  const f = path.join(host.root, 'Example.bsl');
  const nodes = [f, path.join(host.root, '../foreign.bsl')].map((file, id) => ({
    id, callFrame: { url: pathToFileURL(file).href, functionName: 'Первый', lineNumber: 1 },
  }));
  await fs.writeFile(path.join(host.root, 'example.cpuprofile'), JSON.stringify({
    nodes, samples: [0, 1, 0], timeDeltas: [2000, 1000, 1000], startTime: 0, endTime: 4000,
  }));
  const summary = await json('GetProfilingHistory', { result_type: 'last' });
  expect(summary.results[0].measurement).toMatchObject({ coveragePct: 75, methodsCount: 1, ownSumMs: 3 });
  const scoped = await json('GetProfilingHistory', { result_type: 'all', scope: 'Example.bsl#Первый', min_percentile: 90 });
  expect(scoped.results[0].methods[0].lines[0].code).toContain('Второй');
});

it('ranks tied CPU samples like EDT and keeps the frequency of the first source line', async () => {
  const nodes = [1, 0, 2].map((lineNumber, id) => ({
    id, hitCount: lineNumber + 3, callFrame: { url: 'Example.bsl', functionName: 'Первый', lineNumber },
  }));
  await fs.writeFile(path.join(host.root, 'trace.cpuprofile'), JSON.stringify({
    nodes, samples: [0, 1, 2], timeDeltas: [1600, 200, 1600], startTime: 0, endTime: 4030,
  }));
  const scope = 'Example.bsl#Первый';
  const { methods, measurement } = (await json('GetProfilingHistory', { result_type: 'last', scope })).results[0];
  expect(measurement).toMatchObject({ durationMs: 4.03, minPercentile: 90, keptLines: 2, droppedLines: 1 });
  expect(methods[0]).toMatchObject({ execCount: 3, totalMs: 0, ownMs: 3, lineCount: 3, ownPct: 100 });
  expect(methods[0].lines.map((l: { lineNo: number }) => l.lineNo)).toEqual([2, 3]);
  const absent = (await json('GetProfilingHistory', { result_type: 'last', scope: 'unknown' })).results[0];
  expect(absent.methods).toEqual([]);
  expect(absent.measurement.note).toBe('Scope not found: unknown, available: ' + scope);
});

it('checks SELECT fields against metadata and refuses to certify unsupported queries', async () => {
  const dir = path.join(host.root, 'src/Catalogs/Товары');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'Товары.mdo'), '<Catalog><name>Товары</name><attributes><name>Цена</name></attributes></Catalog>');
  expect((await json('ValidateQuery', { query: 'ВЫБРАТЬ Т.Цена ИЗ Справочник.Товары КАК Т' })).errors).toBe(0);
  expect((await json('ValidateQuery', { query: 'ВЫБРАТЬ Скидка ИЗ Справочник.Товары' })).errors).toBe(1);
  expect((await run('ValidateQuery', { query: 'ВЫБРАТЬ * ИЗ A JOIN B' })).status).toBe('error');
  expect((await run('ValidateQuery', { query: '1+1', dcs_mode: true })).status).toBe('error');
});

it.each(['.', 'cf', 'src', 'src/cf'])('resolves configurator query fields only in the selected XML root (%s)', async layout => {
  const dir = path.join(host.root, layout);
  await fs.mkdir(path.join(dir, 'Catalogs'), { recursive: true });
  await fs.writeFile(path.join(dir, 'Configuration.xml'), '<MetaDataObject><Configuration/></MetaDataObject>');
  await fs.writeFile(path.join(dir, 'Catalogs/Товары.xml'),
    '<MetaDataObject><Catalog><Properties><Name>Товары</Name></Properties><ChildObjects>' +
    '<Attribute><Properties><Name>Цена</Name></Properties></Attribute>' +
    '<TabularSection><Properties><Name>Состав</Name></Properties><ChildObjects>' +
    '<Attribute><Properties><Name>Количество</Name></Properties></Attribute>' +
    '</ChildObjects></TabularSection></ChildObjects></Catalog></MetaDataObject>');
  await fs.mkdir(path.join(host.root, 'src/Catalogs/Товары'), { recursive: true });
  await fs.writeFile(path.join(host.root, 'src/Catalogs/Товары/Товары.mdo'),
    '<Catalog><attributes><name>Скидка</name></attributes></Catalog>');
  const query = 'ВЫБРАТЬ ПЕРВЫЕ 5 Т.Цена КАК Итог, Т.Код ИЗ Справочник.Товары КАК Т ' +
    'ГДЕ НЕ Т.ПометкаУдаления И Т.Цена > &Минимум УПОРЯДОЧИТЬ ПО Итог УБЫВ';
  expect(await json('ValidateQuery', { query, dcs_mode: true })).toMatchObject({ issues: [], errors: 0 });
  const invalid = await json('ValidateQuery', {
    query: 'ВЫБРАТЬ\n Т.Количество,\n Т.Скидка,\n Т.Товары ИЗ Справочник.Товары КАК Т',
  });
  expect(invalid.issues).toEqual(['Количество', 'Скидка', 'Товары'].map((name, i) =>
    ({ severity: 'error', line: i + 2, message: "Поле 'Т." + name + "' не найдено" })));
});

it('bounds query diagnostics without losing the total and rejects partial validation of unsupported clauses', async () => {
  const columns = Array.from({ length: 102 }, (_, i) => 'Нет' + i);
  const invalid = await json('ValidateQuery', { query: 'ВЫБРАТЬ ' + columns.join(',\r\n') });
  expect(invalid).toMatchObject({ errors: columns.length, issue_count: columns.length });
  expect(invalid.issues).toHaveLength(100);
  expect(invalid.issues.at(-1).line).toBe(100);
  for (const query of ['ВЫБРАТЬ 1; ВЫБРАТЬ 2 ПОМЕСТИТЬ Временная',
    'ВЫБРАТЬ * ИЗ Справочник.Товары КАК Т ЛЕВОЕ СОЕДИНЕНИЕ Справочник.Цены КАК Ц ПО Ц.Код = Т.Код',
    'ВЫБРАТЬ 1 КАК Первая; ВЫБРАТЬ Функция(1)', 'ВЫБРАТЬ 1 ИЗ Справочник.Файл.Другое']) {
    expect((await run('ValidateQuery', { query })).status).toBe('error');
  }
  expect((await run('ValidateQuery', { query: 'ВЫБРАТЬ 1', project_name: 'Other' })).status).toBe('error');
});

it('walks a recursive BSL call graph without a language extension', async () => {
  const root = { module_path: 'Example.bsl', project_name: 'Demo', line_number: 1, method_signature: 'Первый()' };
  for (const direction of ['CALLERS', 'CALLEES']) {
    const result = await json('GetCallHierarchy', { ...root, direction });
    expect(result.entries).toMatchObject([{ method_signature: 'Второй', children: [{ method_signature: 'Первый', recursive: true }] }]);
  }
});

it('runs JShell across calls without a JDK and rejects unsupported operations', async () => {
  vi.stubEnv('JAVA_HOME', path.join(host.root, 'missing'));
  registry = await edtRegistry(base, { root: host.root, dialog, skillRegistry: skills });
  expect(registry.getClientToolDefinitions().map(d => d.name).filter(n => n.startsWith('JShell')))
    .toEqual(['JShellManual', 'JShellSession', 'JShell']);
  const directory = await json('JShellManual', { category: 'misc' });
  expect(directory.matched_scenarios).toHaveLength(4);
  const manual = await json('JShellManual', { scenario: 'workspace_projects' });
  const session = await json('JShellSession');
  const args = { repl_session_id: session.repl_session_id, scope: 'eclipse', manual_ids: [manual.matched_scenarios[0].manual_id],
    request_description: 'Read projects', response_description: 'Names' };
  const initial = await json('JShell', { ...args,
    code: 'var a = 123; for (IProject p : workspaceRoot.getProjects()) {System.out.println(p.getName());}' });
  expect(initial.std_out.trim()).toBe('Demo');
  expect((await json('JShell', { ...args, code: 'System.out.println(a + 2);' })).std_out.trim()).toBe('125');
  expect((await run('JShell', { ...args, code: 'System.out.println(System.getenv("HOME"));' })).status).toBe('error');
  expect((await run('JShell', { ...args, code: 'System.out.println(42);', manual_ids: [] })).status).toBe('error');
  expect((await run('JShell', { ...args, code: 'System.out.println(42);', repl_session_id: 'unknown' })).status).toBe('error');
  expect((await run('JShell', { ...args, code: 'System.out.println(42);', manual_ids: ['fake'] })).status).toBe('error');
  expect((await run('JShell', { ...args, code: 'System.out.println(42);', scope: 'edt' })).status).toBe('error');
  expect((await run('JShellSession', { code: 'System.out.println(42);' })).status).toBe('error');
});

it('pins the approved address in Fetch, never follows redirects or contacts a private IP', async () => {
  host.dns.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
  host.get.mockImplementationOnce((_url, options, resolve) => {
    expect(options.agent).toBe(false);
    expect(options.headers).not.toHaveProperty('Authorization');
    options.lookup('example.test', {}, (_error: unknown, ip: string) => expect(ip).toBe('93.184.216.34'));
    resolve({ headers: { 'content-type': 'text/plain', location: 'http://127.0.0.1/' }, statusCode: 302,
      async * [Symbol.asyncIterator]() { yield Buffer.from('text'); } });
    return { on: vi.fn() };
  });
  expect(await json('Fetch', { url: 'https://example.test/doc' })).toMatchObject({ status: 302, content: 'text' });
  host.dns.mockResolvedValueOnce([{ address: '192.168.0.8', family: 4 }]);
  expect((await run('Fetch', { url: 'https://example.test/doc' })).status).toBe('error');
  expect(host.get).toHaveBeenCalledOnce();
});

async function shellArgs() {
  const session = await json('JShellSession');
  return { repl_session_id: session.repl_session_id, scope: 'eclipse', manual_ids: ['active_workbench'],
    request_description: 'Check active editor', response_description: 'File path' };
}

it('rechecks the active editor against the selected root on every JShell call', async () => {
  const args = await shellArgs();
  host.editor = path.join(host.root, 'Example.bsl');
  const code = 'var page = workbench.getActiveWorkbenchWindow().getActivePage(); System.out.println(page);';
  expect((await json('JShell', { ...args, code })).std_out.trim()).toBe(host.editor);
  for (const pathName of ['../private.bsl', '.kent/project.json', '1Cv8.1CD']) {
    host.editor = path.join(host.root, pathName);
    expect((await json('JShell', { ...args, code: 'System.out.println(page);' })).std_out).toBe('\n');
  }
  expect(host.approve).toHaveBeenCalledTimes(4);
});

it('serializes JShell calls, retains only successful state and isolates each session and conversation', async () => {
  const args = await shellArgs();
  const read = 'System.out.println(x);';
  host.approve.mockResolvedValueOnce(undefined);
  expect((await run('JShell', { ...args, code: 'int x = 1;' })).status).toBe('rejected');
  expect((await run('JShell', { ...args, code: 'int x = 2; System.out.println(x/0);' })).status).toBe('error');
  const [, second] = await Promise.all(['int x = 3;', read].map(code => json('JShell', { ...args, code })));
  expect(second.std_out).toBe('3\n');
  expect((await run('JShell', { ...await shellArgs(), code: read })).status).toBe('error');
  registry = await edtRegistry(base, { root: host.root, dialog: { ...dialog, state: store.get('other', host.root) } });
  expect((await run('JShell', { ...args, code: read })).status).toBe('error');
});

it('rejects JShell on loss of permission while confirming and honours cancellation', async () => {
  const args = { ...await shellArgs(), code: 'System.out.println(1);' };
  host.approve.mockImplementationOnce(async () => { permit = false; return 'Разрешить'; });
  expect((await run('JShell', args)).status).toBe('rejected');
  expect((await run('JShell', args)).status).toBe('rejected');
  expect(host.approve).toHaveBeenCalledOnce();
  permit = true;
  const controller = new AbortController();
  host.approve.mockImplementationOnce(async () => { controller.abort(); return 'Разрешить'; });
  const call = { id: 'cancel', function: { name: 'JShell', arguments: JSON.stringify(args) } };
  expect((await registry.executeToolCall(call, { workspaceRoot: host.root, signal: controller.signal })).status).not.toBe('ok');
  expect((await json('JShell', args)).std_out).toBe('1\n');
});
