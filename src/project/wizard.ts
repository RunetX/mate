import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { identifyXmlRoot, Unwrapper, xmlFormats } from '../unwrapper/engine';
import {
  Binding,
  Component,
  digest,
  parseProject,
  persist,
  Project,
  relative,
  safe,
  slash,
  titleOf,
} from './model';
import { Designer, Native, Provider, exportContainer } from './providers';
import { Declined } from './service';
import { gitStatus, openProject, projectFile } from './storage';

export type Settings = { bindings: Binding[]; active?: string; component?: string; layout?: string };
export const layout = (p: Project) => digest(JSON.stringify(p.components));
export const keys = (root: string) => 'kent.project.' + digest(root);
export const labelMode = { read: 'Только чтение', strict: 'С подтверждением', auto: 'Автоматически' };
export const labelRole = { dev: 'Разработка', test: 'Тестирование', production: 'Рабочая база' };
export const labelEngine = { native: 'Развертка', designer: 'Конфигуратор', auto: 'Автовыбор' };
export const home = (ctx: vscode.ExtensionContext) => path.join(ctx.globalStorageUri.fsPath, 'projects');

export async function choose<T>(title: string, items: [string, T, string?][]): Promise<T> {
  const selected = await vscode.window.showQuickPick(
    items.map(([label, value, description]) => ({ label, value, description })),
    { title, ignoreFocusOut: true },
  );
  if (!selected) throw new Declined();
  return selected.value;
}
async function ask(title: string, value = '', password = false) {
  const result = await vscode.window.showInputBox({ title, value, ignoreFocusOut: true, password });
  if (result === undefined) throw new Declined();
  return password ? result : result.trim();
}
async function browse(title: string, extensions?: string[]) {
  const selected = await vscode.window.showOpenDialog({
    title,
    canSelectMany: false,
    canSelectFolders: !extensions,
    canSelectFiles: !!extensions,
    filters: extensions ? { Файлы: extensions } : undefined,
  });
  if (!selected?.length || selected[0].scheme !== 'file') throw new Declined();
  return selected[0].fsPath;
}
const exists = async (p: string) => !!(await fs.stat(p).catch(() => undefined));
export async function platform(allowNone: boolean) {
  const choices: [string, string, string?][] = [];
  if (allowNone) choices.push(['Без Конфигуратора', '', 'Сверка и обмен через Развертку']);
  for (const parent of new Set([
    process.env.ProgramW6432,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
  ])) {
    if (!parent) continue;
    const base = path.join(parent, '1cv8');
    const versions = await fs.readdir(base).catch(() => [] as string[]);
    for (const ver of versions.sort((a, b) => b.localeCompare(a, 'ru', { numeric: true }))) {
      const file = path.join(base, ver, 'bin', '1cv8.exe');
      if (/^\d+\.\d+\.\d+\.\d+$/.test(ver) && (await exists(file))) choices.push([ver, file, file]);
    }
  }
  choices.push(['Выбрать 1cv8.exe…', 'browse']);
  const file = await choose('Выберите версию платформы, совместимую с базой', choices);
  return file === 'browse' ? browse('Конфигуратор', ['exe']) : file || undefined;
}

