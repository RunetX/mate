import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runEnterprise } from '../src/project/enterprise';
import type { Binding } from '../src/project/model';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));

const exe = path.resolve('Program Files', '1cv8', '8.3.27.2342', 'bin', '1cv8.exe');
const binding: Binding = {
  id: 'test', type: 'file', role: 'test', mode: 'strict', provider: 'designer',
  label: 'Тест', exe, address: path.resolve('Новая база 1С'),
};
class Client extends EventEmitter {
  pid: number | undefined = 555;
  exitCode: number | null = null;
  signalCode = null;
  unref = vi.fn();
  kill = vi.fn();
}
let child: Client;
let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-launch-test-'));
  for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, root);
  vi.useFakeTimers();
  child = new Client();
  spawn.mockReset().mockReturnValue(child);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
});

async function copyPath() {
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
  const args = spawn.mock.calls[0][1] as string[];
  return args.at(-1)!;
}

it('запускает интерактивный клиент вне VS Code, после старта отмена его не закрывает', async () => {
  const ac = new AbortController();
  const result = runEnterprise(binding, undefined, ac.signal);
  expect(spawn).toHaveBeenCalledWith(exe, ['ENTERPRISE', '/F' + binding.address], {
    cwd: path.dirname(exe), shell: false, detached: true, windowsHide: false, stdio: 'ignore',
  });
  vi.runAllTimers();
  expect(await result).toBe(child.pid);
  expect(child.unref).toHaveBeenCalledOnce();
  ac.abort();
  expect(child.kill).not.toHaveBeenCalled();
});

it.each(['epf', 'ERF'])('серверный запуск с внешним объектом %s и интерактивным вводом пароля', async ext => {
  const file = path.join(root, 'Проверка 1С.' + ext);
  const bytes = Buffer.from('Проверено');
  await fs.writeFile(file, 'Подмена');
  const server = {
    ...binding, type: 'server' as const, address: 'host:1541\\base', user: 'Имя входа',
    password: 'SECRET', args: ['/C', 'arbitrary'],
  };
  const result = runEnterprise(server, { file, bytes }, undefined, true);
  const copy = await copyPath();
  expect(path.basename(copy)).toBe(path.basename(file));
  expect(path.dirname(copy)).not.toBe(root);
  expect(path.dirname(path.dirname(copy))).toBe(root);
  expect(await fs.readFile(copy)).toEqual(bytes);
  if (process.platform !== 'win32') expect((await fs.stat(copy)).mode & 0o777).toBe(0o600);
  vi.runAllTimers();
  expect(await result).toBe(child.pid);
  expect(spawn).toHaveBeenCalledWith(exe,
    ['ENTERPRISE', '/S' + server.address, '/WA-', '/N' + server.user, '/Execute', copy],
    expect.objectContaining({ windowsHide: true, shell: false }));
  expect(await fs.readFile(copy)).toEqual(bytes);
  child.emit('exit', 0);
  await vi.waitFor(async () => expect(await fs.readdir(root)).toEqual([path.basename(file)]));
  expect(await fs.readFile(file, 'utf8')).toBe('Подмена');
});

it('проверяет аргументы до запуска', async () => {
  for (const invalid of [
    { exe: '1cv8.exe' }, { exe: path.resolve('other.exe') }, { address: 'relative' },
    { address: binding.address + ';Ref=abc' }, { user: 'name" /P123' },
    { type: 'server' as const, address: 'host\\db /C' },
  ]) await expect(runEnterprise({ ...binding, ...invalid }, undefined)).rejects.toThrow();
  const bytes = Buffer.from('data');
  for (const file of ['relative.epf', path.resolve('object.cf'), path.resolve('a"b.epf'), path.join(root, 'stream:b.epf')])
    await expect(runEnterprise(binding, { file, bytes })).rejects.toThrow('EPF');
  if (process.platform === 'win32')
    await expect(runEnterprise(binding, { file: '/Cextra.epf', bytes })).rejects.toThrow('EPF');
  expect(spawn).not.toHaveBeenCalled();
});

