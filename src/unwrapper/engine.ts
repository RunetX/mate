import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export const xmlFormats = ['2.21', '2.20', '2.17'] as const;
export type XmlFormat = typeof xmlFormats[number];
export const readActions = ['info', 'tree', 'search', 'module', 'verify'] as const;
export type ReadAction = typeof readActions[number];

export function isContainer(file: string): boolean {
  return /\.(cf|cfe|epf)$/i.test(file);
}

export function resolveExecutable(extensionRoot: string, configuredPath: string): string {
  const override = configuredPath.trim();
  if (override) {
    if (!path.isAbsolute(override) || (process.platform === 'win32' && !/\.exe$/i.test(override))) {
      throw new Error('В mate1c.cfUnwrapperPath укажите абсолютный путь к исполняемому файлу cf-unwrapper.');
    }
    return override;
  }
  if (process.platform === 'win32' && process.arch === 'x64') {
    return path.join(extensionRoot, 'dist', 'bin', 'win32-x64', 'cf-unwrapper.exe');
  }
  throw new Error('Укажите путь к Развертке в пользовательской настройке mate1c.cfUnwrapperPath.');
}

interface RunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  offset?: number;
  limit?: number;
}

// Keep draining large trees, retaining only the requested page and bounded diagnostics.
async function run(executable: string, args: string[], options: RunOptions): Promise<string> {
  const { signal, timeoutMs, offset = 0, limit = 8_000_000 } = options;
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: path.dirname(executable),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
    let output = '';
    let size = 0;
    let errors = '';
    let timedOut = false;
    const stop = () => child.kill();
    const timer = timeoutMs && setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const from = Math.max(0, offset - size);
      output += chunk.slice(from, from + limit - output.length);
      size += chunk.length;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      errors += chunk.slice(0, 8_000 - errors.length);
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      reject(err.code === 'ENOENT'
        ? new Error('Развертка не найдена. Установите пакет со встроенной утилитой или задайте mate1c.cfUnwrapperPath.')
        : err);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) return reject(signal.reason);
      if (timedOut) return reject(new Error('Развертка не успела обработать файл. Запустите команду из Проводника.'));
      if (code !== 0) return reject(new Error(errors.trim() || 'Ошибка Развертки, код ' + code));
      if (size > offset + limit) {
        output += options.limit
          ? '\n… Продолжение через cf_read с offset=' + (offset + limit)
          : '\n… Вывод сокращён.';
      }
      // Drop the newline from the CLI's writeln!, preserving BSL whitespace.
      resolve(output.endsWith('\n') && size <= offset + limit ? output.slice(0, -1) : output);
    });
  });
}

export interface XmlRoot {
  source: string;
  extension: '.cf' | '.cfe' | '.epf';
}

export type BuildInput = XmlRoot | { name: string };

async function requireNewTarget(target: string): Promise<void> {
  try {
    await fs.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error('Путь уже существует. Выберите новое имя для ' + target);
}

export async function identifyXmlRoot(input: string): Promise<XmlRoot> {
  const file = (await fs.stat(input)).isDirectory() ? path.join(input, 'Configuration.xml') : input;
  if (path.extname(file).toLowerCase() !== '.xml') throw new Error('Выберите корневой XML выгрузки.');
  const handle = await fs.open(file, 'r');
  try {
    // The root type and extension purpose precede the potentially large ChildObjects list.
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(128 * 1024));
    const xml = buffer.toString('utf8', 0, bytesRead).replace(/<!--[\s\S]*?-->/g, '');
    const kind = /<MetaDataObject\b[^>]*>\s*<(\w+)\b/.exec(xml)?.[1];
    if (kind === 'ExternalDataProcessor') return { source: file, extension: '.epf' };
    if (kind === 'Configuration' && path.basename(file).toLowerCase() === 'configuration.xml') {
      return {
        source: path.dirname(file),
        extension: /<ConfigurationExtensionPurpose\b/.test(xml) ? '.cfe' : '.cf',
      };
    }
    throw new Error('Выберите Configuration.xml или корневой XML внешней обработки.');
  } finally {
    await handle.close();
  }
}

export class Unwrapper {
  constructor(private readonly executable: () => string) {}

  async database<T>(args: string[], signal?: AbortSignal): Promise<T> {
    if (!/^db-(status|extensions|export|config|diff|verify|import|recover)$/.test(args[0])) {
      throw new Error('Неизвестная операция с информационной базой');
    }
    signal?.throwIfAborted();
    // Once the engine has acquired its exclusive lock it must finish or roll back.
    const write = args[0] === 'db-import' || args[0] === 'db-recover';
    const raw = await run(this.executable(), args, write ? {} : { signal });
    const result = JSON.parse(raw);
    if (result?.api !== 1) throw new Error('Обновите Развертку для работы с базами');
    return result as T;
  }

  async read(file: string, action: ReadAction, value?: string, options: RunOptions = {}): Promise<string> {
    if (!isContainer(file)) throw new Error('Выберите файл .cf, .cfe или .epf.');
    if (!readActions.includes(action)) throw new Error('Недопустимая операция чтения.');
    const args = [action, file];
    if (action === 'tree') args.push('--all');
    if (action === 'search' || action === 'module') {
      if (!value?.trim() || value === '--format' || value.includes('\0')) {
        throw new Error(action === 'search' ? 'Укажите текст поиска.' : 'Укажите идентификатор записи модуля из дерева.');
      }
      args.push(value);
    }
    return run(this.executable(), args, options);
  }

  async exportXml(
    file: string, directory: string, format: XmlFormat, signal?: AbortSignal,
    validate?: (staging: string) => Promise<void>,
  ): Promise<string> {
    if (!isContainer(file) || !xmlFormats.includes(format)) throw new Error('Недопустимый формат выгрузки.');
    const executable = this.executable();
    await requireNewTarget(directory);
    // A downgrade may fail after writing thousands of files. Publish only a complete export.
    const staging = await fs.mkdtemp(path.join(path.dirname(directory), '.kent-'));
    try {
      const args = ['export', file, staging];
      if (format !== '2.21') args.push('--format', format);
      const report = await run(executable, args, { signal });
      signal?.throwIfAborted();
      await validate?.(staging);
      await requireNewTarget(directory);
      signal?.throwIfAborted();
      await fs.rename(staging, directory);
      return report;
    } catch (error) {
      await fs.rm(staging, { recursive: true, force: true, maxRetries: 3 });
      if (error instanceof Error && error.name !== 'AbortError') {
        error.message = error.message.replaceAll(staging + path.sep, '');
      }
      throw error;
    }
  }

  async buildFile(input: BuildInput, target: string, signal?: AbortSignal): Promise<void> {
    const executable = this.executable();
    const extension = 'name' in input ? '.epf' : input.extension;
    if (path.extname(target).toLowerCase() !== extension) {
      throw new Error('Требуется новый файл с расширением ' + extension);
    }
    await requireNewTarget(target);
    // import writes its own temporary file. Keep both names private and never replace a user file.
    const staging = await fs.mkdtemp(path.join(path.dirname(target), '.kent-'));
    const output = path.join(staging, 'result' + extension);
    try {
      const args = 'name' in input ? ['new-epf', input.name, output] : ['import', input.source, output];
      await run(executable, args, { signal });
      signal?.throwIfAborted();
      await fs.copyFile(output, target, constants.COPYFILE_EXCL);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error('Файл уже существует. Выберите новое имя для сборки.');
      }
      throw err;
    } finally {
      await fs.rm(staging, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
