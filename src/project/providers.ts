import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { identifyXmlRoot, Unwrapper } from '../unwrapper/engine';
import { Binding, Component, digest, inspectTree, stamp } from './model';

export interface Probe {
  revision: string;
  pending: boolean | null;
  main?: string;
  applied?: string;
  changed?: number;
  report?: string;
}
export interface Provider {
  kind: 'native' | 'designer';
  probe(c: Component, signal?: AbortSignal): Promise<Probe>;
  extensions(signal?: AbortSignal): Promise<string[]>;
  export(c: Component, dir: string, probe: Probe, signal?: AbortSignal, applied?: boolean): Promise<void>;
  import(
    c: Component,
    dir: string,
    probe: Probe,
    before: () => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void>;
  update(c: Component, signal?: AbortSignal): Promise<void>;
  check(c: Component, signal?: AbortSignal): Promise<string>;
  recover?(): Promise<void>;
}
export const stale = 'Состояние изменилось. Повторите сверку.';
export async function temporary<T>(parent: string, f: (dir: string) => Promise<T>): Promise<T> {
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await fs.mkdtemp(path.join(parent, 'work-'));
  try {
    return await f(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
export function engineError(error: unknown): string {
  const raw = error instanceof Error ? error.message : '';
  if (raw.includes('recovery_required'))
    return 'Обнаружен журнал незавершённой записи. Требуется восстановление.';
  if (raw.includes('"busy"')) return 'База занята. Закройте сеансы или выберите Конфигуратор.';
  if (raw.includes('"stale"')) return stale;
  if (/capacity|space|allocation|index overflow/i.test(raw))
    return 'Недостаточно места в CONFIGSAVE для безопасной записи. Используйте Конфигуратор.';
  if (raw.includes('unsupported_or_invalid'))
    return 'Неподдерживаемый формат или повреждение базы. Запись заблокирована.';
  return 'Развертка не смогла выполнить операцию. Проверьте версию движка и формат конфигурации.';
}
export async function exportContainer(
  cli: Unwrapper,
  file: string,
  to: string,
  c: Component,
  signal?: AbortSignal,
) {
  const report = await cli.exportXml(file, to, c.format, signal);
  if (!/^записано файлов:\s*[1-9]\d*\s*$/iu.test(report))
    throw new Error('Не удалось подтвердить полноту выгрузки XML');
}

export class Native implements Provider {
  readonly kind = 'native';
  readonly file: string;
  constructor(
    private cli: Unwrapper,
    private binding: Binding,
    private temp: string,
    private designer?: Designer,
  ) {
    if (binding.type !== 'file') throw new Error('Развертка работает только с файловыми базами');
    this.file = path.join(binding.address, '1Cv8.1CD');
  }
  async command<T>(cmd: string, args: string[] = [], signal?: AbortSignal): Promise<T> {
    try {
      return await this.cli.database<T>([cmd, this.file, ...args], signal);
    } catch (e) {
      signal?.throwIfAborted();
      throw new Error(engineError(e));
    }
  }
  private async list(signal?: AbortSignal) {
    return (await this.command<{ extensions: (Probe & { name: string })[] }>('db-extensions', [], signal))
      .extensions;
  }
  async extensions(signal?: AbortSignal) {
    return (await this.list(signal)).map((e) => e.name);
  }
  async probe(c: Component, signal?: AbortSignal): Promise<Probe> {
    if (!c.extension) {
      const p = await this.command<Probe & { records: number }>('db-status', [], signal);
      if (!p.records)
        throw new Error('Основная конфигурация пуста. Для инициализации выберите Конфигуратор.');
      return p;
    }
    const entry = (await this.list(signal)).find((x) => x.name === c.extension);
    if (!entry) throw new Error('Расширение не найдено в базе');
    return { ...entry, main: entry.revision, revision: digest(entry.revision + entry.applied) };
  }
  async export(c: Component, dir: string, probe: Probe, signal?: AbortSignal, applied = false) {
    await temporary(this.temp, async (t) => {
      const file = path.join(t, c.extension ? 'main.cfe' : 'main.cf');
      const view = c.extension ? (applied ? 'applied:' : 'ext:') + c.extension : applied ? 'applied' : 'main';
      const result = await this.command<Probe>('db-export', [view, file], signal);
      if (result.revision !== (applied ? probe.applied : probe.main)) throw new Error(stale);
      await exportContainer(this.cli, file, dir, c, signal);
    });
  }
  async import(c: Component, dir: string, probe: Probe, before: () => Promise<void>, signal?: AbortSignal) {
    if (
      this.binding.role === 'production' ||
      this.binding.mode === 'read' ||
      c.extension ||
      c.format === '2.17' ||
      /^\\\\/.test(this.file)
    ) {
      throw new Error(
        'Прямая запись доступна для основной конфигурации локальной базы разработки или тестирования в формате XML 2.20 или 2.21',
      );
    }
    if ((await fs.lstat(this.file)).nlink !== 1) throw new Error('Запись через жёсткую ссылку запрещена');
    await temporary(this.temp, async (t) => {
      const file = path.join(t, 'target.cf');
      const verify = path.join(t, 'verify');
      await this.cli.buildFile(await identifyXmlRoot(dir), file, signal);
      await exportContainer(this.cli, file, verify, c, signal);
      if (stamp(await inspectTree(verify, signal)) !== stamp(await inspectTree(dir, signal))) {
        throw new Error('После контрольной сборки XML изменился. Запись отменена.');
      }
      await before();
      await this.command('db-import', [file, probe.revision], signal);
    });
  }
  async check(c: Component, signal?: AbortSignal) {
    await this.command('db-verify', [], signal);
    if (this.designer) return 'Контейнеры проверены. ' + (await this.designer.check(c, signal));
    return 'Развертка проверила структуру контейнеров. Логическая проверка Конфигуратором не выполнялась.';
  }
  async update(c: Component, signal?: AbortSignal) {
    if (!this.designer) throw new Error('Для применения конфигурации БД укажите путь к Конфигуратору');
    await this.designer.update(c, signal);
  }
  async recover() {
    if (this.binding.mode === 'read' || this.binding.role === 'production')
      throw new Error('Восстановление недоступно для этой привязки');
    await this.command('db-recover');
  }
}

export function pendingFromReport(report: string): boolean | null {
  const lines = report
    .replace(/^\ufeff/, '')
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!['***-', '-->-', '<---', '^-'].every((p, i) => lines[i]?.startsWith(p))) return null;
  return lines.length > 4;
}
function quote(value: string) {
  if (/[\x00-\x1f"]/.test(value))
    throw new Error('Кавычки и управляющие символы в параметрах запуска не поддерживаются');
  return '"' + value + '"';
}

// A Designer log can include paths, server names, credentials and source text.
// Classify it locally and only return a fixed message to the tool and chat.
export function designerIssue(log: string): string {
  if (/аутентификаци[яи].{0,65}(?:не прошла|ошиб|не выполнена)|неверн.{0,25}парол|неправильное имя пользователя|authentication failed|invalid (?:user|password)/i.test(log))
    return 'Конфигуратор отклонил вход. Проверьте учётные данные привязки.';
  if (/монопольн.{0,40}(?:доступ|режим|блокиров)|блокировк.{0,30}(?:базы|конфигурации)|exclusive (?:lock|access)|database is locked/i.test(log))
    return 'Не удалось получить монопольный доступ к базе. Проверьте активные сеансы.';
  if (/недостаточно (?:свободного )?места|not enough space|disk full/i.test(log))
    return 'Недостаточно места на диске для операции Конфигуратора.';
  if (/лицензи[яи].{0,30}не обнаружен|не найден.{0,15}лицензи|license not found/i.test(log))
    return 'Платформа не нашла лицензию 1С.';
  if (/отказано в доступе|недостаточно прав|access (?:is )?denied|permission denied/i.test(log))
    return 'Проверьте права доступа к базе и временной папке Конфигуратора.';
  if (/информационная база не обнаружена|файл базы данных не обнаружен|infobase not found/i.test(log))
    return 'Конфигуратор не обнаружил базу. Проверьте адрес выбранной привязки.';
  return 'Проверьте версию платформы, права и активные сеансы.';
}

export class Designer implements Provider {
  readonly kind = 'designer';
  constructor(
    private binding: Binding,
    private temp: string,
    private password: () => Promise<string | undefined>,
  ) {}
  private ext(c: Component) {
    return c.extension ? ['-Extension', quote(c.extension)] : [];
  }
  private async run(args: string[], signal?: AbortSignal, write = false) {
    const { exe, address, user, type } = this.binding;
    if (!exe || !path.isAbsolute(exe) || path.basename(exe).toLowerCase() !== '1cv8.exe')
      throw new Error('Укажите установленный 1cv8.exe');
    return temporary(this.temp, async (dir) => {
      const rsp = path.join(dir, 'arguments.txt'),
        log = path.join(dir, 'out.log');
      const options = [
        'DESIGNER',
        (type === 'server' ? '/S' : '/F') + quote(address),
        '/DisableStartupDialogs',
        '/DisableStartupMessages',
        '/Out',
        quote(log),
      ];
      if (user) {
        const password = await this.password();
        if (password === undefined) throw new Error('Заново укажите учётные данные в настройках привязки');
        options.push('/N' + quote(user), '/P' + quote(password));
      }
      const params = options.concat(args);
      const legacy = /[\\/]8\.3\.(?:\d|1\d|2[0-6])\./.test(exe);
      if (user) {
        const content = params.join(' ');
        if (legacy && /[^\x20-\x7e]/.test(content))
          throw new Error('Для этой платформы и кириллицы в параметрах выберите аутентификацию ОС.');
        await fs.writeFile(rsp, (legacy ? '' : '\uFEFF') + content, { mode: 0o600, flag: 'wx' });
      }
      signal?.throwIfAborted();
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const proc = spawn(exe, user ? ['@' + rsp] : params.map((x) => x.replaceAll('"', '')), {
          cwd: dir,
          windowsHide: true,
          stdio: 'ignore',
          shell: false,
        });
        const abort = () => {
          if (!write) proc.kill();
        };
        const timer = write ? undefined : setTimeout(abort, 600_000);
        signal?.addEventListener('abort', abort, { once: true });
        proc.on('error', () => reject(new Error('Не удалось запустить Конфигуратор')));
        proc.on('close', (code) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          if (!write && signal?.aborted) return reject(signal.reason);
          resolve(code);
        });
      });
      if (exitCode !== 0) {
        const reason = await fs.readFile(log, 'utf8').then(designerIssue, () => designerIssue(''));
        const stage = args.includes('-ConfigDumpInfoOnly') ? ' (сверка версий)' : '';
        throw Error('Ошибка Конфигуратора в ' + args[0] + stage + ' (' + exitCode + '). ' + reason);
      }
      return fs.readFile(log, 'utf8');
    });
  }
  async dumpTestCopy(file: string, signal?: AbortSignal) {
    const b = this.binding;
    if (b.type !== 'file' || b.role !== 'test' || b.mode === 'read' || b.user)
      throw Error('Копирование доступно только для тестовой файловой базы без сохранённых учётных данных.');
    await this.run(['/DumpIB', quote(file)], signal);
    const info = await fs.lstat(file);
    if (!info.isFile() || !info.size || info.nlink !== 1) throw Error('Не удалось проверить выгрузку тестовой базы.');
  }
  async extensions(signal?: AbortSignal) {
    const log = await this.run(['/DumpDBCfgList', '-AllExtensions'], signal);
    return log
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter((x) => /^[\p{L}_][\p{L}\p{N}_]*$/u.test(x));
  }
  async probe(c: Component, signal?: AbortSignal): Promise<Probe> {
    return temporary(this.temp, async (t) => {
      const out = path.join(t, 'versions'),
        report = path.join(t, 'delta.txt');
      // Designer does not combine -ConfigDumpInfoOnly and -Extension.
      await this.run(
        ['/DumpConfigToFiles', quote(out), ...(c.extension ? this.ext(c) : ['-ConfigDumpInfoOnly'])],
        signal,
      );
      const main = digest(await fs.readFile(path.join(out, 'ConfigDumpInfo.xml')));
      let pending: boolean | null = null;
      let delta = '';
      try {
        const pair = c.extension
          ? [
              '-FirstConfigurationType',
              'ExtensionConfiguration',
              '-FirstName',
              quote(c.extension),
              '-SecondConfigurationType',
              'ExtensionDBConfiguration',
              '-SecondName',
              quote(c.extension),
            ]
          : ['-FirstConfigurationType', 'MainConfiguration', '-SecondConfigurationType', 'DBConfiguration'];
        await this.run(
          [
            '/CompareCfg',
            ...pair,
            '-ReportType',
            'Brief',
            '-ReportFormat',
            'txt',
            '-ReportFile',
            quote(report),
          ],
          signal,
        );
        const bytes = await fs.readFile(report);
        delta = bytes.toString(bytes[0] === 255 && bytes[1] === 254 ? 'utf16le' : 'utf8');
        pending = pendingFromReport(delta);
      } catch {
        signal?.throwIfAborted();
      }
      return { revision: digest(main + delta), main, pending, report: delta };
    });
  }
  async export(c: Component, dir: string, probe: Probe, signal?: AbortSignal, applied = false) {
    if (applied) throw new Error('Для сравнения с применённой конфигурацией выберите Развертку');
    await this.run(['/DumpConfigToFiles', quote(dir), ...this.ext(c)], signal);
    if (digest(await fs.readFile(path.join(dir, 'ConfigDumpInfo.xml'))) !== probe.main)
      throw new Error(stale);
  }
  async import(c: Component, dir: string, _probe: Probe, before: () => Promise<void>, signal?: AbortSignal) {
    if (this.binding.mode === 'read') throw new Error('Только чтение');
    // before() rechecks the platform revision after the potentially long project scan.
    await before();
    await this.run(['/LoadConfigFromFiles', quote(dir), ...this.ext(c)], signal, true);
  }
  async update(c: Component, signal?: AbortSignal) {
    if (this.binding.mode === 'read') throw new Error('Только чтение');
    await this.run(['/UpdateDBCfg', '-Dynamic-', '-WarningsAsErrors', ...this.ext(c)], signal, true);
  }
  async check(c: Component, signal?: AbortSignal) {
    await this.run(['/CheckConfig', '-LogicalIntegrity', ...this.ext(c)], signal);
    return 'Конфигуратор выполнил проверку логической целостности.';
  }
}
