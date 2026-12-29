import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { persist, planPath } from '../src/project/model';
import { ProjectStateService } from '../src/project/service';
import { registerProjects } from '../src/project/ui';
import { createFileInfobase } from '../src/project/fileInfobase';
import { Designer } from '../src/project/providers';
import { ReadOnlyPathGuard } from '../src/tools/fileTracker';
import { ToolRegistry } from '../src/tools/registry';
import { Unwrapper } from '../src/unwrapper/engine';

const { commands, folders, pick, error, confirm, notify } = vi.hoisted(() => ({
  commands: new Map<string, () => Promise<void>>(),
  folders: [] as { name: string; uri: { scheme: string; fsPath: string } }[],
  pick: vi.fn(),
  error: vi.fn(),
  confirm: vi.fn(),
  notify: vi.fn(async () => undefined),
}));
vi.mock('../src/project/fileInfobase', () => ({ createFileInfobase: vi.fn() }));
vi.mock('../src/project/panel', () => ({ Panel: class { update() {} }, approve: vi.fn() }));
vi.mock('vscode', () => {
  const subscribe = () => ({ dispose() {} });
  return {
    commands: { registerCommand: (id: string, cmd: () => Promise<void>) => {
      commands.set(id, cmd);
      return subscribe();
    } },
    RelativePattern: class {},
    ProgressLocation: { Notification: 15 },
    window: {
      withProgress: (_options: unknown, run: Function) => run({}, { onCancellationRequested: subscribe }),
      showWarningMessage: confirm, showInformationMessage: notify,
      showQuickPick: pick,
      showInputBox: async ({ value }: { value: string }) => value,
      showErrorMessage: error,
      onDidChangeWindowState: subscribe,
    },
    workspace: {
      isTrusted: true, workspaceFolders: folders, textDocuments: [], findFiles: async () => [],
      createFileSystemWatcher: () => ({
        dispose() {}, onDidChange: subscribe, onDidCreate: subscribe, onDidDelete: subscribe,
      }),
      onDidGrantWorkspaceTrust: subscribe, onDidChangeWorkspaceFolders: subscribe,
      onDidChangeTextDocument: subscribe, onDidOpenTextDocument: subscribe,
      onDidCloseTextDocument: subscribe, onDidSaveTextDocument: subscribe,
    },
  };
});

let temp: string;
const subscriptions: vscode.Disposable[] = [];
function start(...names: string[]) {
  for (const name of names) folders.push({ name, uri: { scheme: 'file', fsPath: path.join(temp, name) } });
  const state = new Map<string, unknown>();
  const ctx = {
    subscriptions,
    workspaceState: { get: (key: string) => key.startsWith('kent.offered.') || undefined, update: vi.fn() },
    globalState: { get: (key: string) => state.get(key), update: (key: string, value: unknown) => state.set(key, value) },
    globalStorageUri: { fsPath: temp },
  } as unknown as vscode.ExtensionContext;
  return registerProjects(ctx, new Unwrapper(() => ''), new ReadOnlyPathGuard([]), new ToolRegistry(), vi.fn());
}
const select = () => commands.get('mate1c.projectSelect')!();

beforeEach(async () => {
  vi.spyOn(Designer.prototype, 'probe').mockResolvedValue({ revision: 'empty', pending: false });
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-select-'));
  vi.spyOn(ProjectStateService.prototype, 'refresh').mockImplementation(async function (this: ProjectStateService) {
    return this.state;
  });
});
afterEach(async () => {
  for (const item of subscriptions.splice(0)) item.dispose();
  folders.length = 0;
  commands.clear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 });
});

it('открывает мастер даже после «Позже» и позволяет повторить выбор после отмены', async () => {
  const root = path.join(temp, 'Один');
  await fs.mkdir(root);
  start('Один');
  await select();
  await select();
  expect(pick).toHaveBeenCalledTimes(2);
  expect(pick).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ title: 'Проект Кента · Один' }));
  expect(await fs.readdir(root)).toEqual([]);
  expect(error).not.toHaveBeenCalled();
});

