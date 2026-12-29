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
  await expect(edtMetadataLookup('1C_GetObject', { object_id: 42 }, { workspaceRoot: root })).rejects.toThrow('BM');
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

it('does not forward unsupported EDT parameters or invalid batches to the writer', async () => {
  const execute = vi.fn();
  const tool = { execute, definition: { name: '1c_edit_metadata', description: '', parameters: {} }, readOnly: false };
  const args = { project_name: 'Demo', operation: 'addObjectAttribute', type: 'String', object_name: 'Catalog.Products', name: 'Code' };
  for (const extra of [{ verify: true }, { operations: [] }, { operations: [args] }, { non_negative: true }, { name: '' }]) {
    await expect(edtMetadata({ ...args, ...extra }, { workspaceRoot: root }, tool)).rejects.toThrow();
  }
  expect(execute).not.toHaveBeenCalled();
});
