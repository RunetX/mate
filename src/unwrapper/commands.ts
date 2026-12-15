import { selectedWorkspace } from '../project/active';
import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { BuildInput, identifyXmlRoot, isContainer, ReadAction, resolveExecutable, Unwrapper, xmlFormats } from './engine';
import { listModules } from './modules';

const title = 'Кент · Развертка';
const scheme = 'kent-cf';

function localPath(uri: vscode.Uri): string {
  if (uri.scheme !== 'file') throw new Error('Развертка работает с файлами на локальном диске.');
  return uri.fsPath;
}

async function chooseFile(uri?: vscode.Uri, xml = false): Promise<string | undefined> {
  const input = uri ?? (await vscode.window.showOpenDialog({
    title: xml ? 'Выберите Configuration.xml или XML внешней обработки' : title,
    canSelectMany: false,
    filters: xml ? { XML: ['xml'] } : { 'Конфигурации, расширения и обработки': ['cf', 'cfe', 'epf'] },
  }))?.[0];
  if (!input) return;
  const file = localPath(input);
  if (!xml && !isContainer(file)) throw new Error('Выберите файл .cf, .cfe или .epf.');
  return file;
}

function progress<T>(message: string, task: (signal: AbortSignal) => Promise<T>): Thenable<T> {
  return vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: title + ' · ' + message,
    cancellable: true,
  }, async (_, token) => {
    const controller = new AbortController();
    const subscription = token.onCancellationRequested(() => controller.abort());
    try {
      return await task(controller.signal);
    } finally {
      subscription.dispose();
    }
  });
}

export function registerUnwrapper(context: vscode.ExtensionContext): Unwrapper {
  const engine = new Unwrapper(() => {
    if (!vscode.workspace.isTrusted) throw new Error('Развертка доступна только в доверенной рабочей области.');
    const setting = vscode.workspace.getConfiguration('mate1c').inspect<string>('cfUnwrapperPath');
    return resolveExecutable(context.extensionPath, setting?.globalValue ?? '');
  });
  const reports = new Map<string, string>();
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(scheme, {
      provideTextDocumentContent: uri => reports.get(uri.query),
    }),
    vscode.workspace.onDidCloseTextDocument(doc => {
      if (doc.uri.scheme === scheme) reports.delete(doc.uri.query);
    }),
  );

  async function showReport(name: string, content: string) {
    const uri = vscode.Uri.from({ scheme, path: '/' + name, query: randomUUID() });
    reports.set(uri.query, content);
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, { preview: false });
    } catch (error) {
      reports.delete(uri.query);
      throw error;
    }
  }

  function register(id: string, handler: (uri?: vscode.Uri) => Promise<void>) {
    context.subscriptions.push(vscode.commands.registerCommand('mate1c.' + id, async (uri?: vscode.Uri) => {
      try {
        await handler(uri);
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return;
        void vscode.window.showErrorMessage(title + ' · ' + (error instanceof Error ? error.message : String(error)));
      }
    }));
  }

  function report(id: string, action: ReadAction, caption: string) {
    register(id, async uri => {
      const file = await chooseFile(uri);
      if (!file) return;
      let query: string | undefined;
      if (action === 'search') {
        query = await vscode.window.showInputBox({ title, prompt: 'Текст для поиска в модулях' });
        if (!query?.trim()) return;
      }
      const text = await progress(caption, signal => engine.read(file, action, query, { signal }));
      await showReport(path.basename(file) + ' · ' + caption + '.txt', text);
    });
  }

  report('cfInfo', 'info', 'Сведения');
  report('cfTree', 'tree', 'Метаданные');
  report('cfSearch', 'search', 'Поиск');
  report('cfVerify', 'verify', 'Проверка');

  register('cfModule', async uri => {
    const file = await chooseFile(uri);
    if (!file) return;
    const tree = await progress('Модули', signal => engine.read(file, 'tree', undefined, { signal }));
    const modules = listModules(tree);
    if (!modules.length) {
      void vscode.window.showInformationMessage('Развертка не нашла модулей в файле ' + path.basename(file));
      return;
    }
    const choice = await vscode.window.showQuickPick(modules, {
      title: path.basename(file), placeHolder: 'Выберите модуль', matchOnDescription: true,
    });
    if (!choice) return;
    const code = await progress('Чтение модуля', signal => engine.read(file, 'module', choice.entry, { signal }));
    await showReport(choice.label.replace(/[/\\]/g, '_') + '.bsl', code);
  });

  register('cfExport', async uri => {
    const file = await chooseFile(uri);
    if (!file) return;
    const format = await vscode.window.showQuickPick(xmlFormats.map(label => ({ label })), {
      title: 'Версия XML', placeHolder: 'Исходный формат Развертки — 2.21',
    });
    if (!format) return;
    const [folder] = await vscode.window.showOpenDialog({
      title: 'Где создать папку с XML?',
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
      defaultUri: vscode.Uri.file(path.dirname(file)), openLabel: 'Выбрать',
    }) ?? [];
    if (!folder) return;
    const parent = localPath(folder);
    const name = await vscode.window.showInputBox({
      title: 'Имя новой папки с XML', prompt: 'Папка будет создана в ' + parent,
      value: path.parse(file).name + '-src',
      validateInput: value => !value.trim() || /[/:\\]|[. ]$/.test(value)
        ? 'Введите имя одной новой папки.' : undefined,
    });
    if (!name) return;
    const directory = path.join(parent, name);
    const result = await progress('Выгрузка XML', signal =>
      engine.exportXml(file, directory, format.label, signal),
    );
    const choice = await vscode.window.showInformationMessage(
      'Выгрузка в ' + directory + ' · ' + result, 'Открыть в новом окне',
    );
    if (choice) await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(directory), true);
  });

  async function save(input: BuildInput, suggested: string) {
    const extension = path.extname(suggested).slice(1);
    const target = await vscode.window.showSaveDialog({
      title: 'Укажите имя нового файла', defaultUri: vscode.Uri.file(suggested),
      filters: { [extension.toUpperCase()]: [extension] },
    });
    if (!target) return;
    const file = localPath(target);
    await progress('Сборка ' + path.basename(file), signal => engine.buildFile(input, file, signal));
    const choice = await vscode.window.showInformationMessage('Создан файл ' + file, 'Проверить');
    if (choice) await vscode.commands.executeCommand('mate1c.cfVerify', target);
  }

  register('cfImport', async uri => {
    const file = await chooseFile(uri, true);
    if (!file) return;
    const root = await identifyXmlRoot(file);
    const base = root.extension === '.epf' ? root.source.slice(0, -4) : root.source;
    await save(root, base + '-rebuilt' + root.extension);
  });

  register('cfNewEpf', async () => {
    const name = await vscode.window.showInputBox({
      title: 'Новая внешняя обработка', prompt: 'Имя обработки',
      validateInput: value => /^[\p{L}_][\p{L}\p{N}_]*$/u.test(value)
        ? undefined : 'Начните с буквы или подчёркивания. Далее допустимы также цифры.',
    });
    if (!name) return;
    const directory = selectedWorkspace(vscode.workspace.workspaceFolders);
    await save({ name }, path.join(directory ?? os.homedir(), name + '.epf'));
  });
  return engine;
}
