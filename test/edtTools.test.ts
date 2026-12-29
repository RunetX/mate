import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AiMarkersManager } from '../src/analysis/aiMarkersManager';
import { NaparnikClient } from '../src/api/client';
import type { ClientTool } from '../src/api/types';
import { SkillRegistry } from '../src/skills/skillRegistry';
import { createEditTools } from '../src/tools/editTools';
import { createGitTools } from '../src/tools/gitTools';
import { createLocalHistoryTools, LocalHistoryStore } from '../src/tools/localHistoryTools';
import { edtRegistry, edtResult } from '../src/tools/edtTools';
import { createWorkspaceTools } from '../src/tools/workspaceTools';
import { createOneCTools } from '../src/tools/oneCTools';
import { createIdeTools, NavigationHistoryTracker } from '../src/tools/ideTools';
import type { DiffPreviewManager } from '../src/editor/diffPreview';
import { createMetadataEditTools } from '../src/tools/metadataEditTools';
import { EditRollbackStack, ReadOnlyPathGuard, FileModificationTracker } from '../src/tools/fileTracker';
import { ToolRegistry } from '../src/tools/registry';
import webTools from './fixtures/edt-chat/web-tools.json';
import javaDigests from './fixtures/edt-chat/java-tools-sha256.json';
import originalNames from './fixtures/edt-chat/original-names.json';
import catalog from '../src/tools/edtCatalog.json';

const host = vi.hoisted(() => ({ root: '', doc: '', calls: vi.fn(), panel: { webview: { html: '' } }, active: false, bsl: false,
  tabGroups: undefined as unknown }));
vi.mock('vscode', () => ({
  env: { appName: 'Visual Studio Code' },
  workspace: {
    get workspaceFolders() { return [{ name: 'Demo', uri: { fsPath: host.root } }]; },
    get textDocuments() {
      return host.doc ? [{ uri: { scheme: 'file', fsPath: host.doc }, isDirty: true, getText: () => 'Unsaved' }] : [];
    },
    isTrusted: true,
    openTextDocument: vi.fn(),
  },
  Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath }) },
  commands: { getCommands: async () => ['mate1c.openChat', 'editor.action.formatDocument', 'private.secret'],
    executeCommand: host.calls },
  extensions: { getExtension: () => undefined },
  languages: { getLanguages: async () => host.bsl ? ['bsl'] : [], createDiagnosticCollection: vi.fn() },
  ViewColumn: { Beside: 2 },
  window: {
    state: { focused: true },
    get tabGroups() { return host.tabGroups; },
    createWebviewPanel: () => host.panel,
    showTextDocument: vi.fn(),
    showQuickPick: vi.fn(), showInformationMessage: vi.fn(), showWarningMessage: vi.fn(),
    onDidChangeActiveTextEditor: vi.fn(),
    onDidChangeTextEditorSelection: vi.fn(),
    get activeTextEditor() {
      if (!host.active) return;
      return { document: { uri: { scheme: 'file', fsPath: host.doc }, isDirty: true, getText: () => 'Unsaved' },
        selection: { isEmpty: false, active: { line: 0, character: 1 } }, visibleRanges: [{}] };
    },
  },
}));

let temp: string, file: string, registry: ToolRegistry;
const tracker = new FileModificationTracker();
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-edt-tools-'));
  host.root = path.join(temp, 'Demo');
  host.doc = '';
  host.tabGroups = undefined;
  host.active = false;
  host.bsl = false;
  file = path.join(host.root, 'src', 'Example.bsl');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, 'Первая\r\n// NPL-754\r\n');
  const base = new ToolRegistry();
  const nav = new NavigationHistoryTracker();
  for (const t of [...createWorkspaceTools(tracker), ...createOneCTools(), ...createIdeTools(nav)]) base.register(t);
  registry = await edtRegistry(base, { root: host.root, navTracker: nav, fileTracker: tracker });
});
afterEach(async () => {
  await fs.rm(temp, { recursive: true, force: true });
});