it('открывает мастер только для выбранной папки без проекта', async () => {
  const existing = path.join(temp, 'Готовый');
  await persist(path.join(existing, planPath), {
    version: 1, name: 'Готовый', git: false, components: [{ folder: 'src/cf', format: '2.21' }],
  });
  await fs.mkdir(path.join(temp, 'Новый'));
  const { current } = start('Готовый', 'Новый');
  pick.mockImplementationOnce(items => items[0]);
  await select();
  expect(current(existing)?.session.project.name).toBe('Готовый');
  expect(pick).toHaveBeenCalledTimes(1);
  pick.mockImplementationOnce(items => items[1]);
  await select();
  expect(pick.mock.calls.map(([, options]) => options.title)).toEqual([
    'Активный проект Кента', 'Активный проект Кента', 'Проект Кента · Новый',
  ]);
  expect(error).not.toHaveBeenCalled();
});

it('после первой настройки выбирает проект без повторного запуска мастера', async () => {
  const root = path.join(temp, 'Один');
  await fs.mkdir(root);
  const { current } = start('Один');
  pick.mockResolvedValueOnce({ value: 'empty' }).mockResolvedValueOnce({ value: 'none' });
  await select();
  expect(error).not.toHaveBeenCalled();
  expect(current(root)?.session.project.name).toBe('Один');
  pick.mockClear();
  await select();
  expect(pick).not.toHaveBeenCalled();
  expect(current(root)?.session.project.name).toBe('Один');
  await commands.get('mate1c.projectSetup')!();
  expect(pick).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ title: 'Базы проекта «Один»' }));
  expect(error).not.toHaveBeenCalled();
});

async function platform() {
  const parent = path.join(temp, 'Program Files');
  vi.stubEnv('ProgramW6432', parent);
  vi.stubEnv('ProgramFiles', parent);
  vi.stubEnv('ProgramFiles(x86)', undefined);
  const exe = path.join(parent, '1cv8', '8.3.27.2342', 'bin', '1cv8.exe');
  await fs.mkdir(path.dirname(exe), { recursive: true });
  await fs.writeFile(exe, '');
  return exe;
}

it('создаёт тестовую базу из палитры и привязывает её к открытому проекту', async () => {
  const exe = await platform();
  const root = path.join(temp, 'Проект');
  await persist(path.join(root, planPath), {
    version: 1, name: 'Проект', git: false, components: [{ folder: 'src/cf', format: '2.21' }],
  });
  const { current, infobases } = start('Проект');
  pick.mockImplementationOnce(items => items[0]).mockImplementationOnce(items => items[1]);
  confirm.mockResolvedValueOnce('Создать');
  await commands.get('mate1c.projectCreateInfobase')!();
  expect(error).not.toHaveBeenCalled();
  const [b] = infobases.bindings(root);
  expect(b).toMatchObject({ label: 'Проект', type: 'file', mode: 'strict', role: 'test', exe });
  expect(current(root)?.session.binding).toEqual(b);
  expect((await infobases.resolve(root, b)).service).toBe(current(root));
  await expect(infobases.resolve(root, { ...b, address: path.join(temp, 'other') })).rejects.toThrow('Выберите');
  expect(confirm).toHaveBeenCalledWith(expect.any(String), {
    modal: true, detail: expect.stringContaining(b.address),
  }, 'Создать');
  expect(notify).toHaveBeenCalledWith(expect.stringContaining(b.address), 'Скопировать путь');
  expect(createFileInfobase).toHaveBeenCalledWith(exe, b.address, undefined, expect.any(AbortSignal));
  pick.mockImplementationOnce(items => items[0]).mockImplementationOnce(items => items[1])
    .mockImplementationOnce(items => items[0]);
  confirm.mockResolvedValueOnce('Создать');
  await commands.get('mate1c.projectCreateInfobase')!();
  expect(error).not.toHaveBeenCalled();
  const bindings = infobases.bindings(root);
  expect(bindings).toEqual([b, expect.objectContaining({ label: 'Проект-2' })]);
  expect(current(root)?.session.binding).toEqual(bindings[1]);
  expect(createFileInfobase).toHaveBeenCalledTimes(2);
  expect(pick).toHaveBeenCalledWith([expect.objectContaining({ id: undefined }), expect.objectContaining({ id: b.id })],
    expect.objectContaining({ ignoreFocusOut: true }));
});

