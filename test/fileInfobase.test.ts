import { EventEmitter } from 'node:events';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFileInfobase } from '../src/project/fileInfobase';
import { canCopyTestBase } from '../src/project/infobases';
import { designerIssue } from '../src/project/providers';
import type { Binding } from '../src/project/model';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), spawn }));

let root: string, directory: string, file: string, exe: string, xml: string;
const log = 'Секретные данные Конфигуратора';
const kill = vi.fn();
function simulateExit(code: number) {
  const child = new EventEmitter();
  queueMicrotask(() => child.emit('close', code));
  return child;
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-1c-'));
  directory = path.join(root, 'Новая база 1С');
  file = path.join(directory, '1Cv8.1CD');
  exe = path.join(root, 'Program Files', '1cv8.exe');
  xml = path.join(root, 'Копия XML');
  kill.mockClear();
  spawn.mockReset().mockImplementation((_exe: string, args: string[]) => {
    writeFileSync(args.at(-1)!, log);
    if (args[0] === 'CREATEINFOBASE') writeFileSync(file, '1CDBMSV8');
    return simulateExit(0);
  });
});
afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(root, { recursive: true, force: true });
});

it('создаёт новую файловую базу и применяет только переданную копию XML', async () => {
  await createFileInfobase(exe, directory, xml);
  const options = { cwd: directory, windowsHide: true, shell: false, stdio: 'ignore' };
  const flags = ['/DisableStartupDialogs', '/DisableStartupMessages', '/Out', path.join(directory, 'out.log')];
  expect(spawn.mock.calls).toEqual([
    [exe, ['CREATEINFOBASE', 'File=.;', ...flags], options],
    [exe, ['DESIGNER', '/F' + directory, '/LoadConfigFromFiles', xml, '/UpdateDBCfg', '-Dynamic-', ...flags], options],
  ]);
  expect(await fs.readdir(directory)).toEqual(['1Cv8.1CD']);
});

it('оставляет пустую базу, если загрузка выключена', async () => {
  await createFileInfobase(exe, directory, undefined);
  expect(spawn).toHaveBeenCalledOnce();
  expect(await fs.readdir(directory)).toEqual(['1Cv8.1CD']);
});

it('восстанавливает данные только в новую базу и применяет XML после восстановления', async () => {
  const backup = { file: path.join(root, 'copy.dt'), check: vi.fn() };
  await createFileInfobase(exe, directory, xml, undefined, backup);
  expect(backup.check).toHaveBeenCalledTimes(3);
  expect(spawn.mock.calls.map(call => call[1].slice(0, 4))).toEqual([
    ['CREATEINFOBASE', 'File=.;', '/DisableStartupDialogs', '/DisableStartupMessages'],
    ['DESIGNER', '/F' + directory, '/RestoreIB', backup.file],
    ['DESIGNER', '/F' + directory, '/LoadConfigFromFiles', xml],
  ]);
});

it('прерывает восстановление при смене источника и удаляет незавершённую новую базу', async () => {
  const check = vi.fn().mockReturnValueOnce(undefined).mockImplementation(() => { throw Error('Источник изменён'); });
  await expect(createFileInfobase(exe, directory, xml, undefined, { file: path.join(root, 'copy.dt'), check }))
    .rejects.toThrow('Источник изменён');
  expect(spawn).toHaveBeenCalledOnce();
  await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('не предлагает копирование рабочих, защищённых, серверных баз и баз с учётными данными', () => {
  const base: Binding = { id: 'test', label: 'Demo', role: 'test', address: directory, mode: 'strict',
    type: 'file', provider: 'designer', exe };
  expect(canCopyTestBase(base)).toBe(true);
  for (const patch of [{ type: 'server' }, { role: 'production' }, { role: 'dev' }, { mode: 'read' },
    { address: directory + ';Usr=secret' }, { user: 'tester' }, { exe: undefined }] as Partial<Binding>[]) {
    expect(canCopyTestBase({ ...base, ...patch })).toBe(false);
  }
});

it('показывает причину сбоя без строк и реквизитов из журнала', () => {
  for (const [reason, expected] of [['Ошибка монопольной блокировки', 'монопольный доступ'],
    ['Неверный пароль', 'отклонил вход'], ['Access is denied', 'права доступа'],
    ['Неизвестная ошибка', 'версию платформы']]) {
    const diagnostic = designerIssue(reason + '\nsecret-connection');
    expect(diagnostic).toContain(expected);
    expect(diagnostic).not.toContain('secret');
  }
});

it('не трогает существующий каталог и не допускает параметры в строке соединения', async () => {
  await fs.mkdir(directory);
  await fs.writeFile(file, 'original');
  await expect(createFileInfobase(exe, directory, xml)).rejects.toMatchObject({ code: 'EEXIST' });
  await expect(createFileInfobase(exe, directory + ';Usr=test', xml)).rejects.toThrow('путь');
  expect(spawn).not.toHaveBeenCalled();
  expect(await fs.readFile(file, 'utf8')).toBe('original');
});

it('не раскрывает подробности системной ошибки при запуске 1С', async () => {
  spawn.mockImplementationOnce(() => {
    const child = new EventEmitter();
    queueMicrotask(() => {
      child.emit('error', new Error(log));
      child.emit('close', -1);
    });
    return child;
  });
  await expect(createFileInfobase(exe, directory, xml)).rejects.toThrow(/^Не удалось запустить 1cv8\.exe$/);
  expect(await fs.readdir(root)).toEqual([]);
});

it('при ошибке загрузки удаляет свою незавершённую базу и не возвращает журнал', async () => {
  spawn.mockImplementationOnce(spawn.getMockImplementation()!).mockImplementationOnce(() => simulateExit(1));
  await expect(createFileInfobase(exe, directory, xml)).rejects.toThrow(
    /^Ошибка загрузки конфигурации и обновления базы \(код 1С 1\)$/,
  );
  expect(await fs.readdir(root)).toEqual([]);
});

it('не запускает загрузку без корректного файла базы даже при нулевом коде завершения', async () => {
  spawn.mockImplementationOnce(() => {
    writeFileSync(file, 'wrong file');
    return simulateExit(0);
  });
  await expect(createFileInfobase(exe, directory, xml)).rejects.toThrow('1Cv8.1CD');
  expect(spawn).toHaveBeenCalledOnce();
  expect(await fs.readdir(root)).toEqual([]);
});

it('не использует и не удаляет подменённый каталог', async () => {
  spawn.mockImplementationOnce(() => {
    renameSync(directory, path.join(root, 'moved'));
    mkdirSync(directory);
    writeFileSync(file, 'original');
    return simulateExit(0);
  });
  await expect(createFileInfobase(exe, directory, xml)).rejects.toThrow('Каталог новой базы изменён');
  expect(spawn).toHaveBeenCalledOnce();
  expect(await fs.readFile(file, 'utf8')).toBe('original');
});

it.each(['отмена', 'таймаут'])('%s останавливает процесс и очищает каталог', async reason => {
  const ac = new AbortController();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  spawn.mockImplementationOnce(() => {
    const child = new EventEmitter();
    kill.mockImplementation(() => child.emit('close', null));
    queueMicrotask(() => {
      if (reason === 'отмена') ac.abort(new Error('Отменено'));
      else vi.advanceTimersByTime(600_000);
    });
    return Object.assign(child, { kill });
  });
  await expect(createFileInfobase(exe, directory, xml, ac.signal)).rejects.toThrow(
    reason === 'отмена' ? 'Отменено' : 'Превышено время',
  );
  expect(kill).toHaveBeenCalledOnce();
  expect(await fs.readdir(root)).toEqual([]);
});
