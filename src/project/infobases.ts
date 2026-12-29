import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { identifyXmlRoot } from '../unwrapper/engine';
import { createFileInfobase } from './fileInfobase';
import { Binding, inspectTree, message, Project, safe } from './model';
import { Designer, temporary } from './providers';
import { locked, materialize, openProject } from './storage';
import type { ProjectStateService } from './service';
import { configurationFolders } from './configuration';
export { configurationFolders } from './configuration';

// Pin the actual database through every confirmation and the final write checks.
export function databaseIdentity(binding: Binding) {
  if (binding.type === 'server') return binding.address;
  const filename = path.join(binding.address, '1Cv8.1CD');
  try {
    const dir = lstatSync(binding.address, { bigint: true });
    const db = lstatSync(filename, { bigint: true });
    if (dir.isDirectory() && db.isFile() && db.nlink === 1n &&
        !path.relative(filename, realpathSync.native(filename))) return [dir.dev, dir.ino, db.dev, db.ino].join(':');
  } catch { /* Do not expose the private connection path. */ }
  throw Error('Проверьте путь к файловой базе. Файл 1Cv8.1CD должен быть доступен без ссылок.');
}

export async function installedRuntimes() {
  const result: { version: string; exe: string; arch: string; location: string }[] = [];
  for (const parent of new Set([
    process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)'],
  ])) {
    if (!parent || !path.isAbsolute(parent)) continue;
    const base = path.join(parent, '1cv8');
    const versions = await fs.readdir(base).catch(() => [] as string[]);
    for (const version of versions.sort((a, b) => b.localeCompare(a, 'ru', { numeric: true }))) {
      if (!/^\d+\.\d+\.\d+\.\d+$/.test(version)) continue;
      const location = path.join(base, version);
      const exe = path.join(location, 'bin', '1cv8.exe');
      if (!(await fs.stat(exe).catch(() => undefined))?.isFile()) continue;
      if (result.some(r => !path.relative(r.exe, exe))) continue;
      const arch = parent === process.env['ProgramFiles(x86)'] ? 'x86' : 'x86_64';
      result.push({ version, exe, location, arch });
    }
  }
  return result;
}