async function run(name: string, args: Record<string, unknown>) {
  const { toolContent, meta } = await registry.executeToolCallWithMeta({
    id: 'id', function: { name, arguments: JSON.stringify(args) },
  }, { workspaceRoot: host.root });
  return edtResult(name, toolContent, 7, JSON.stringify(args), 'ru', meta);
}
async function json(name: string, args: Record<string, unknown> = {}) {
  const result = await run(name, args);
  expect(result.status, result.content ?? '').toBe('ok');
  return JSON.parse(result.content!);
}

it('lists empty ui-tests/dist as in EDT, while keeping private files, links and cache directories out', async () => {
  const dir = path.join(host.root, 'ui-tests');
  const names = ['dist', 'build', 'out', 'target', 'bin', 'obj', 'cache', '.kent', '.git', 'node_modules'];
  for (const child of names) {
    await fs.mkdir(path.join(dir, child), { recursive: true });
  }
  const args = { path: dir, depth: 1, ignore: [] };
  const result = await json('Glob', args);
  expect(result.items.map((item: {path: string}) => path.basename(item.path)).sort()).toEqual(['build', 'dist', 'out', 'target']);
  expect(result.stats).toMatchObject({ total_items: 4, truncated: false });
  await fs.writeFile(path.join(dir, 'dist', '1Cv8.1CD'), 'STAND_XML');
  expect((await json('Glob', { ...args, pattern: '**/*' })).stats.total_items).toBe(4);
  expect((await json('Glob', { ...args, ignore: ['dist/'] })).stats.total_items).toBe(3);
  expect((await run('Read', { path: path.join(dir, 'dist', '1Cv8.1CD') })).status).toBe('error');
  for (const child of names) {
    await fs.writeFile(path.join(dir, child, 'Configuration.xml'), '<Name>STAND_XML</Name>');
  }
  const linked = path.join(dir, 'dist', 'linked.xml');
  await fs.writeFile(path.join(temp, 'outside.xml'), 'STAND_XML');
  await fs.link(path.join(temp, 'outside.xml'), linked);
  expect((await run('Read', { path: linked })).status).toBe('error');
  const results = await json('SearchText', { search_query: 'STAND_XML' });
  expect(results.results.map((row: {path: string}) => row.path)).toEqual(
    ['dist', 'out'].map(name => path.join(dir, name, 'Configuration.xml')));
});

it('keeps the EDT order and never advertises commands lacking a local implementation', async () => {
  const names = registry.getClientToolDefinitions().map(t => t.name);
  expect(originalNames).toHaveLength(48);
  expect(catalog.map(t => t.name)).toEqual(originalNames.filter(name => catalog.some(t => t.name === name)));
  for (const tool of catalog) {
    expect(tool.description.trim(), tool.name).not.toBe('');
    expect(tool.parameters.type).toBe('object');
    for (const key of tool.parameters.required ?? []) expect(tool.parameters.properties).toHaveProperty(key);
  }
  expect(names).toEqual(catalog.map(t => t.name).filter(n => names.includes(n)));
  expect(names).toContain('Read');
  expect(names).toContain('GetCallHierarchy');
  expect(names).not.toContain('JShell');
  expect(names).not.toContain('read_file');
  expect(await json('GetCommandCategories')).toEqual([
    { category_id: 'mate1c', category_name: 'Кент' }, { category_id: 'editor', category_name: 'Editor' },
    { category_id: 'uncategorized', category_name: 'Uncategorized', category_description: 'Commands without specific category' },
  ]);
  expect(await json('GetCommands', { category_id: 'private' })).toEqual([]);
  expect(await json('GetCommands', { category_id: 'mate1c' })).toMatchObject([{ command_id: 'mate1c.openChat' }]);
  expect(host.calls).not.toHaveBeenCalled();
});

