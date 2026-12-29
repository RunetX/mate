import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DiffPreviewManager } from '../src/editor/diffPreview';
import { createEditTools } from '../src/tools/editTools';
import { WriteRefusals } from '../src/tools/edtMutations';
import { edtRegistry } from '../src/tools/edtTools';
import { EditRollbackStack, FileModificationTracker, ReadOnlyPathGuard } from '../src/tools/fileTracker';
import { ToolRegistry } from '../src/tools/registry';

const host = vi.hoisted(() => ({
  trusted: true, dirty: '', preview: vi.fn(), confirm: vi.fn(), open: vi.fn(),
}));
vi.mock('vscode', () => ({
  workspace: {
    get isTrusted() { return host.trusted; },
    get textDocuments() {
      return host.dirty ? [{ uri: { scheme: 'file', fsPath: host.dirty }, isDirty: true }] : [];
    },
    openTextDocument: host.open,
  },
  Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath }) },
  window: { showWarningMessage: host.confirm, showTextDocument: vi.fn() },
  commands: {},
  languages: {},
}));

const original = 'Один\r\nДва\r\nДва\r\n';
const operations = ['Write', 'Edit', 'Delete'];
let temp: string, root: string, file: string, registry: ToolRegistry, rollback: EditRollbackStack;
let readOnly: boolean, canWrite: boolean, rules: string[];

beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-edt-mutations-'));
  root = path.join(temp, 'Demo');
  await fs.mkdir(root);
  file = path.join(root, 'example.txt');
  await fs.writeFile(file, original);
  canWrite = host.trusted = true;
  readOnly = false;
  rules = [];
  host.dirty = '';
  host.preview.mockReset().mockResolvedValue(true);
  host.confirm.mockReset().mockResolvedValue('Удалить файл');
  host.open.mockClear();
  rollback = new EditRollbackStack();
  const deps = {
    diffPreview: { previewAndConfirm: host.preview } as unknown as DiffPreviewManager,
    fileTracker: new FileModificationTracker(), rollbackStack: rollback, readOnlyGuard: new ReadOnlyPathGuard(() => rules),
  };
  const base = new ToolRegistry();
  for (const tool of createEditTools(deps)) base.register(tool);
  registry = await edtRegistry(base, { root, ...deps, canWrite: () => canWrite, readOnly: () => readOnly });
});

afterEach(async () => { await fs.rm(temp, { recursive: true, force: true }); });

// Exercise the inner tool after the controller's decision. The separate
// mutation batch checks that Auto asks for Delete before passing autoApprove.
async function run(name: string, autoApprove = false, target = file, signal?: AbortSignal) {
  const args = name === 'Write' ? { content: 'Запись', overwrite: true }
    : name === 'Edit' ? { old_content: 'Два', new_content: 'Три', occurrence: 2 } : {};
  const call = { id: 'edit', function: { name, arguments: JSON.stringify({ path: target, ...args }) } };
  expect(registry.isCallReadOnly(call)).toBe(false);
  return registry.executeToolCallWithMeta(call, { workspaceRoot: root, autoApprove, signal });
}

async function unchanged(expected = original) {
  expect(await fs.readFile(file, 'utf8')).toBe(expected);
  expect(rollback.size).toBe(0);
  expect(host.open).not.toHaveBeenCalled();
}

it.each(operations)('%s honors refusal of its own preview or delete confirmation', async name => {
  host.preview.mockResolvedValue(false);
  host.confirm.mockResolvedValue(undefined);
  const result = await run(name);
  expect(result.toolContent.status).toBe('rejected');
  expect(name === 'Delete' ? host.confirm : host.preview).toHaveBeenCalledTimes(1);
  await unchanged();
});

it.each(operations)('%s rechecks the file after confirmation', async name => {
  const external = async () => { await fs.writeFile(file, 'changed'); };
  host.preview.mockImplementation(async () => { await external(); return true; });
  host.confirm.mockImplementation(async () => { await external(); return 'Удалить файл'; });
  expect((await run(name)).toolContent.status).toBe('error');
  await unchanged('changed');
});

