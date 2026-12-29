import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

async function run(exe: string, cwd: string, args: string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const flags = ['/DisableStartupDialogs', '/DisableStartupMessages', '/Out', path.join(cwd, 'out.log')];
    const child = spawn(exe, [...args, ...flags], {
      cwd,
      windowsHide: true,
      shell: false,
      stdio: 'ignore',
    });
    let failed = false, timedOut = false;
    const stop = () => child.kill();
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, 600_000);
    signal?.addEventListener('abort', stop, { once: true });
    // Wait for close even on cancellation so the platform has released the database.
    child.once('error', () => {
      failed = true;
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) return reject(signal.reason);
      if (timedOut) return reject(new Error('Превышено время выполнения ' + args[0]));
      if (failed) return reject(new Error('Не удалось запустить 1cv8.exe'));
      if (code !== 0) {
        const stage = args[0] === 'CREATEINFOBASE' ? 'создания базы' :
          args.includes('/RestoreIB') ? 'восстановления копии в новую базу' : 'загрузки конфигурации и обновления базы';
        return reject(new Error('Ошибка ' + stage + ' (код 1С ' + code + ')'));
      }
      resolve();
    });
  });
}

async function checkDatabase(directory: string) {
  const file = path.join(directory, '1Cv8.1CD');
  const stat = await fs.lstat(file).catch(() => undefined);
  if (stat?.isFile() && stat.nlink === 1) {
    const handle = await fs.open(file, 'r');
    try {
      const { buffer } = await handle.read(Buffer.alloc(8));
      if (buffer.toString() === '1CDBMSV8') return;
    } finally {
      await handle.close();
    }
  }
  throw new Error('1С не создала корректный файл 1Cv8.1CD');
}

// The caller selects the installed platform, a private parent and an optional XML snapshot.
export async function createFileInfobase(
  exe: string,
  directory: string,
  xml: string | undefined,
  signal?: AbortSignal,
  backup?: { file: string; check: () => void },
): Promise<void> {
  signal?.throwIfAborted();
  if (!path.isAbsolute(exe) || path.basename(exe).toLowerCase() !== '1cv8.exe')
    throw new Error('Укажите установленный 1cv8.exe');
  if (!path.isAbsolute(directory) || /[;"\x00-\x1f]/.test(directory) || (xml !== undefined && !path.isAbsolute(xml)))
    throw new Error('Недопустимый путь к базе или выгрузке конфигурации');

  // Never run cleanup for a pre-existing directory, even if it is empty.
  await fs.mkdir(directory, { mode: 0o700 });
  const owner = await fs.lstat(directory, { bigint: true });
  const owned = async () => {
    const now = await fs.lstat(directory, { bigint: true }).catch(() => undefined);
    return now?.isDirectory() && now.dev === owner.dev && now.ino === owner.ino;
  };
  try {
    if (!owner.isDirectory()) throw new Error('Каталог новой базы изменён');
    // 1C parses File= again after Windows unwraps argv. Use the exclusive cwd
    // so that spaces in the absolute directory do not split the connection string.
    const steps = [['CREATEINFOBASE', 'File=.;']];
    if (backup) steps.push(['DESIGNER', '/F' + directory, '/RestoreIB', backup.file]);
    if (xml) steps.push(['DESIGNER', '/F' + directory, '/LoadConfigFromFiles', xml, '/UpdateDBCfg', '-Dynamic-']);
    for (const args of steps) {
      backup?.check();
      if (!(await owned())) throw new Error('Каталог новой базы изменён');
      await run(exe, directory, args, signal);
      if (!(await owned())) throw new Error('Каталог новой базы изменён');
      await checkDatabase(directory);
    }
    await fs.rm(path.join(directory, 'out.log'), { force: true });
    signal?.throwIfAborted();
  } catch (error) {
    if (await owned()) await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
}