it('checks JGit writes against the selected root, dirty editors, path rules and current mode', async () => {
  const base = new ToolRegistry();
  base.register(createGitTools()[0]);
  const rules: string[] = [];
  let writable = true;
  registry = await edtRegistry(base, { root: host.root, canWrite: () => writable,
    readOnlyGuard: new ReadOnlyPathGuard(() => rules) });
  const add = { args: ['add', '.'] };
  expect((await json('JGit', { args: ['init', '-b', 'main'] })).exit_code).toBe(0);
  rules.push('src/**');
  expect((await run('JGit', add)).content).toContain('mate1c.readOnlyPaths');
  rules.pop();
  host.doc = file;
  expect((await run('JGit', add)).content).toContain('редакторе');
  host.doc = '';
  writable = false;
  expect((await run('JGit', add)).content).toContain('режимом');
  expect((await json('JGit', { args: ['ls-files'] })).std_out).toBe('');
  writable = true;
  expect((await json('JGit', add)).exit_code).toBe(0);
  rules.push('src/Example.bsl');
  expect((await run('JGit', { args: ['commit', '-m', 'blocked'] })).content).toContain('mate1c.readOnlyPaths');
  expect((await json('JGit', { args: ['branch', '--list'] })).std_out).toBe('');
  expect((await json('JGit', { args: ['ls-files'] })).std_out).toBe('src/Example.bsl\n');
  const other = await registry.executeToolCall({ id: 'id', function: { name: 'JGit', arguments: JSON.stringify(add) } },
    { workspaceRoot: temp });
  expect(other.status).toBe('error');
});

it('maps absolute paths, one-based lines, offsets and dirty buffers', async () => {
  const p = await json('GetProjects');
  expect(p).toMatchObject([{ path: host.root, name: 'Demo', is_current: true }]);
  const search = await json('SearchText', { search_query: 'npl-754', case_sensitive: false, file_path_patterns: ['**/*.bsl'] });
  expect(search).toMatchObject({ duration_ms: 7, total_results: 1, results: [
    { path: file, line_number: 2, line_offset: 3, line_length: 7, line_content: '// NPL-754' },
  ] });
  const read = await run('Read', { path: file, first_line: 2, lines_number: 1 });
  expect(read.plain_content).toContain('      2:// NPL-754');
  expect(read.plain_content).toContain('line_endings: CRLF');
  expect(JSON.parse(read.content!)).toEqual({ charset_name: 'UTF-8', total_lines: 2, content: '      2:// NPL-754\r\n' });
  expect(read.content).not.toContain('Первая');
  expect(read.details).toMatchObject({ duration_ms: 7 });
  host.doc = file;
  host.active = true;
  expect(await json('SearchText', { search_query: 'Unsaved' })).toMatchObject({ results: [{ unsaved: true }] });
  expect(await json('GetVisualContext')).toMatchObject({ active_editor: {
    is_dirty: true, cursor_line: 1, cursor_column: 2, selected_text: 'Unsaved',
  } });
  expect(await json('NavigationHistory')).toMatchObject({ entries: [] });
  expect(await json('Glob', { pattern: '**/*.bsl' })).toMatchObject({ items: [{ path: file }] });
});

it('preserves mixed separators in structured Read and reports their line numbers in the plain view', async () => {
  await fs.writeFile(file, '\uFEFFa\r\nb\nc\r\nd\re');
  const result = await run('Read', { path: file, lines_number: 3 });
  expect(JSON.parse(result.content!)).toEqual({
    charset_name: 'UTF-8', total_lines: 5,
    note: 'There are more lines in the file that were not read. Increase lines_number parameter to read more content.',
    truncate_desc: 'Result TRUNCATED: use first_line and lines_number to retrieve more content. Next unread line: 4.',
    content: '      1:a\r\n      2:b\n      3:c\r\n',
  });
  expect(result.plain_content).toContain("mixed (LF: 1 - lines 2; CRLF: 2; CR: 1 - lines 4). Edit keeps each line's own ending.");
  expect(result.plain_content).toContain('note: no line break at the end of the file\n');
  expect(result.plain_content).toContain('---\n      1:a\n      2:b\n      3:c\n');
  await fs.writeFile(file, 'a'.repeat(100001) + '\n');
  const cut = await json('Read', { path: file });
  expect(cut.content).toBe('      1:' + 'a'.repeat(100000));
  expect(cut.note).toBe('Line 1 has 100001 characters; only the first 100000 are shown.');
  expect(cut.truncate_desc).not.toContain('Next unread line');
});