type Connection = Pick<Binding, 'type' | 'address' | 'label'>;
async function registrations(): Promise<Connection[]> {
  if (!process.env.APPDATA) return [];
  const file = path.join(process.env.APPDATA, '1C', '1CEStart', 'ibases.v8i');
  const data = await fs.readFile(file).catch(() => undefined);
  if (!data) return [];
  const text = data.toString(data[0] === 255 ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
  const result: Connection[] = [];
  for (const section of text.split(/(?=^\[)/m)) {
    const label = /^\[([^\]\r\n]+)\]/.exec(section)?.[1];
    const connect = /^Connect=(.*)$/im.exec(section)?.[1];
    if (!label || !connect) continue;
    const field = (key: string) =>
      new RegExp('(?:^|;)\\s*' + key + '\\s*=\\s*(?:"([^"]*)"|([^;]*))', 'i')
        .exec(connect)
        ?.slice(1)
        .find(Boolean)
        ?.trim();
    const address = field('File'),
      server = field('Srvr'),
      base = field('Ref');
    if (address && path.isAbsolute(address))
      result.push({ label, type: 'file', address: path.resolve(address) });
    else if (server && base) result.push({ label, type: 'server', address: server + '\\' + base });
  }
  return result;
}
async function policy(role: Binding['role']): Promise<Binding['mode']> {
  const items: [string, Binding['mode'], string?][] = [
    [labelMode.read, 'read', 'Без изменения базы. Выгрузка файлов с подтверждением.'],
    [labelMode.strict, 'strict', 'Подтверждать каждую запись'],
  ];
  if (role !== 'production')
    items.push([
      labelMode.auto,
      'auto',
      'По вызову команды, включая экспериментальную запись Разверткой в CONFIGSAVE файловой базы.',
    ]);
  return choose('Права Кента для этой базы', items);
}
async function login(ctx: vscode.ExtensionContext, b: Binding) {
  if (!b.exe) return;
  const auth = await choose('Подключение Конфигуратора', [
    ['Текущий пользователь ОС или база без пароля', false],
    ['Имя и пароль базы', true],
  ]);
  if (auth) {
    const name = await ask('Имя пользователя базы', b.user);
    if (!name) throw new Declined();
    await ctx.secrets.store(
      'kent.password.' + b.id,
      await ask('Пароль базы для хранилища секретов VS Code', '', true),
    );
    b.user = name;
  } else {
    delete b.user;
    await ctx.secrets.delete('kent.password.' + b.id);
  }
}
export async function connection(ctx: vscode.ExtensionContext): Promise<Binding> {
  const registered = await registrations();
  const choices: [string, Connection | 'file' | 'server', string?][] = [
    ['$(folder-opened) Каталог с 1Cv8.1CD…', 'file'],
    ['$(server) Сервер и имя базы…', 'server'],
    ...registered.map(
      (x) => [x.label, x, x.type === 'file' ? 'Файловая' : 'Серверная'] as [string, Connection, string],
    ),
  ];
  const item = await choose('Привязка информационной базы', choices);
  let conn: Connection;
  if (item === 'file') {
    const address = await browse('Выберите каталог файловой базы');
    conn = { type: 'file', address, label: path.basename(address) };
  } else if (item === 'server') {
    const address = await ask('Адрес в формате сервер\\имя_базы');
    conn = { type: 'server', address, label: address.split('\\').at(-1) ?? '' };
  } else conn = item;
  if (conn.type === 'file') {
    const file = path.join(conn.address, '1Cv8.1CD');
    if (!(await exists(file))) throw new Error('В каталоге отсутствует 1Cv8.1CD');
    conn.address = await fs.realpath(conn.address);
  } else if (!/^[^"\\\/;\r\n]+\\[^"\\\/;\r\n]+$/.test(conn.address))
    throw new Error('Ожидается сервер\\имя_базы');
  const label = await ask('Имя привязки на этом компьютере', conn.label);
  if (!label) throw new Declined();
  const role = await choose<Binding['role']>('Назначение базы', [
    ['Разработка', 'dev'],
    ['Тестирование', 'test'],
    ['Рабочая база', 'production'],
  ]);
  const mode = await policy(role);
  const provider =
    conn.type === 'server'
      ? 'designer'
      : await choose<Binding['provider']>('Доступ к базе', [
          [
            'Автовыбор',
            'auto',
            'Развертка для основной конфигурации. Конфигуратор для расширений и рабочей базы при наличии.',
          ],
          [
            'Развертка',
            'native',
            'Прямая запись экспериментальная. Только закрытая база разработки или тестирования.',
          ],
          ['Конфигуратор', 'designer', 'Обмен XML средствами платформы'],
        ]);
  const exe = await platform(provider !== 'designer');
  const binding: Binding = { ...conn, id: randomUUID(), role, mode, label, provider, exe };
  await login(ctx, binding);
  return binding;
}

export function providerFor(
  ctx: vscode.ExtensionContext,
  cli: Unwrapper,
  b: Binding,
  c?: Component,
): Provider {
  const temp = path.join(home(ctx), 'tmp');
  const designer = b.exe
    ? new Designer(b, temp, () => Promise.resolve(ctx.secrets.get('kent.password.' + b.id)))
    : undefined;
  if (
    b.type === 'server' ||
    b.provider === 'designer' ||
    (b.provider === 'auto' && designer && (b.role === 'production' || c?.format === '2.17' || c?.extension))
  ) {
    if (!designer) throw new Error('Укажите путь к Конфигуратору');
    return designer;
  }
  return new Native(cli, b, temp, designer);
}
export async function manage(ctx: vscode.ExtensionContext, root: string, project: Project, stored: Settings) {
  const s: Settings = structuredClone(stored);
  const b = s.bindings.find((x) => x.id === s.active);
  const items: [string, string, string?][] = s.bindings.map((x) => [
    x.label,
    x.id,
    labelRole[x.role] + ' · ' + labelMode[x.mode],
  ]);
  items.push(['$(add) Добавить базу', 'add']);
  if (b) {
    items.push(
      ['Изменить права', 'policy', b.label],
      ['Изменить способ подключения', 'provider', b.label],
      ['Отключить базу', 'disable'],
      ['Удалить локальную привязку', 'remove', b.label],
    );
  }
  const choice = await choose('Базы проекта «' + project.name + '»', items);
  if (choice === 'add') {
    const next = await connection(ctx);
    if (
      s.bindings.some((x) => x.type === next.type && x.address.toLowerCase() === next.address.toLowerCase())
    ) {
      await ctx.secrets.delete('kent.password.' + next.id);
      throw new Error('Эта база уже привязана к проекту');
    }
    s.bindings.push(next);
    s.active = next.id;
  } else if (choice === 'policy' && b) b.mode = await policy(b.role);
  else if (choice === 'provider' && b) {
    if (b.type === 'file')
      b.provider = await choose<Binding['provider']>('Способ подключения', [
        ['Автовыбор', 'auto'],
        ['Развертка', 'native'],
        ['Конфигуратор', 'designer'],
      ]);
    b.exe = await platform(b.provider !== 'designer');
    await login(ctx, b);
  } else if (choice === 'remove' && b) {
    if (
      (await vscode.window.showWarningMessage(
        'Удалить привязку «' + b.label + '»? Файлы и база сохранятся.',
        { modal: true },
        'Удалить',
      )) !== 'Удалить'
    )
      throw new Declined();
    s.bindings = s.bindings.filter((x) => x.id !== b.id);
    delete s.active;
    await ctx.secrets.delete('kent.password.' + b.id);
  } else if (choice === 'disable') delete s.active;
  else s.active = choice;
  s.layout = layout(project);
  await ctx.globalState.update(keys(root), s);
}

export async function detectComponent(root: string, folder: string): Promise<Component | undefined> {
  const dir = await safe(root, folder);
  const file = await safe(dir, 'Configuration.xml');
  if (!(await exists(file))) return;
  const info = await identifyXmlRoot(file);
  const xml = await fs.readFile(file, 'utf8');
  const extension = info.extension === '.cfe' ? /<Name>([^<]+)<\/Name>/.exec(xml)?.[1] : undefined;
  if (info.extension === '.cfe' && !extension) throw new Error('Не найдено имя расширения');
  const version = /<MetaDataObject\b[^>]*\bversion="([^"]+)"/.exec(xml)?.[1];
  const format = xmlFormats.find((v) => v === version);
  if (!format) throw new Error('Не поддерживается версия XML ' + version);
  return { folder, format, ...(extension ? { extension } : {}) };
}
export async function detectAll(root: string) {
  const list: Component[] = [];
  for (const folder of ['.', 'src/cf', 'cf', 'src']) {
    const c = await detectComponent(root, folder);
    if (c) {
      list.push(c);
      break;
    }
  }
  if (list[0]?.folder !== '.' && list[0]?.folder !== 'src') {
    for (const parent of ['src/cfe', 'cfe', 'src/extensions']) {
      const entries = await fs.readdir(await safe(root, parent), { withFileTypes: true }).catch(() => []);
      for (const entry of entries)
        if (entry.isDirectory()) {
          const c = await detectComponent(root, parent + '/' + entry.name);
          if (c) list.push(c);
        }
    }
  }
  return list;
}
async function chooseComponents(items: Component[]) {
  if (items.length === 1) return items;
  const chosen = await vscode.window.showQuickPick(
    items.map((c) => ({ label: titleOf(c), description: c.folder, picked: !c.extension, c })),
    { title: 'Компоненты проекта', canPickMany: true, ignoreFocusOut: true },
  );
  if (!chosen?.length) throw new Declined();
  return chosen.map((x) => x.c);
}
export async function addComponent(
  ctx: vscode.ExtensionContext,
  root: string,
  project: Project,
  stored: Settings,
  provider?: Provider,
) {
  const choices: [string, Component | undefined][] = [['Выбрать каталог с Configuration.xml', undefined]];
  if (provider) {
    if (!project.components.some((c) => !c.extension))
      choices.push(['Основная конфигурация из базы', { folder: 'src/cf', format: '2.21' }]);
    const names = await provider.extensions().catch(() => undefined);
    if (!names) void vscode.window.showWarningMessage('Не удалось получить список расширений базы.');
    for (const extension of names ?? []) {
      if (!project.components.some((c) => c.extension === extension))
        choices.push([extension, { extension, folder: 'src/cfe/' + extension, format: '2.21' }]);
    }
  }
  const fromBase = await choose('Добавить компонент в проект', choices);
  const folder = relative(
    fromBase
      ? await ask('Относительный каталог для выгрузки', fromBase.folder)
      : slash(path.relative(root, await browse('Каталог XML внутри проекта'))) || '.',
    true,
  );
  const existing = await detectComponent(root, folder);
  if (!fromBase && !existing) throw new Error('Не найден Configuration.xml');
  if (fromBase && existing && fromBase.extension !== existing.extension)
    throw new Error('Папка содержит другой компонент');
  const component = existing ?? { ...fromBase!, folder };
  const next = parseProject(JSON.stringify({ ...project, components: [...project.components, component] }));
  if (JSON.stringify(await openProject(root)) !== JSON.stringify(project))
    throw new Error('Описание проекта изменилось');
  await persist(await projectFile(root), next);
  const active = stored.layout === layout(project) ? stored.active : undefined;
  await ctx.globalState.update(keys(root), { ...stored, component: folder, layout: layout(next), active });
  if (!existing)
    void vscode.window.showInformationMessage(
      'Компонент добавлен. Выберите «Выгрузить из базы в проект», чтобы получить файлы.',
    );
}
export async function wizard(ctx: vscode.ExtensionContext, root: string, cli: Unwrapper) {
  const detected = await detectAll(root);
  const items: [string, string, string?][] = [];
  if (detected.length)
    items.push(['Открыть найденные исходники', 'found', detected.map((c) => c.folder).join(', ')]);
  items.push(
    ['Получить из информационной базы', 'database'],
    ['Выбрать каталог XML внутри проекта', 'xml'],
    ['Развернуть CF или CFE', 'container'],
    ['Создать проект без привязки', 'empty'],
  );
  const choice = await choose('Проект Кента · ' + path.basename(root), items);
  let binding: Binding | undefined;
  let components: Component[] = [];
  let container: string | undefined;
  if (choice === 'database') {
    binding = await connection(ctx);
    const provider = providerFor(ctx, cli, binding);
    const names = await provider.extensions().catch(() => undefined);
    if (!names)
      void vscode.window.showWarningMessage(
        'Не удалось получить список расширений. Для основной конфигурации можно продолжить.',
      );
    components = await chooseComponents([
      { folder: 'src/cf', format: '2.21' },
      ...(names ?? []).map((extension) => ({
        folder: 'src/cfe/' + extension,
        format: '2.21' as const,
        extension,
      })),
    ]);
  } else if (choice === 'found') components = await chooseComponents(detected);
  else if (choice === 'xml') {
    const dir = await browse('Каталог с Configuration.xml');
    const c = await detectComponent(root, relative(slash(path.relative(root, dir)) || '.', true));
    if (!c) throw new Error('Не найден файл Configuration.xml');
    components = [c];
  } else {
    if (choice === 'container') container = await browse('Исходная конфигурация', ['cf', 'cfe']);
    components = [{ folder: 'src/cf', format: '2.21' }];
  }
  if (['database', 'container', 'empty'].includes(choice)) {
    for (const c of components) {
      c.folder = relative(await ask('Относительный каталог · ' + titleOf(c), c.folder), true);
      const existing = await detectComponent(root, c.folder);
      if (existing) {
        if (choice === 'container' || existing.extension !== c.extension)
          throw new Error('Выберите свободный каталог для выгрузки');
        c.format = existing.format;
      }
    }
  }
  if (
    choice !== 'database' &&
    choice !== 'empty' &&
    (await choose('Связать исходники с базой сейчас?', [
      ['Привязать базу', true],
      ['Позже', false],
    ]))
  )
    binding = await connection(ctx);
  const git = await gitStatus(root).catch(() => undefined);
  const option = await choose(
    'Репозиторий проекта',
    git
      ? [
          ['Использовать Git', 'git', git.branch],
          ['Без привязки', 'none'],
        ]
      : [
          ['Без Git', 'none'],
          ['Инициализировать Git', 'init'],
          ['Клонировать и открыть другой проект…', 'clone'],
        ],
  );
  if (option === 'clone') {
    await vscode.commands.executeCommand('git.clone');
    throw new Declined();
  }
  if (option === 'init') await promisify(execFile)('git', ['init'], { cwd: root, windowsHide: true });
  const name = await ask('Название проекта', path.basename(root));
  if (!name) throw new Declined();
  if (container) {
    const folder = components[0].folder;
    const dir = await safe(root, folder);
    await fs.mkdir(path.dirname(dir), { recursive: true });
    await exportContainer(cli, container, dir, components[0]);
    components = [(await detectComponent(root, folder))!];
  }
  const project = parseProject(JSON.stringify({ version: 1, name, components, git: option !== 'none' }));
  const file = await projectFile(root);
  if (await exists(file)) throw new Error('Проект уже существует');
  await persist(file, project);
  const settings: Settings = {
    bindings: binding ? [binding] : [],
    active: binding?.id,
    layout: layout(project),
  };
  await ctx.globalState.update(keys(root), settings);
  return choice === 'database';
}
