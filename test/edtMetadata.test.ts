import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { edtMetadata, edtMetadataLookup } from '../src/tools/edtMetadata';

vi.mock('vscode', () => ({ workspace: { textDocuments: [], isTrusted: true } }));

let root: string, temp: string;
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-metadata-'));
  root = path.join(temp, 'Demo');
  await fs.mkdir(root);
});
afterEach(async () => { await fs.rm(temp, { recursive: true, force: true }); });

const find = (args: Record<string, unknown>) => edtMetadataLookup('1C_Find', {
  search_query: 'Trace', project_names: ['Demo'], in: ['modules'], ...args,
}, { workspaceRoot: root });

it('reports UTF-16 offsets, match case and pages without reading other folders or following links', async () => {
  const file = path.join(root, 'Example.bsl');
  await fs.writeFile(file, '// trace\r\n// 🔎 Trace\r\n');
  await fs.writeFile(path.join(temp, 'secret.bsl'), 'Trace secret');
  await fs.symlink(temp, path.join(root, 'other'), 'junction');
  const page = await find({ max_count: 1 });
  expect(page.content).toContain('Showing 1 of 2 matches; pass first_index=1 for the next page.\n');
  const last = await find({ first_index: 1 });
  expect(JSON.parse(last.content)).toEqual([{
    path: file, fragment_offset: 6, match_length: 5, file_offset: 16, line_number: 2,
    text_fragment: '// 🔎 Trace', type: 'Text file', project_name: 'Demo',
  }]);
  expect((await find({ match_case: true })).content).toBe(last.content);
  expect((await find({ in: ['metadata'] })).content).toBe('[]');
});

it('only infers an open 1C project and never interprets BM ids as file names', async () => {
  await expect(find({ project_names: [] })).rejects.toThrow('No 1C project is open');
  await fs.writeFile(path.join(root, '.project'),
    '<projectDescription><name>Demo</name><natures><nature>com._1c.g5.v8.dt.core.V8ConfigurationNature</nature></natures></projectDescription>');
  expect((await find({ project_names: [] })).content).toContain('searched the only applicable project "Demo".\n[]');
  await expect(edtMetadataLookup('1C_GetObject', { object_id: 42 }, { workspaceRoot: root }))
    .rejects.toThrow('Object not found: 42 in project Demo.');
  await expect(edtMetadataLookup('1C_GetObject', { object_id: '../secret' }, { workspaceRoot: root }))
    .rejects.toThrow('Cannot deserialize arguments');
});

it('retains local XML matches without inventing an EDT object id', async () => {
  await fs.writeFile(path.join(root, 'Configuration.xml'), '<Configuration><Name>Demo</Name></Configuration>');
  await fs.mkdir(path.join(root, 'Catalogs'));
  await fs.writeFile(path.join(root, 'Catalogs/Trace.xml'), '<Catalog><Name>Trace</Name></Catalog>');
  const matches = JSON.parse((await find({ in: ['metadata'] })).content);
  expect(matches).toContainEqual({ value_offset: 9, match_length: 5, property_value: 'Catalogs.Trace',
    type: 'Text in 1C model', project_name: 'Demo' });
  expect(matches[0]).not.toHaveProperty('object_id');
});

it('uses the local 1C_Find id for a real, top-level .mdo and rechecks its path on every read', async () => {
  await fs.mkdir(path.join(root, 'src', 'Configuration'), { recursive: true });
  await fs.writeFile(path.join(root, 'src/Configuration/Configuration.mdo'), '<Configuration><name>Demo</name></Configuration>');
  const folder = path.join(root, 'src/CommonModules/Trace');
  const file = path.join(folder, 'Trace.mdo');
  await fs.mkdir(folder, { recursive: true });
  const xml = '<mdclass:CommonModule xmlns:mdclass="http://g5.1c.ru/v8/dt/metadata/mdclass" uuid="00000000-0000-4000-8000-000000000754">' +
    '<name>Trace</name><comment>A &amp; B</comment><synonym><key>ru</key><value>Поиск</value></synonym></mdclass:CommonModule>';
  await fs.writeFile(file, xml);
  const [hit] = JSON.parse((await find({ in: ['metadata'] })).content);
  expect(hit.object_id).toBe(208735424299081);
  expect(hit.top_object_id).toBe(hit.object_id);
  const read = (project_name?: string) => edtMetadataLookup('1C_GetObject', { object_id: hit.object_id, project_name },
    { workspaceRoot: root });
  const { content } = await read('Demo');
  expect(content).toContain('A \\u0026 B');
  expect(JSON.parse(content)).toMatchObject({
    fqn: 'CommonModule.Trace', path: file, top_object_id: hit.object_id,
    object_model: { name: 'Trace', type: 'CommonModule', comment: 'A & B', synonym: { ru: 'Поиск' } },
  });
  expect((await read()).content).toContain('used the only applicable project "Demo".');
  await expect(read('Other')).rejects.toThrow();
  await fs.unlink(file);
  const outside = path.join(temp, 'outside.mdo');
  await fs.writeFile(outside, xml);
  await fs.link(outside, file);
  await expect(read()).rejects.toThrow();
  await fs.unlink(file);
  await fs.rmdir(folder);
  await fs.symlink(temp, folder, 'junction');
  await expect(read()).rejects.toThrow();
});

it.each(['.', 'src/cf', 'cf', 'src'])('reads the top-level Configurator object in %s from a Find ID', async dir => {
  const source = path.join(root, dir);
  await fs.mkdir(path.join(source, 'Catalogs'), { recursive: true });
  await fs.writeFile(path.join(source, 'Configuration.xml'), '<Configuration><Name>Demo</Name></Configuration>');
  await fs.writeFile(path.join(source, 'Catalogs/Trace.xml'),
    '<MetaDataObject><Catalog uuid="00000000-0000-4000-8000-000000000001"><Properties><Name>Trace</Name>' +
    '<Synonym><v8:item><v8:lang>ru</v8:lang><v8:content>След</v8:content></v8:item></Synonym></Properties>' +
    '<ChildObjects><Attribute uuid="00000000-0000-4000-8000-000000000002"><Properties><Name>Nested</Name>' +
    '</Properties></Attribute></ChildObjects></Catalog></MetaDataObject>');
  const [hit] = JSON.parse((await find({ in: ['metadata'] })).content);
  const { content } = await edtMetadataLookup('1C_GetObject', {
    project_name: 'Demo', object_id: String(hit.object_id),
  }, { workspaceRoot: root });
  expect(JSON.parse(content).object_model).toMatchObject({
    id: '00000000-0000-4000-8000-000000000001', name: 'Trace', type: 'Catalog', synonym: { ru: 'След' },
  });
});

it('does not forward unsupported EDT parameters or invalid batches to the writer', async () => {
  const execute = vi.fn();
  const tool = { execute, definition: { name: '1c_edit_metadata', description: '', parameters: {} }, readOnly: false };
  const args = { project_name: 'Demo', operation: 'addObjectAttribute', type: 'String', object_name: 'Catalog.Products', name: 'Code' };
  for (const extra of [{ verify: true }, { operations: [] }, { operations: [args] }, { non_negative: true }, { name: '' }]) {
    await expect(edtMetadata({ ...args, ...extra }, { workspaceRoot: root }, tool)).rejects.toThrow();
  }
  expect(execute).not.toHaveBeenCalled();
});