it('uses first hits for file-only search Markdown without leaking extra fields in JSON', async () => {
  const result = await run('SearchText', { search_query: 'NPL-754', output_mode: 'files_with_matches' });
  expect(JSON.parse(result.content!).results).toEqual([{ project_name: 'Demo', path: file }]);
  expect(result.details?.response_markdown).toContain('строка 2');
  await fs.writeFile(file, 'ab*cd\nab?cd\nabxcd\n');
  const escaped = await json('SearchText', { search_query: 'ab\\?cd', regex: false });
  expect(escaped.results).toMatchObject([{ line_number: 2, line_content: 'ab?cd' }]);
});

it('matches Eclipse workspace-rooted filters, explicit files and Unicode BSL words', async () => {
  const search = { search_query: '\\b\\w+\\b', file_path_patterns: ['src/**/*.bsl'] };
  expect((await json('SearchText', search)).total_results).toBe(0);
  for (const args of [{ ...search, path: host.root }, { ...search, file_path_patterns: ['/Demo/src/**/*.bsl'] }]) {
    const { results } = await json('SearchText', args);
    expect(results[0]).toMatchObject({ line_number: 1, offset: 0, length: 6, line_content: 'Первая' });
  }
  const descriptor = path.join(host.root, '.project');
  await fs.writeFile(descriptor, '<name>Demo</name>');
  expect((await json('SearchText', { search_query: 'Demo', path: descriptor })).total_results).toBe(1);
  expect((await json('SearchText', { search_query: 'Demo' })).total_results).toBe(0);
  await fs.writeFile(file, 'Тест\\w\n₽\n٣\n');
  expect((await json('SearchText', { search_query: '^[\\w]+\\\\w$' })).total_results).toBe(1);
  expect((await json('SearchText', { search_query: '^\\d$' })).total_results).toBe(1);
});

it('orders Glob by modification time, prunes ignored trees and limits depth statistics to returned entries', async () => {
  const other = path.join(host.root, 'Other.xml');
  await fs.writeFile(other, 'data');
  await fs.utimes(file, 100, 100);
  await fs.utimes(other, 200, 200);
  const pattern = '**/[a-z]xample.{bsl,mdo}|*.xml';
  const all = await json('Glob', { pattern, ignore_case: true });
  expect(all.items.map((item: { path: string }) => item.path)).toEqual([other, file]);
  const newest = await json('Glob', { pattern, ignore_case: true, sort: 'modified', max_count: 1 });
  expect(newest.stats).toMatchObject({ total_items: 1, max_depth_reached: 0, total_matches: 2, truncated: true });
  expect((await json('Glob', { pattern, ignore_case: true, ignore: ['src/'] })).items).toEqual([all.items[0]]);
  expect((await run('Glob', { pattern: '{a,b}'.repeat(22) })).status).toBe('error');
});

it('rejects traversal, private files, symlinks and mismatched projects', async () => {
  await fs.writeFile(path.join(temp, 'secret.bsl'), 'SECRET');
  await fs.symlink(temp, path.join(host.root, 'link'), 'junction');
  for (const entry of ['../secret.bsl', path.join(temp, 'secret.bsl'), 'data.1cd', '.kent/project.json', 'link/secret.bsl']) {
    expect((await run('Read', { path: entry })).status).toBe('error');
  }
  expect(await json('SearchText', { search_query: 'SECRET' })).toMatchObject({ results: [] });
  expect((await run('SearchText', { search_query: 'x', path: temp })).status).toBe('error');
  expect((await run('1C_Find', { project_names: ['Other'], search_query: 'abc' })).status).toBe('error');
  host.active = true;
  host.doc = path.join(temp, 'secret.bsl');
  expect(await json('GetVisualContext')).not.toHaveProperty('active_editor');
});

it('does not mark a stale history entry current when the latest file is outside the project', async () => {
  const entries = [path.join(temp, 'external.bsl'), file].map(absolutePath => ({
    path: path.basename(absolutePath), absolutePath, line: 1, column: 1, timestamp: 0,
  }));
  const tracker = vi.spyOn(NavigationHistoryTracker.prototype, 'getEntries').mockReturnValueOnce(entries);
  try {
    expect(await json('NavigationHistory')).toEqual({ has_more: false, entries: [
      { index: 0, text: 'Example.bsl', project_name: 'Demo', path: file, is_current: false },
    ] });
  } finally { tracker.mockRestore(); }
});