it('never replaces a file created externally while an initial Write is being reviewed', async () => {
  const fresh = path.join(root, 'new.txt');
  host.preview.mockImplementation(async () => { await fs.writeFile(fresh, 'external'); return true; });
  expect((await run('Write', false, fresh)).toolContent.status).toBe('error');
  expect(await fs.readFile(fresh, 'utf8')).toBe('external');
  await unchanged();
});

it('detects a switch to read-only mode and cancellation during the diff preview', async () => {
  host.preview.mockImplementationOnce(async () => { readOnly = true; return true; });
  expect((await run('Edit')).toolContent.status).toBe('error');
  readOnly = false;
  const controller = new AbortController();
  host.preview.mockImplementationOnce(async () => { controller.abort(); return true; });
  expect((await run('Edit', false, file, controller.signal)).toolContent.status).toBe('error');
  await unchanged();
});

it.each(operations)('approved %s still checks mode, project access, trust, unsaved changes and protected paths', async name => {
  const refused = async (target = file) => {
    expect((await run(name, true, target)).toolContent.status).toBe('error');
    await unchanged();
  };
  readOnly = true;
  await refused();
  readOnly = false;
  canWrite = false;
  await refused();
  canWrite = true;
  host.trusted = false;
  await refused();
  host.trusted = true;
  host.dirty = file;
  await refused();
  host.dirty = '';
  rules.push('example.txt');
  await refused();
  rules.length = 0;
  await fs.mkdir(path.join(root, '.kent'));
  for (const target of [path.join(root, '.kent', 'private.txt'), path.join(temp, 'outside.txt')]) {
    await fs.writeFile(target, original);
    await refused(target);
    expect(await fs.readFile(target, 'utf8')).toBe(original);
  }
  const alias = path.join(root, 'alias.txt');
  await fs.link(file, alias);
  await refused(alias);
  expect(host.preview).not.toHaveBeenCalled();
  expect(host.confirm).not.toHaveBeenCalled();
});

it.each(operations)('approved %s records an undo entry without a second confirmation', async name => {
  const result = await run(name, true);
  expect(result.toolContent.status).toBe('ok');
  expect(result.meta?.rollbackId).toBeTruthy();
  expect(host.preview).not.toHaveBeenCalled();
  expect(host.confirm).not.toHaveBeenCalled();
  if (name === 'Delete') await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  else expect(await fs.readFile(file, 'utf8')).toBe(name === 'Write' ? 'Запись' : 'Один\r\nДва\r\nТри\r\n');
  expect((await rollback.rollbackLast()).ok).toBe(true);
  expect(await fs.readFile(file, 'utf8')).toBe(original);
});

it('protects a refused overwrite for thirty minutes in the same dialog only', () => {
  const guard = new WriteRefusals();
  const refusal = guard.forDialog('one', file);
  const timer = vi.spyOn(performance, 'now').mockReturnValue(100);
  try {
    refusal.refused();
    expect(() => guard.forDialog('two', file).checkDelete('', file)).not.toThrow();
    expect(() => guard.forDialog('one', file + '.bak').checkDelete('', file)).not.toThrow();
    expect(() => guard.forDialog('one', file.toUpperCase()).checkDelete('обнови', file)).toThrow('was not deleted');
    for (const question of ['УДАЛИ файл', 'Удалите его', 'удалить', 'Delete the file', 'remove this file']) {
      expect(() => refusal.checkDelete(question, file)).not.toThrow();
    }
    timer.mockReturnValue(100 + 30 * 60_000);
    expect(() => refusal.checkDelete('удалитьЛишнее', file)).toThrow('was not deleted');
    timer.mockReturnValue(101 + 30 * 60_000);
    expect(() => refusal.checkDelete('', file)).not.toThrow();
    refusal.refused();
    guard.clear();
    expect(() => refusal.checkDelete('', file)).not.toThrow();
  } finally {
    timer.mockRestore();
  }
});