it.each(['exit', 'error', 'throw', 'abort'])('убирает приватную копию при прерванном старте (%s)', async reason => {
  const ac = new AbortController();
  const object = { file: path.join(root, 'data.epf'), bytes: Buffer.from('data') };
  if (reason === 'throw') spawn.mockImplementationOnce(() => { throw Error('SECRET'); });
  const result = runEnterprise(binding, object, ac.signal);
  if (reason !== 'throw') {
    expect(await fs.readFile(await copyPath())).toEqual(object.bytes);
    if (reason === 'abort') ac.abort();
    else if (reason === 'exit') child.emit('exit', 1);
    else child.emit('error', Error('SECRET'));
  }
  await expect(result).rejects.toThrow(/^(Клиент|Не удалось|This operation was aborted)/);
  expect(await fs.readdir(root)).toEqual([]);
});

it.each(['false', 'throw'])('повторно проверяет разрешение перед передачей файла 1С (%s)', async reason => {
  const valid = vi.fn(() => {
    if (reason === 'throw') throw Error('SECRET');
    return false;
  });
  await expect(runEnterprise(binding, {
    file: path.join(root, 'Проверка.epf'), bytes: Buffer.from('data'), valid,
  })).rejects.toThrow('Проект или права изменились');
  expect(valid).toHaveBeenCalledOnce();
  expect(spawn).not.toHaveBeenCalled();
  expect(await fs.readdir(root)).toEqual([]);
});

it('не удаляет соседние файлы в каталоге приватной копии', async () => {
  const result = runEnterprise(binding, { file: path.join(root, 'Report.erf'), bytes: Buffer.from('data') });
  const copy = await copyPath();
  const extra = path.join(path.dirname(copy), 'other.txt');
  await fs.writeFile(extra, 'keep');
  child.emit('exit', 1);
  await expect(result).rejects.toThrow('завершился');
  expect(await fs.readdir(path.dirname(copy))).toEqual(['other.txt']);
  expect(await fs.readFile(extra, 'utf8')).toBe('keep');
});

it('не раскрывает путь и реквизиты при ошибке подготовки файла', async () => {
  for (const key of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(key, path.join(root, 'SECRET'));
  await expect(runEnterprise(binding, {
    file: path.join(root, 'Private.epf'), bytes: Buffer.from('data'),
  })).rejects.toThrow(/^Не удалось подготовить копию внешнего объекта для запуска 1С$/);
  expect(spawn).not.toHaveBeenCalled();
});

it.each([0, 1, null])('расценивает ранний выход (%s) как неуспешный запуск', async code => {
  const result = runEnterprise(binding, undefined);
  child.emit('exit', code);
  await expect(result).rejects.toThrow('завершился при запуске');
  expect(vi.getTimerCount()).toBe(0);
});

it('не сообщает об успехе без PID, не раскрывает реквизиты при ошибке запуска', async () => {
  child.pid = undefined;
  const missing = runEnterprise(binding, undefined);
  vi.runAllTimers();
  await expect(missing).rejects.toThrow('Не удалось запустить');
  const failure = new Error('SECRET');
  const result = runEnterprise(binding, undefined);
  child.emit('error', failure);
  await expect(result).rejects.toThrow(/^Не удалось запустить 1С:Предприятие$/);
  spawn.mockImplementationOnce(() => { throw failure; });
  await expect(runEnterprise(binding, undefined)).rejects.toThrow(/^Не удалось запустить 1С:Предприятие$/);
  expect(vi.getTimerCount()).toBe(0);
});

it('учитывает отмену до запуска и во время проверки старта', async () => {
  const ac = new AbortController();
  const result = runEnterprise(binding, undefined, ac.signal);
  ac.abort(new Error('Отменено'));
  await expect(result).rejects.toThrow('Отменено');
  expect(child.kill).toHaveBeenCalledOnce();
  await expect(runEnterprise(binding, undefined, ac.signal)).rejects.toThrow('Отменено');
  expect(spawn).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