it('only includes tabs under the selected root and preserves the active tab beyond the first 100 options', async () => {
  await fs.symlink(temp, path.join(host.root, 'link'), 'junction');
  const tab = (file: string, isActive = false, scheme = 'file') => ({
    label: 'Private label', isActive, input: { uri: { scheme, fsPath: file } },
  });
  const hidden = [tab(path.join(temp, 'other.txt')), tab(path.join(host.root, '.kent', 'project.json')),
    tab(path.join(host.root, 'link', 'secret.txt')), tab(file, true, 'untitled')];
  const names = Array.from({ length: 101 }, (_, i) => 'file' + i + '.bsl');
  host.tabGroups = { all: [{ tabs: hidden }, { tabs: [
    ...hidden, ...names.map(n => tab(path.join(host.root, n))), tab(file, true),
  ] }] };
  expect(await json('GetVisualContext', { max_field_length: 0 })).toEqual({ windows: [{
    title: 'Visual Studio Code', is_active: true, groups: [{ title: 'Example.bsl' }],
    fields: [{ kind: 'tabs', value: 'Example.bsl', options: names.slice(0, 100), is_truncated: true }],
  }] });
});

it('lists and reads text in a ZIP without extracting files', async () => {
  const archive = path.join(host.root, 'example.zip');
  const data = 'UEsDBBQAAAAIACYJnV1hHqKMDAAAAAoAAAAPAAAAc3JjL0V4YW1wbGUuYnNs09dX8Avw0TU3NQEAUEsBAhQAFAAAAAgAJgmdXWEeoowMAAAACgAAAA8AAAAAAAAAAAAAAAAAAAAAAHNyYy9FeGFtcGxlLmJzbFBLBQYAAAAAAQABAD0AAAA5AAAAAAA=';
  await fs.writeFile(archive, Buffer.from(data, 'base64'));
  const args = { path: archive, entry_path: 'src/Example.bsl' };
  expect(await json('ZipList', { path: archive, pattern: '**/*.bsl' })).toMatchObject({
    entry_count: 1, total_bytes: 10, entries: [{ kind: 'file', path: args.entry_path }],
  });
  expect(await json('ZipRead', args)).toMatchObject({ content: '// NPL-754', size: 10, truncated: false });
  expect((await run('ZipRead', { path: archive, entry_path: '../secret' })).status).toBe('error');
  expect(await fs.readFile(file, 'utf8')).toContain('Первая');
});

