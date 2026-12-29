import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import JSZip from 'jszip';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { edtArchive, writeArchive } from '../src/tools/edtArchive';
import { EditRollbackStack, ReadOnlyPathGuard } from '../src/tools/fileTracker';

vi.mock('vscode', () => ({}));
let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-zip-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it('preserves source timestamps and excludes private data even when default exclusions are disabled', async () => {
  const src = path.join(root, 'src');
  const file = path.join(src, 'Module.bsl');
  const archive = path.join(root, 'module.zip');
  const guard = new ReadOnlyPathGuard([]);
  const stack = new EditRollbackStack();
  const ctx = { workspaceRoot: root };
  await fs.mkdir(path.join(src, '.kent'), { recursive: true });
  await fs.writeFile(path.join(src, '.kent', 'private.txt'), 'private');
  await fs.writeFile(path.join(src, 'data.1cd'), 'binary');
  await fs.writeFile(file, 'Тест');
  await fs.utimes(file, 1767225600, 1767225600);
  const args = { path: archive, paths: [src], exclude_defaults: false };
  const created = await writeArchive(true, args, ctx, guard, stack);
  const bytes = await fs.readFile(archive);
  expect(JSON.parse(created.content)).toMatchObject({ entries: 1, bytes: 8, compressed_bytes: bytes.length });
  expect(await edtArchive(false, { path: archive }, ctx)).toMatchObject({
    entry_count: 1, entries: [{ path: 'src/Module.bsl', modified_at: '2026-01-01T00:00:00Z' }],
  });
  await expect(writeArchive(true, { ...args, overwrite: true }, ctx, guard, stack)).rejects.toThrow('Перезапись');
  expect(await fs.readFile(archive)).toEqual(bytes);
});

it('rejects oversized ZIP batches and links before writing any output', async () => {
  const ctx = { workspaceRoot: root };
  const guard = new ReadOnlyPathGuard([]);
  const stack = new EditRollbackStack();
  const src = path.join(root, 'src');
  const archive = path.join(root, 'batch.zip');
  const destination = path.join(root, 'out');
  await fs.mkdir(src);
  await fs.symlink(root, path.join(src, 'loop'), 'junction');
  const args = { path: archive, paths: [src] };
  await expect(writeArchive(true, args, ctx, guard, stack)).rejects.toThrow('Ссылки');
  await expect(fs.stat(archive)).rejects.toMatchObject({ code: 'ENOENT' });
  await fs.unlink(path.join(src, 'loop'));
  for (let i = 0; i < 41; i++) await fs.writeFile(path.join(src, i + '.txt'), 'data');
  await writeArchive(true, args, ctx, guard, stack);
  await expect(writeArchive(false, { path: archive, destination }, ctx, guard, stack)).rejects.toThrow('40 файлов');
  await expect(fs.stat(destination)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(stack.size).toBe(1);
});

it('enforces the 32 MiB source budget before compression', async () => {
  const file = path.join(root, 'large.bin');
  const archive = path.join(root, 'large.zip');
  await fs.writeFile(file, '');
  await fs.truncate(file, 32 * 1024 * 1024 + 1);
  await expect(writeArchive(true, { path: archive, paths: [file] }, { workspaceRoot: root },
    new ReadOnlyPathGuard([]), new EditRollbackStack())).rejects.toThrow('32 МБ');
  await expect(fs.stat(archive)).rejects.toMatchObject({ code: 'ENOENT' });
});

async function extractedPair(second: string) {
  const archive = path.join(root, 'pair.zip');
  const destination = path.join(root, 'out');
  const zip = new JSZip();
  zip.file('first.bsl', 'original');
  zip.file(second, 'second', { createFolders: false, unixPermissions: second === 'link' ? 0o120777 : 0o100644 });
  await fs.writeFile(archive, await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' }));
  return { path: archive, destination };
}

it.each(['../escape.bsl', '.kent/project.json', 'FIRST.bsl', 'first.bsl/nested', 'link'])(
  'rejects an unsafe second entry %s without extracting the first', async second => {
    const args = await extractedPair(second);
    const stack = new EditRollbackStack();
    await expect(writeArchive(false, args, { workspaceRoot: root }, new ReadOnlyPathGuard([]), stack)).rejects.toThrow();
    expect(await fs.readdir(root)).toEqual(['pair.zip']);
    expect(stack.size).toBe(0);
  });

it.each([false, true])('rolls back an interrupted batch unless a user edited the first file (edited=%s)', async edited => {
  const args = await extractedPair('second.bsl');
  const first = path.join(args.destination, 'first.bsl');
  const second = path.join(args.destination, 'second.bsl');
  const stack = new EditRollbackStack();
  const ctx = { workspaceRoot: root, validateWrite: async (file: string) => {
    if (file !== second) return;
    expect(await fs.readFile(first, 'utf8')).toBe('original');
    if (edited) await fs.writeFile(first, 'modified');
    throw new Error('interrupted');
  } };
  await expect(writeArchive(false, args, ctx, new ReadOnlyPathGuard([]), stack)).rejects.toThrow('interrupted');
  await expect(fs.stat(second)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(stack.size).toBe(edited ? 1 : 0);
  if (edited) expect(await fs.readFile(first, 'utf8')).toBe('modified');
  else await expect(fs.stat(first)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('refuses a destination replaced by a junction during validation', async () => {
  const args = await extractedPair('second.bsl');
  const protectedDir = path.join(root, 'protected');
  await fs.mkdir(protectedDir);
  const ctx = { workspaceRoot: root, validateWrite: vi.fn().mockImplementationOnce(async () => {
    await fs.symlink(protectedDir, args.destination, 'junction');
  }) };
  const guard = new ReadOnlyPathGuard(['protected/**']);
  await expect(writeArchive(false, args, ctx, guard, new EditRollbackStack())).rejects.toThrow('Ссылки');
  expect(await fs.readdir(protectedDir)).toEqual([]);
});
