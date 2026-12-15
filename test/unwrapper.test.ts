import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCfReadTool } from '../src/tools/cfRead';
import { createCfWriteTools } from '../src/tools/cfWrite';
import { ReadOnlyPathGuard } from '../src/tools/fileTracker';
import { ToolRegistry } from '../src/tools/registry';
import { identifyXmlRoot, resolveExecutable, Unwrapper, xmlFormats } from '../src/unwrapper/engine';
import { listModules } from '../src/unwrapper/modules';

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'Кент и Развертка '));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
});

function cfTools(engine: Unwrapper, patterns: string[] = []) {
  const registry = new ToolRegistry();
  registry.register(createCfReadTool(engine));
  for (const tool of createCfWriteTools(engine, new ReadOnlyPathGuard(patterns))) registry.register(tool);
  const invoke = (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
    registry.executeToolCallWithMeta({ id: 'test', function: { name, arguments: JSON.stringify(args) } },
      { workspaceRoot: root, signal });
  return { registry, invoke };
}

describe('Развертка', () => {
  it('does not permit any file creation through read-only skill preprocessing', async () => {
    const { registry } = cfTools(new Unwrapper(() => 'unused'));
    const writes = ['cf_export', 'cf_import', 'cf_new_epf'];
    expect(registry.getClientToolDefinitions().map(t => t.name)).toEqual(['cf_read', ...writes]);
    for (const name of writes) {
      expect(registry.isReadOnly(name)).toBe(false);
      expect(registry.isSelfConfirming(name)).toBe(false);
      expect((await registry.executeReadOnlyDirect(name, {}, { workspaceRoot: root })).status).toBe('rejected');
    }
  });

  it('rejects reserved names, links, invalid formats and protected paths before invoking the CLI', async () => {
    const engine = new Unwrapper(() => 'unused');
    const build = vi.spyOn(engine, 'buildFile').mockResolvedValue();
    const { invoke } = cfTools(engine, ['protected/**']);
    await fs.mkdir(path.join(root, 'protected'));
    await fs.symlink(path.join(root, 'protected'), path.join(root, 'alias'), 'junction');
    for (const output of ['../x.epf', 'sub/../x.epf', 'C:\\x.epf', '/x.epf', 'nul.epf', 'x:stream.epf',
      'protected/x.epf', 'alias/x.epf', 'missing/x.epf', path.join(root, 'x.epf')]) {
      expect((await invoke('cf_new_epf', { name: 'Тест', output })).toolContent.status, output).toBe('error');
    }
    for (const name of ['', '1Bad', 'Имя.epf', '../Тест']) {
      expect((await invoke('cf_new_epf', { name, output: 'x.epf' })).toolContent.status).toBe('error');
    }
    await fs.writeFile(path.join(root, 'Test.xml'), '<MetaDataObject><ExternalDataProcessor/></MetaDataObject>');
    await fs.mkdir(path.join(root, 'Test'));
    await fs.symlink(path.join(root, 'protected'), path.join(root, 'Test', 'Ext'), 'junction');
    expect((await invoke('cf_import', { path: 'Test.xml', output: 'x.epf' })).toolContent.content).toMatch(/ссылки/i);
    expect((await invoke('cf_new_epf', { name: 'A', output: 'x.epf' }, AbortSignal.abort())).toolContent.status).toBe('error');
    expect(build).not.toHaveBeenCalled();
    await fs.writeFile(path.join(root, 'file.cf'), 'placeholder');
    expect((await invoke('cf_export', { path: 'file.cf', output: 'out', format: 'unknown' })).toolContent.content).toMatch(/формат/);
  });

  it.each([['.cf', 'config'], ['.cfe', 'config/Configuration.xml']])('uses the correct %s source and only permits matching output', async (extension, source) => {
    const engine = new Unwrapper(() => 'unused');
    const { invoke } = cfTools(engine);
    const dir = path.join(root, 'config');
    await fs.mkdir(dir);
    const purpose = extension === '.cfe' ? '<ConfigurationExtensionPurpose>AddOn</ConfigurationExtensionPurpose>' : '';
    await fs.writeFile(path.join(dir, 'Configuration.xml'), '<MetaDataObject><Configuration>' + purpose + '</Configuration></MetaDataObject>');
    const wrong = await invoke('cf_import', { path: source, output: 'wrong.epf' });
    expect(wrong.toolContent.content).toContain(extension);
    const build = vi.spyOn(engine, 'buildFile').mockResolvedValue();
    const output = 'new' + extension;
    expect((await invoke('cf_import', { path: source, output })).toolContent.status).toBe('ok');
    expect(build).toHaveBeenCalledWith({ source: await fs.realpath(dir), extension },
      path.join(await fs.realpath(root), output), expect.any(AbortSignal));
  });

  it('cancels a running tool at its individual deadline', async () => {
    const registry = new ToolRegistry();
    const aborted = vi.fn();
    registry.register({
      definition: { name: 'slow', description: '', parameters: {} },
      readOnly: false, timeoutMs: 10,
      execute: (_, { signal }) => new Promise((_, reject) => {
        signal!.addEventListener('abort', () => { aborted(); reject(signal!.reason); });
      }),
    });
    const result = await registry.executeToolCall({ id: '1', function: { name: 'slow', arguments: '{}' } },
      { workspaceRoot: root, signal: new AbortController().signal });
    expect(result.status).toBe('timeout');
    expect(aborted).toHaveBeenCalledTimes(1);
  });

  it('requires an absolute executable path and keeps the shell out of CLI selection', () => {
    expect(() => resolveExecutable(root, 'cf-unwrapper')).toThrow(/абсолютный/);
    const file = path.join(root, 'custom.exe');
    expect(resolveExecutable(root, file)).toBe(file);
  });

  it('recognizes the configuration, extension and external roots and rejects nested objects', async () => {
    const config = path.join(root, 'Configuration.xml');
    await fs.writeFile(config, '\ufeff<MetaDataObject><Configuration uuid="a"/></MetaDataObject>');
    expect(await identifyXmlRoot(root)).toEqual({ source: root, extension: '.cf' });
    await fs.writeFile(config, '<MetaDataObject><Configuration><Properties><ConfigurationExtensionPurpose>AddOn</ConfigurationExtensionPurpose></Properties></Configuration></MetaDataObject>');
    expect(await identifyXmlRoot(config)).toEqual({ source: root, extension: '.cfe' });
    const xml = path.join(root, 'Test.xml');
    await fs.writeFile(xml, '<MetaDataObject><ExternalDataProcessor/></MetaDataObject>');
    expect(await identifyXmlRoot(xml)).toEqual({ source: xml, extension: '.epf' });
    await fs.writeFile(xml, '<MetaDataObject><Catalog/></MetaDataObject>');
    await expect(identifyXmlRoot(xml)).rejects.toThrow(/корневой XML/);
  });

  it('presents module labels with their owners, ignoring unrelated entries', () => {
    const tree = [
      'Пример', '  · Модуль сеанса [a.0]', '  · Справочная информация [a.1]',
      '  Общие модули (1)', '    Расчеты', '      · Модуль [b.0]',
    ].join('\r\n');
    expect(listModules(tree)).toEqual([
      { label: 'Пример · Модуль сеанса', description: '', entry: 'a.0' },
      { label: 'Расчеты · Модуль', description: 'Пример / Общие модули (1)', entry: 'b.0' },
    ]);
  });

  it('only exposes bounded read operations on workspace files, including via !tool()', async () => {
    const registry = new ToolRegistry();
    const engine = new Unwrapper(() => 'unused');
    const read = vi.spyOn(engine, 'read').mockResolvedValue('Сводка');
    registry.register(createCfReadTool(engine));
    const invoke = (args: Record<string, unknown>) =>
      registry.executeReadOnlyDirect('cf_read', args, { workspaceRoot: root });
    const file = path.join(root, 'Тест.CFE');
    await fs.writeFile(file, 'test');
    expect(await invoke({ path: 'Тест.CFE' })).toEqual({ status: 'ok', content: 'Сводка' });
    expect(read).toHaveBeenCalledWith(await fs.realpath(file), 'info', undefined, expect.objectContaining({ limit: 32_000 }));
    for (const args of [
      { path: 'Тест.CFE', action: 'export' }, { path: 'Тест.CFE', action: 'import' },
      { path: 'Тест.CFE', offset: -1 }, { path: file }, { path: '../test.cf' }, { path: 'file.txt' },
    ]) {
      expect((await invoke(args)).status).toBe('error');
    }
    const project = path.join(root, 'project');
    const sibling = path.join(root, 'other');
    await fs.mkdir(project);
    await fs.mkdir(sibling);
    await fs.writeFile(path.join(sibling, 'file.epf'), 'private');
    await fs.symlink(sibling, path.join(project, 'link'), 'junction');
    const outside = await registry.executeReadOnlyDirect('cf_read', { path: 'link/file.epf' }, { workspaceRoot: project });
    expect(outside.status).toBe('error');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('protects binary containers from text edits and rejects occupied destinations before execution', async () => {
    const guard = new ReadOnlyPathGuard([]);
    const engine = new Unwrapper(() => path.join(root, 'missing.exe'));
    for (const ext of ['CF', 'cfe', 'epf']) {
      expect(() => guard.assertWritable(root, path.join(root, 'Test.' + ext))).toThrow(/контейнеров/);
    }
    const file = path.join(root, 'Test.epf');
    await fs.writeFile(file, 'existing');
    await expect(engine.buildFile({ name: 'Test' }, file)).rejects.toThrow(/уже существует/);
    await expect(engine.exportXml(file, root, '2.21')).rejects.toThrow(/уже существует/);
    expect(await fs.readFile(file, 'utf8')).toBe('existing');
  });

  it('discards incomplete output on missing CLI or cancellation', async () => {
    const engine = new Unwrapper(() => path.join(root, 'missing.exe'));
    const target = path.join(root, 'result');
    await expect(engine.exportXml('test.cf', target, '2.20')).rejects.toThrow(/cfUnwrapperPath/);
    await expect(engine.buildFile({ name: 'Test' }, target + '.epf', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(await fs.readdir(root)).toEqual([]);
  });
});

const bundled = path.resolve('dist/bin/win32-x64/cf-unwrapper.exe');
const binary = process.env.CF_UNWRAPPER_EXE || (process.platform === 'win32' && existsSync(bundled) ? bundled : '');
describe.skipIf(!binary)('cf-unwrapper CLI', () => {
  const engine = new Unwrapper(() => binary);
  it('publishes only complete XML trees, follows read-only globs and refuses to overwrite an original EPF', async () => {
    const { invoke } = cfTools(engine, ['protected-xml/**/*.xml']);
    const name = 'ПробаКента';
    const file = 'Original.epf';
    const created = await invoke('cf_new_epf', { name, output: file });
    expect(created.toolContent.status).toBe('ok');
    const original = await fs.readFile(path.join(root, file));
    const rejected = await invoke('cf_export', { path: file, output: 'protected-xml' });
    expect(rejected.toolContent.content).toContain('mate1c.readOnlyPaths');
    expect(await fs.readdir(root)).toEqual([file]);
    const exported = await invoke('cf_export', { path: file, output: 'src', format: '2.20' });
    expect(exported.meta?.filePath).toBe('src/ПробаКента.xml');
    expect(exported.toolContent.content).toContain('path="src/ПробаКента.xml"');
    expect(await fs.readFile(path.join(root, 'src', name + '.xml'), 'utf8')).toContain('version="2.20"');
    const refused = await invoke('cf_import', { path: exported.meta!.filePath, output: file });
    expect(refused.toolContent.content).toMatch(/уже существует/);
    expect(await fs.readFile(path.join(root, file))).toEqual(original);
  });

  it('round-trips EPF, reads BSL, paginates and searches through the chat tool', async () => {
    const source = path.join(root, 'Обработка & тест.epf');
    await engine.buildFile({ name: 'ТестКента' }, source);
    for (const format of xmlFormats) {
      const folder = path.join(root, format);
      await engine.exportXml(source, folder, format);
      expect(await fs.readFile(path.join(folder, 'ТестКента.xml'), 'utf8')).toContain('version="' + format + '"');
    }
    const folder = path.join(root, '2.21');
    const ext = path.join(folder, 'ТестКента', 'Ext');
    await fs.mkdir(ext, { recursive: true });
    await fs.writeFile(path.join(ext, 'ObjectModule.bsl'), '\ufeffПроцедура ПроверитьКента() Экспорт\r\nКонецПроцедуры\r\n');
    const file = path.join(root, 'rebuilt.epf');
    await engine.buildFile(await identifyXmlRoot(path.join(folder, 'ТестКента.xml')), file);
    expect(await engine.read(file, 'verify')).toContain('совпало записей');
    const [module] = listModules(await engine.read(file, 'tree'));
    const text = await engine.read(file, 'module', module.entry);
    expect(text).toContain('ПроверитьКента');
    const page = await engine.read(file, 'module', module.entry, { offset: 2, limit: 5 });
    expect(page).toContain(text.slice(2, 7));
    expect(page).toContain('offset=7');
    const registry = new ToolRegistry();
    registry.register(createCfReadTool(engine));
    const match = await registry.executeReadOnlyDirect('cf_read',
      { path: 'rebuilt.epf', action: 'search', query: 'ПроверитьКента' }, { workspaceRoot: root });
    expect(match.content).toContain(':1: Процедура ПроверитьКента');
  });
});