it('checks the 27 Java and 6 web specifications of the standalone registry without a dialog at fetchImpl', async () => {
  host.bsl = true;
  const base = new ToolRegistry();
  const navTracker = new NavigationHistoryTracker();
  const aiMarkers = new AiMarkersManager();
  const deps = { fileTracker: tracker, diffPreview: {} as DiffPreviewManager,
    readOnlyGuard: new ReadOnlyPathGuard(() => []), rollbackStack: new EditRollbackStack() };
  for (const t of [
    ...createWorkspaceTools(tracker), ...createOneCTools(), ...createIdeTools(navTracker), ...aiMarkers.createTools(),
    ...createGitTools(), ...createLocalHistoryTools(new LocalHistoryStore()), ...createEditTools(deps),
    ...createMetadataEditTools(deps),
  ]) base.register(t);
  const custom = path.join(host.root, '.workmate', 'skills', 'review');
  await fs.mkdir(custom, { recursive: true });
  await fs.writeFile(path.join(custom, 'SKILL.md'), '---\nname: BSL Review\ndescription: Review BSL code\n---\nRead the file.');
  const all = await edtRegistry(base, { root: host.root, aiMarkers, ...deps, navTracker,
    skillRegistry: new SkillRegistry(path.join(temp, 'no-builtin-skills'), path.join(temp, 'no-common-skills')), changeMode: vi.fn() });
  const bodies: ClientTool[][] = [];
  const client = new NaparnikClient({
    getBaseUrl: () => 'https://example.test', getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    fetchImpl: async (_, init) => {
      bodies.push(JSON.parse(String(init!.body)).content.tools);
      return new Response('data: {"uuid":"a","role":"assistant","finished":true,"content":{"content":"ok"}}\n\n');
    },
  });
  for await (const event of client.streamMessage('c', {
    role: 'user', parent_uuid: 'u', content: 'Проверка', tools: all.getClientToolDefinitions(),
  })) expect(event.type).not.toBe('error');
  expect(bodies).toHaveLength(1);
  const sent = bodies[0];
  expect(sent).toHaveLength(33);
  const subset = new Set([...Object.keys(javaDigests), ...webTools.map(t => t.name)]);
  expect(sent.map(t => t.name)).toEqual(originalNames.filter(name => subset.has(name)));
  function sorted(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sorted);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(Reflect.get(value, key))]));
  }
  expect(webTools).toHaveLength(6);
  expect(sent.filter(t => !Object.hasOwn(javaDigests, t.name))).toEqual(webTools);
  expect(Object.keys(javaDigests)).toHaveLength(27);
  for (const [name, digest] of Object.entries(javaDigests)) {
    const tool = sent.find(t => t.name === name);
    expect(tool, name).toBeDefined();
    if (tool?.name === 'Write') {
      expect(tool.description).toContain(os.tmpdir());
      tool.description = tool.description.replace(os.tmpdir(), '<temp>');
    }
    expect(createHash('sha256').update(JSON.stringify(sorted(tool))).digest('hex'), name).toBe(digest);
  }
});

it('adapts 1C_EditMetadata through preview, protected paths, dry run and rollback', async () => {
  const root = host.root;
  const configDir = path.join(root, 'src', 'Configuration');
  const dir = path.join(root, 'src', 'Documents', 'Заказ');
  const mdo = path.join(dir, 'Заказ.mdo');
  await fs.mkdir(configDir, { recursive: true });
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(configDir, 'Configuration.mdo'), '<mdclass:Configuration><name>Demo</name></mdclass:Configuration>');
  const original = '<mdclass:Document>\n  <name>Заказ</name>\n</mdclass:Document>\n';
  await fs.writeFile(mdo, original);
  const rollbackStack = new EditRollbackStack();
  const rules = ['src/Documents/**'];
  const previewAndConfirm = vi.fn().mockResolvedValue(false);
  const base = new ToolRegistry();
  for (const t of createMetadataEditTools({
    fileTracker: tracker, diffPreview: { previewAndConfirm } as unknown as DiffPreviewManager,
    rollbackStack, readOnlyGuard: new ReadOnlyPathGuard(() => rules),
  })) base.register(t);
  registry = await edtRegistry(base, { root });
  const action = '1C_EditMetadata';
  const input = { project_name: 'Demo', operation: 'addObjectAttribute', object_name: 'Document.Заказ',
    name: 'Артикул', type: 'String', length: 20 };
  expect((await run(action, input)).status).toBe('error');
  rules.length = 0;
  expect((await run(action, { ...input, project_name: 'Other' })).status).toBe('error');
  expect((await run(action, { ...input, operations: [] })).status).toBe('error');
  expect((await run(action, { ...input, dry_run: 'true' })).status).toBe('error');
  expect(await json(action, { ...input, dry_run: true })).toMatchObject({ dry_run: true });
  expect(previewAndConfirm).not.toHaveBeenCalled();
  expect((await run(action, input)).status).toBe('rejected');
  expect(await fs.readFile(mdo, 'utf8')).toBe(original);
  expect(rollbackStack.size).toBe(0);
  previewAndConfirm.mockResolvedValue(true);
  const result = await run(action, input);
  expect(result.status, result.content ?? '').toBe('ok');
  expect(await fs.readFile(mdo, 'utf8')).toContain('<name>Артикул</name>');
  expect(rollbackStack.size).toBe(1);
  expect(previewAndConfirm).toHaveBeenCalledTimes(2);
});