it('оставляет выбор тестовой копии пользователю и позволяет вернуть первую привязку без .kent', async () => {
  await platform();
  const root = path.join(temp, 'Один');
  await fs.mkdir(root);
  const { infobases } = start('Один');
  const options = { infobaseName: 'Первый', platformVersion: '8.3.27', loadConfiguration: false };
  const b = await infobases.create(root, options, async () => true);
  const second = { ...options, infobaseName: 'Второй', copyFromId: b!.id };
  const approval = vi.fn(async () => true);
  pick.mockResolvedValueOnce(undefined);
  expect(await infobases.create(root, second, approval)).toBeUndefined();
  expect(approval).not.toHaveBeenCalled();
  expect(infobases.bindings(root)).toEqual([b]);
  pick.mockImplementationOnce(items => items[0]);
  const other = await infobases.create(root, second, approval);
  expect(createFileInfobase).toHaveBeenLastCalledWith(b!.exe, other!.address, undefined, undefined);
  expect(infobases.active(root)).toBe(other!.id);
  pick.mockImplementationOnce(items => items[0]);
  await commands.get('mate1c.projectBinding')!();
  expect(infobases.active(root)).toBe(b!.id);
  expect(infobases.bindings(root)).toEqual([b, other]);
  expect(error).not.toHaveBeenCalled();
});

it('разрешает пустую базу для папки без .kent и не теряет её при начальной настройке', async () => {
  await platform();
  const root = path.join(temp, 'Один');
  await fs.mkdir(root);
  const { infobases } = start('Один');
  const options = { infobaseName: 'Стенд', platformVersion: '8.3.27', loadConfiguration: false };
  const b = await infobases.create(root, options, async () => true);
  expect(b?.address).toBe(path.join(temp, 'projects', 'infobases', b!.id));
  expect(b?.emptyRevision).toBe('empty');
  expect(await fs.readdir(root)).toEqual([]);
  const standalone = await infobases.resolve(root, b!);
  expect(standalone.service).toBeUndefined();
  expect(standalone.valid()).toBe(true);
  pick.mockResolvedValueOnce({ value: 'empty' }).mockResolvedValueOnce({ value: 'none' });
  await select();
  expect(error).not.toHaveBeenCalled();
  expect(infobases.bindings(root)).toEqual([b]);
  expect(standalone.valid()).toBe(false);
  await expect(infobases.resolve(root, b!)).rejects.toThrow('Выберите');
});

it('использует выгрузку основной конфигурации для созданной Кентом базы без файла проекта', async () => {
  await platform();
  const root = path.join(temp, 'Пример');
  const xml = path.join(root, 'src', 'cf');
  await fs.mkdir(xml, { recursive: true });
  await fs.writeFile(path.join(xml, 'Configuration.xml'),
    '<MetaDataObject version="2.21"><Configuration uuid="1"/></MetaDataObject>');
  const { infobases } = start('Пример');
  const binding = await infobases.create(root, {
    infobaseName: 'База', platformVersion: '8.3.27', loadConfiguration: true,
  }, async () => true);
  const { service } = await infobases.resolve(root, binding!);
  expect(service?.session.binding).toEqual(binding);
  expect(service?.session.implicit).toBe(true);
  expect(service?.dir).toBe(xml);
  expect(await fs.readdir(root)).toEqual(['src']);
});

it('останавливается до запуска Конфигуратора при ошибке параметров, отказе или смене прав', async () => {
  await platform();
  const root = path.join(temp, 'Один');
  await fs.mkdir(root);
  const { infobases } = start('Один');
  const options = { infobaseName: 'Стенд', platformVersion: '8.3.27', loadConfiguration: false };
  const ask = vi.fn(async () => false);
  await expect(infobases.create(root, { ...options, platformVersion: '../exe' }, ask)).rejects.toThrow('версию');
  await expect(infobases.create(root, { ...options, infobaseName: '../prod' }, ask)).rejects.toThrow('имя');
  await expect(infobases.create(root, { ...options, loadConfiguration: true }, ask)).rejects.toThrow('XML');
  expect(ask).not.toHaveBeenCalled();
  expect(await infobases.create(root, options, ask)).toBeUndefined();
  let allowed = true;
  await expect(infobases.create(root, options, async () => {
    allowed = false;
    return true;
  }, undefined, () => allowed)).rejects.toThrow('разрешения');
  expect(createFileInfobase).not.toHaveBeenCalled();
  expect(infobases.bindings(root)).toEqual([]);
});
