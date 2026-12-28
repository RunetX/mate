import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { persist, planPath } from '../src/project/model';
import { ProjectStateService } from '../src/project/service';
import { registerProjects } from '../src/project/ui';
import { ReadOnlyPathGuard } from '../src/tools/fileTracker';
import { ToolRegistry } from '../src/tools/registry';
import { Unwrapper } from '../src/unwrapper/engine';

const { commands, folders, pick, error } = vi.hoisted(() => ({
  commands: new Map<string, () => Promise<void>>(),
  folders: [] as { name: string; uri: { scheme: string; fsPath: string } }[],
  pick: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../src/project/panel', () => ({ Panel: class { update() {} }, approve: vi.fn() }));
vi.mock('vscode', () => {
  const subscribe = () => ({ dispose() {} });
  return {
    commands: { registerCommand: (id: string, cmd: () => Promise<void>) => {
      commands.set(id, cmd);
      return subscribe();
    } },
    RelativePattern: class {},
    window: {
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
  const ctx = {
    subscriptions,
    workspaceState: { get: (key: string) => key.startsWith('kent.offered.') || undefined, update: vi.fn() },
    globalState: { get: vi.fn(), update: vi.fn() },
    globalStorageUri: { fsPath: temp },
  } as unknown as vscode.ExtensionContext;
  return registerProjects(ctx, new Unwrapper(() => ''), new ReadOnlyPathGuard([]), new ToolRegistry(), vi.fn());
}
const select = () => commands.get('mate1c.projectSelect')!();

beforeEach(async () => {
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
  const current = start('Готовый', 'Новый');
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
  const current = start('Один');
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