async function edits(rules: string[] = [], previewAndConfirm = vi.fn().mockResolvedValue(true)) {
  const deps = { diffPreview: { previewAndConfirm } as unknown as DiffPreviewManager, fileTracker: tracker,
    readOnlyGuard: new ReadOnlyPathGuard(() => rules), rollbackStack: new EditRollbackStack() };
  const base = new ToolRegistry();
  for (const t of [...createWorkspaceTools(tracker), ...createEditTools(deps)]) base.register(t);
  registry = await edtRegistry(base, { root: host.root, ...deps });
  return deps.rollbackStack;
}

it('guards ZIP writes, validates the whole selection and supports undo without overwriting changes', async () => {
  const rules = ['unpack/src/second.txt'];
  const stack = await edits(rules);
  const dir = path.dirname(file), archive = path.join(host.root, 'demo.zip');
  const paths = [dir];
  const destination = path.join(host.root, 'unpack');
  await fs.writeFile(path.join(dir, 'second.txt'), 'another');
  expect(registry.isReadOnly('ZipCreate')).toBe(false);
  expect(registry.isReadOnly('ZipExtract')).toBe(false);
  expect((await run('ZipCreate', { path: archive, paths: [temp] })).status).toBe('error');
  expect(await json('ZipCreate', { path: archive, paths })).toMatchObject({ entries: 2, overwritten: false });
  expect((await run('ZipCreate', { path: archive, paths })).status).toBe('error');
  expect((await run('ZipExtract', { path: archive, destination: temp })).status).toBe('error');
  expect((await run('ZipExtract', { path: archive, destination })).status).toBe('error');
  await expect(fs.stat(destination)).rejects.toMatchObject({ code: 'ENOENT' });
  const copy = path.join(destination, 'src', 'Example.bsl');
  expect(await json('ZipExtract', { path: archive, destination, pattern: '**/[Ee]xample.bsl' })).toMatchObject({
    skipped: 1, files: [{ path: copy }], overwrite: false,
  });
  expect(await fs.readFile(copy)).toEqual(await fs.readFile(file));
  expect((await stack.rollbackLast()).ok).toBe(true);
  await expect(fs.stat(copy)).rejects.toMatchObject({ code: 'ENOENT' });
  rules.length = 0;
  await fs.writeFile(archive, 'manual');
  expect((await stack.rollbackLast()).ok).toBe(false);
  expect(await fs.readFile(archive, 'utf8')).toBe('manual');
});

