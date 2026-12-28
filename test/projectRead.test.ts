import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { inspectTree } from '../src/project/model';

vi.mock('node:fs/promises', async importOriginal => {
  const real = await importOriginal<typeof fs>();
  return { ...real, readFile: vi.fn(real.readFile) };
});
let root: string;
const read = vi.mocked(fs.readFile);
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-read-'));
  await fs.writeFile(path.join(root, 'Configuration.xml'), '<Configuration/>');
  read.mockClear();
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

it('перечитывает только недоступный файл после снятия временной блокировки', async () => {
  read.mockRejectedValueOnce(Object.assign(new Error('locked'), { code: 'EBUSY' }));
  const result = await inspectTree(root);
  expect(result.root.files['Configuration.xml']).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(2);
});

it('отмена во время блокировки останавливает чтение', async () => {
  const ac = new AbortController();
  read.mockImplementationOnce(async () => {
    ac.abort();
    throw Object.assign(new Error('locked'), { code: 'EBUSY' });
  });
  await expect(inspectTree(root, ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(read).toHaveBeenCalledOnce();
});

it('сообщает о постоянной ошибке без повторов', async () => {
  read.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
  await expect(inspectTree(root)).rejects.toThrow('denied');
  expect(read).toHaveBeenCalledOnce();
});
