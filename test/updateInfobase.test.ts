import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { inspectTree, persist, planPath, stamp } from '../src/project/model';
import { Declined, ProjectStateService, type Approval, type Session } from '../src/project/service';
import { updateInfobase } from '../src/project/updateInfobase';

let folder: string, source: string, database: string;
let service: ProjectStateService, session: Session;
let allowed: boolean, pending: boolean | null, writes: string[];
const approve = vi.fn(async (_approval: Approval) => true);
const guard = vi.fn();
const run = (fullReload = false, signal?: AbortSignal) =>
  updateInfobase(service, { fullReload, signal, permitted: () => allowed });

beforeEach(async () => {
  folder = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-sync-'));
  const root = path.join(folder, 'project');
  const remote = path.join(folder, 'database');
  const component = { folder: 'src/cf', format: '2.21' as const };
  const local = path.join(root, component.folder);
  await fs.mkdir(local, { recursive: true });
  source = path.join(local, 'Configuration.xml');
  database = path.join(remote, 'Configuration.xml');
  await fs.writeFile(source, '<Configuration/>');
  await fs.cp(local, remote, { recursive: true });
  allowed = true;
  pending = false;
  writes = [];
  approve.mockReset().mockResolvedValue(true);
  guard.mockReset();
  session = {
    root, component, home: path.join(folder, 'storage'),
    project: { version: 1, name: 'Demo', components: [component], git: false },
    binding: { id: 'app', type: 'file', label: 'Тест', address: remote,
      mode: 'strict', role: 'test', provider: 'designer', exe: '1cv8.exe' },
    provider: {
      kind: 'designer',
      extensions: async () => [],
      probe: async () => ({ revision: stamp(await inspectTree(remote)) + pending, pending }),
      export: async (_, dir) => fs.cp(remote, dir, { recursive: true }),
      import: async (_, dir, _probe, before) => {
        await before();
        writes.push('import');
        await fs.cp(dir, remote, { recursive: true });
        pending = true;
      },
      update: async () => { writes.push('update'); pending = false; },
      check: async () => '',
    },
    valid: () => true, dirty: () => [], guard, approve,
  };
  await persist(path.join(root, planPath), session.project);
  service = new ProjectStateService(session);
  await service.refresh();
});

afterEach(async () => {
  await fs.rm(folder, { recursive: true, force: true, maxRetries: 3 });
});

it.each([true, false])('разрешает первую загрузку только для зафиксированной пустой базы, совпадение %s', async same => {
  await fs.writeFile(database, 'blank');
  session.binding!.emptyRevision = (await session.provider!.probe(session.component)).revision;
  if (!same) await fs.writeFile(database, 'external');
  await fs.writeFile(source, 'project');
  if (same) {
    await run();
    expect(writes).toEqual(['import', 'update']);
    expect(await fs.readFile(database, 'utf8')).toBe('project');
  } else {
    await expect(run(true)).rejects.toThrow('конфликты');
    expect(writes).toEqual([]);
    expect(await fs.readFile(database, 'utf8')).toBe('external');
  }
});

it('импортирует локальные правки, применяет их и не повторяет запись без изменений', async () => {
  await fs.writeFile(source, 'local');
  await run();
  await run();
  expect(writes).toEqual(['import', 'update']);
  expect(approve.mock.calls.map(([a]) => a.action)).toEqual(writes);
  expect(await fs.readFile(database, 'utf8')).toBe('local');
  expect(service.state.probe?.pending).toBe(false);
});

it('проверяет защищённые пути даже при полной перезагрузке неизменённого проекта', async () => {
  guard.mockImplementationOnce(() => { throw new Error('Запрещённый путь'); });
  await expect(run(true)).rejects.toThrow('Запрещённый путь');
  expect(writes).toEqual([]);
  await run(true);
  expect(guard).toHaveBeenCalledWith(source);
  expect(writes).toEqual(['import', 'update']);
});

it('повторно применяет только собственную проверенную ревизию после отказа от второй стадии', async () => {
  await fs.writeFile(source, 'local');
  approve.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(run()).rejects.toBeInstanceOf(Declined);
  expect(writes).toEqual(['import']);
  service = new ProjectStateService(session);
  await run();
  expect(writes).toEqual(['import', 'update']);
});

it.each(['conflict', 'incoming', 'pending', 'unknown', 'dirty', 'production', 'read',
  'interrupted', 'noDesigner', 'extension'] as const)('отказывает до записи при %s', async reason => {
  if (reason !== 'incoming') await fs.writeFile(source, 'local');
  if (reason === 'conflict' || reason === 'incoming') await fs.writeFile(database, 'remote');
  if (reason === 'pending') pending = true;
  if (reason === 'unknown') pending = null;
  if (reason === 'dirty') session.dirty = () => ['Configuration.xml'];
  if (reason === 'production') session.binding!.role = 'production';
  if (reason === 'read') session.binding!.mode = 'read';
  if (reason === 'extension') session.component.extension = 'Extension';
  if (reason === 'interrupted') await persist(path.join(service.storage, 'pending.json'), { action: 'update' });
  if (reason === 'noDesigner') {
    session.provider!.kind = 'native';
    delete session.binding!.exe;
  }
  await expect(run(true)).rejects.toThrow();
  expect(writes).toEqual([]);
  expect(approve).not.toHaveBeenCalled();
});

it.each(['permission', 'abort', 'revision'])('не пишет после смены %s во время подтверждения', async reason => {
  await fs.writeFile(source, 'local');
  const controller = new AbortController();
  approve.mockImplementationOnce(async () => {
    if (reason === 'permission') allowed = false;
    if (reason === 'abort') controller.abort();
    if (reason === 'revision') await fs.writeFile(database, 'remote');
    return true;
  });
  await expect(run(false, controller.signal)).rejects.toThrow();
  expect(writes).toEqual([]);
});

it('блокирует чужую запись между импортом и применением', async () => {
  await fs.writeFile(source, 'local');
  approve.mockImplementation(async a => {
    if (a.action === 'update') await fs.writeFile(database, 'remote');
    return true;
  });
  await expect(run()).rejects.toThrow();
  expect(writes).toEqual(['import']);
  expect(await fs.readFile(database, 'utf8')).toBe('remote');
});

it('перепроверяет доступ после записи журнала и отменяет ещё не начатый импорт', async () => {
  await fs.writeFile(source, 'local');
  service = new ProjectStateService(session, () => {
    if (service.state.phase === 'writing') allowed = false;
  });
  await expect(run()).rejects.toThrow('разрешения');
  expect(writes).toEqual([]);
  expect((await service.refresh()).interrupted).toBe(false);
});

it('останавливает неявную сессию при появлении явного проекта', async () => {
  const file = path.join(session.root, planPath);
  await fs.unlink(file);
  session.implicit = true;
  await fs.writeFile(source, 'local');
  approve.mockImplementationOnce(async () => {
    await persist(file, session.project);
    return true;
  });
  await expect(run()).rejects.toThrow('Изменился проект');
  expect(approve).toHaveBeenCalledOnce();
  expect(writes).toEqual([]);
});