it('checks, saves and previews passive SVG, rejects scripts, entities and external resources', async () => {
  const stack = await edits();
  const target = path.join(host.root, 'test.svg');
  const input = { path: target, content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle r="4"/></svg>' };
  const readOnly = (action: string) => registry.isCallReadOnly({ id: 'svg', function: {
    name: 'Svg', arguments: JSON.stringify({ ...input, action }),
  } });
  expect(readOnly('check')).toBe(true);
  expect(readOnly('save')).toBe(false);
  expect((await run('Svg', { ...input, action: 'check' })).content).toContain('SVG is valid. 2 elements');
  await expect(fs.stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  for (const content of ['<svg><script/></svg>', '<svg onload="x"/>', '<svg><path fill="url(https://example.test)"/></svg>',
    '<!DOCTYPE svg><svg/>', '<svg><g></svg>']) {
    expect((await run('Svg', { path: target, content })).status).toBe('error');
  }
  expect((await run('Svg', input)).status).toBe('ok');
  expect((await run('Svg', input)).status).toBe('error');
  const saved = '<?xml version="1.0" encoding="UTF-8"?>\n' + input.content + '\n';
  expect(await fs.readFile(target, 'utf8')).toBe(saved);
  expect((await run('Svg', { path: target, action: 'preview' })).status).toBe('ok');
  expect(host.panel.webview.html).toContain('data:image/svg+xml;base64,' + Buffer.from(saved).toString('base64'));
  expect(host.panel.webview.html).not.toContain('<svg');
  expect((await stack.rollbackLast()).ok).toBe(true);
});

it('rechecks the file and the path policy after interactive approval', async () => {
  const rules: string[] = [];
  const approved = vi.fn().mockImplementationOnce(async () => {
    await fs.writeFile(file, 'from editor');
    return true;
  }).mockImplementationOnce(async () => {
    rules.push('src/**');
    return true;
  });
  const stack = await edits(rules, approved);
  for (let i = 0; i < 2; i++) {
    expect((await run('Write', { path: file, content: 'new', overwrite: true })).status).toBe('error');
    expect(await fs.readFile(file, 'utf8')).toBe('from editor');
  }
  expect(approved).toHaveBeenCalledTimes(2);
  expect(stack.size).toBe(0);
});

it('matches the Java search pagination, count, literal hint and 500-character excerpt', async () => {
  const query = { search_query: 'hit', file_path_patterns: ['*.bsl'] };
  await fs.writeFile(file, 'hit hit\n' + 'a'.repeat(300) + 'hit' + 'b'.repeat(600) + '\nhit\n');
  const found = await json('SearchText', { ...query, first_index: 1, max_count: 1 });
  expect(found).toMatchObject({ total_results: 3, truncate_desc: expect.any(String),
    results: [{ line_offset: 300, line_content: '…' + 'a'.repeat(166) + 'hit' + 'b'.repeat(331) + '…' }] });
  expect(await json('SearchText', { ...query, output_mode: 'COUNT' })).toMatchObject({
    total_results: 1, total_matches: 3, results: [{ path: file, count: 3 }],
  });
  expect(await json('SearchText', { search_query: 'hit|miss', regex: false })).toMatchObject({
    total_results: 0, hint: expect.stringContaining('"regex": true'),
  });
  expect((await run('SearchText', { ...query, first_index: 3000 })).status).toBe('error');
});

it('matches the Glob inclusion case-insensitively but keeps exclusions case-sensitive', async () => {
  for (const ignore of [['SRC/'], ['SRC/[e]XAMPLE.BSL']]) {
    const args = { pattern: '*.BSL', ignore };
    expect((await json('Glob', args)).items).toEqual([]);
    expect((await json('Glob', { ...args, ignore_case: true })).items).toMatchObject([{ path: file }]);
  }
});

it('reports incomplete Glob scans rather than implying that missing files do not exist', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(30000);
  try {
    expect(await json('Glob', { pattern: '**/*.bsl' })).toMatchObject({
      stats: { total_items: 0, total_matches: 0, truncated: true },
      truncate_desc: expect.stringContaining('INCOMPLETE: the listing stopped after 30 s'),
    });
  } finally { clock.mockRestore(); }
});

it('does not read a linked, malformed, or entity-declaring .project as a project description', async () => {
  const descriptor = path.join(host.root, '.project');
  const other = path.join(temp, 'private.xml');
  const content = '<projectDescription><comment>SECRET</comment></projectDescription>';
  for (const sample of ['<!DOCTYPE projectDescription>' + content, content.slice(0, -1)]) {
    await fs.writeFile(descriptor, sample);
    expect(await json('GetProjects')).toMatchObject([{ comment: '', build_commands: [], natures: [] }]);
  }
  await fs.writeFile(other, content);
  await fs.unlink(descriptor);
  await fs.link(other, descriptor);
  expect(await json('GetProjects')).toMatchObject([{ comment: '' }]);
});

it('searches both ends of long lines and bounds excerpts without truncating offsets or counts', async () => {
  const padding = 'a'.repeat(1_000_001);
  await fs.writeFile(file, 'hit' + padding + '\r\n' + padding + 'hit');
  const args = { path: file, search_query: '^hit|hit$' };
  expect(await json('SearchText', args)).toMatchObject({
    total_results: 2,
    results: [
      { line_number: 1, line_offset: 0, line_content: 'hit' + 'a'.repeat(497) + '…' },
      { line_number: 2, line_offset: padding.length, line_content: '…' + 'a'.repeat(497) + 'hit' },
    ],
  });
  expect(await json('SearchText', { ...args, output_mode: 'count' })).toMatchObject({
    total_results: 1, total_matches: 2, results: [{ path: file, count: 2 }],
  });
});