export function canCopyTestBase(binding: Binding) {
  return !!binding.id && binding.type === 'file' && binding.role === 'test' &&
    (binding.mode === 'strict' || binding.mode === 'auto') &&
    !binding.user && !!binding.exe && path.isAbsolute(binding.address) && !/[;"\x00-\x1f]/.test(binding.address);
}

interface CreateOptions {
  infobaseName: string;
  platformVersion: string;
  loadConfiguration: boolean;
  /** A local user selection only. Never accept connection data from the model. */
  copyFromId?: string;
}
export interface Infobases {
  bindings(root: string): Binding[];
  active?(root: string): string | undefined;
  current?(root: string): ProjectStateService | undefined;
  resolve?(root: string, binding: Binding): Promise<{
    service?: ProjectStateService;
    valid: () => boolean;
  }>;
  create(root: string, options: CreateOptions, confirm: (detail: string) => Promise<boolean>,
    signal?: AbortSignal, permitted?: () => boolean): Promise<Binding | undefined>;
}

async function mainConfiguration(root: string, project?: Project) {
  const folders = project ? project.components.filter(c => !c.extension).map(c => c.folder) : configurationFolders;
  for (const folder of folders) {
    const dir = await safe(root, folder);
    const file = await safe(dir, 'Configuration.xml');
    const stat = await fs.lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (stat?.isFile() && (await identifyXmlRoot(file)).extension === '.cf') return dir;
  }
  throw Error('Не найдена основная конфигурация в XML. Укажите её в проекте Кента или передайте loadConfiguration=false для пустой базы.');
}

// Only the extension supplies the destination, executable and binding storage.
export function projectInfobases(
  home: string,
  bindings: Infobases['bindings'],
  save: (root: string, binding: Binding, project?: Project) => Promise<void>,
): Infobases {
  return {
    bindings,
    create: (root, options, confirm, signal, permitted) => locked(home, 'create:' + root, async () => {
      const { infobaseName, platformVersion, loadConfiguration } = options;
      const existing = bindings(root);
      const snapshot = JSON.stringify(existing);
      if (existing.some(b => b.label.trim().toLowerCase() === infobaseName.trim().toLowerCase()))
        throw Error('К проекту уже привязана база с таким именем. Укажите другое имя новой тестовой базы.');
      const check = () => {
        signal?.throwIfAborted();
        if (permitted && !permitted()) throw Error('Рабочая область или разрешения изменились.');
        if (JSON.stringify(bindings(root)) !== snapshot) throw Error('Привязки изменились. Повторите создание базы.');
      };
      check();
      if (!infobaseName.trim() || infobaseName.length > 128 || /[\\/:*?"<>|\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(infobaseName))
        throw Error('Укажите имя базы без пути и специальных символов.');
      if (!/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(platformVersion))
        throw Error('Укажите версию платформы из listRuntimes, например 8.3.27 или 8.3.27.2342.');
      const runtime = (await installedRuntimes()).find(r =>
        r.version === platformVersion || r.version.startsWith(platformVersion + '.'));
      if (!runtime) throw Error('Платформа ' + platformVersion + ' не найдена. Проверьте listRuntimes.');
      const original = options.copyFromId ? existing.find(b => b.id === options.copyFromId) : undefined;
      if (options.copyFromId !== undefined && (!original || !canCopyTestBase(original) ||
          path.relative(runtime.exe, original.exe!)))
        throw Error('Выберите доступную тестовую файловую базу и ту же версию платформы.');
      const identity = original && databaseIdentity(original);
      const checkCopy = () => {
        check();
        if (original && databaseIdentity(original) !== identity) throw Error('Исходная база изменилась.');
      };
      const project = await openProject(root);
      const source = loadConfiguration ? await mainConfiguration(root, project) : undefined;
      const id = randomUUID();
      const address = path.join(home, 'infobases', id);
      const binding: Binding = {
        id, label: infobaseName, address, exe: runtime.exe, type: 'file', role: 'test', mode: 'strict', provider: 'designer',
      };
      const detail = [
        'Проект · ' + root, 'База · ' + infobaseName, 'Каталог · ' + address, 'Платформа · ' + runtime.exe,
        original && 'Выгрузить все данные тестовой базы «' + original.label + '» через Конфигуратор и восстановить в новой базе. Закройте сеансы исходной базы.\n' + original.address,
        source ? 'Загрузить основную конфигурацию с диска и обновить новую базу · ' + source : !original && 'Создать пустую базу',
        'Сделать новую базу активной с подтверждением изменений. Существующие привязки сохранятся.',
      ].filter(Boolean).join('\n');
      if (!await confirm(detail)) return;
      const create = async (xml?: string) => {
        check();
        if (JSON.stringify(project) !== JSON.stringify(await openProject(root)))
          throw Error('Описание проекта изменилось. Повторите создание базы.');
        await fs.mkdir(path.dirname(address), { recursive: true, mode: 0o700 });
        check();
        if (original) {
          await locked(home, 'project:' + root, () => locked(home, 'file:' + original.address, () =>
            temporary(path.join(home, 'tmp'), async tmp => {
              checkCopy();
              const file = path.join(tmp, 'copy.dt');
              const designer = new Designer(original, path.join(home, 'tmp'), async () => undefined);
              await designer.dumpTestCopy(file, signal);
              checkCopy();
              await createFileInfobase(runtime.exe, address, xml, signal, { file, check: checkCopy });
            })));
        } else {
          await createFileInfobase(runtime.exe, address, xml, signal);
        }
        try {
          check();
          if (!xml && !original) {
            // Authorize the first load only against the exact empty configuration just created here.
            const designer = new Designer(binding, path.join(home, 'tmp'), async () => undefined);
            const empty = await designer.probe({ folder: '.', format: '2.21' }, signal).catch(() => undefined);
            // CREATEINFOBASE may leave the platform's own initial configuration pending.
            if (empty && empty.pending !== null) binding.emptyRevision = empty.revision;
            check();
          }
          await save(root, binding, project);
        } catch (err) {
          throw Error('База создана в ' + address + '. Проверьте привязку вручную. ' + message(err));
        }
        return binding;
      };
      if (!source) return create();
      return temporary(path.join(home, 'tmp'), async xml => {
        check();
        if (source !== await mainConfiguration(root, project)) throw Error('Изменился каталог конфигурации.');
        const manifest = await inspectTree(source, signal);
        await materialize(xml, manifest, () => source, signal);
        if ((await identifyXmlRoot(xml)).extension !== '.cf') throw Error('Требуется основная конфигурация.');
        return create(xml);
      });
    }),
  };
}
