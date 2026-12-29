import { spawn } from 'node:child_process';
import type { BigIntStats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Binding } from './model';

// This is a startup check, not a wait for authentication or application readiness.
const startupMs = 1_500;
const unsafe = /[;"\x00-\x1f]/;
// Windows treats /option and \folder as absolute paths on the current drive.
const absolute = (value: string) => path.isAbsolute(value) &&
  (process.platform !== 'win32' || path.parse(value).root.length > 1);

type ReviewedObject = { file: string; bytes: Buffer; valid?: () => boolean };

// Never reopen a path in the workspace after the caller has verified the approved bytes.
async function prepareObject({ file, bytes }: ReviewedObject, signal?: AbortSignal) {
  const name = path.basename(file);
  if (!absolute(file) || unsafe.test(file) || name.includes(':') || !/\.(epf|erf)$/i.test(name))
    throw new Error('Для запуска нужен файл внешней обработки EPF или отчёта ERF');
  let copy: string | undefined;
  let owner: BigIntStats | undefined;
  const remove = async () => {
    if (!copy) return;
    const now = await fs.lstat(copy, { bigint: true }).catch(() => undefined);
    if (owner && now?.isFile() && now.dev === owner.dev && now.ino === owner.ino)
      await fs.unlink(copy).catch(() => {});
    // 1C may have created other files. Never remove a nonempty directory.
    await fs.rmdir(path.dirname(copy)).catch(() => {});
  };
  try {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-enterprise-'));
    copy = path.join(dir, name);
    const handle = await fs.open(copy, 'wx', 0o600);
    try {
      owner = await handle.stat({ bigint: true });
      await handle.writeFile(bytes, { signal });
    } finally {
      await handle.close();
    }
    return { file: copy, remove };
  } catch {
    await remove();
    signal?.throwIfAborted();
    throw new Error('Не удалось подготовить копию внешнего объекта для запуска 1С');
  }
}

/** Start only an approved binding and, optionally, a reviewed external object. */
export async function runEnterprise(
  binding: Binding,
  object: ReviewedObject | undefined,
  signal?: AbortSignal,
  hidden = false,
): Promise<number> {
  signal?.throwIfAborted();
  const { exe, type, address, user } = binding;
  if (!exe || !absolute(exe) || path.basename(exe).toLowerCase() !== '1cv8.exe' || unsafe.test(exe))
    throw new Error('Укажите установленный 1cv8.exe');
  const file = type === 'file';
  const valid = file ? absolute(address) : type === 'server' && /^[^\\/]+\\[^\\/]+$/.test(address);
  if (!valid || unsafe.test(address))
    throw new Error('Недопустимый адрес информационной базы');
  const args = ['ENTERPRISE', (file ? '/F' : '/S') + address];
  if (user) {
    if (unsafe.test(user) || user.includes('/')) throw new Error('Недопустимое имя пользователя базы');
    // The interactive 1C login dialog takes the password. Never request it from SecretStorage.
    args.push('/WA-', '/N' + user);
  }
  const copy = object ? await prepareObject(object, signal) : undefined;
  if (copy) args.push('/Execute', copy.file);
  let allowed = true;
  const failed = () => new Error('Не удалось запустить 1С:Предприятие');
  let child;
  try {
    if (object?.valid) {
      allowed = false;
      if (!object.valid()) throw failed();
      allowed = true;
    }
    signal?.throwIfAborted();
    child = spawn(exe, args, {
      cwd: path.dirname(exe), shell: false, detached: true, windowsHide: hidden, stdio: 'ignore',
    });
  } catch {
    await copy?.remove();
    signal?.throwIfAborted();
    if (!allowed) throw new Error('Проект или права изменились. Повторите запуск.');
    throw failed();
  }
  return new Promise<number>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      child.off('exit', exited);
      child.off('error', onError);
      child.unref();
    };
    const exited = (code: number | null) => {
      cleanup();
      reject(new Error('Клиент 1С завершился при запуске' + (code === null ? '' : ' (код ' + code + ')')));
    };
    const onError = () => {
      cleanup();
      reject(failed());
    };
    const abort = () => {
      cleanup();
      reject(signal?.reason);
      // A failed kill emits an error even when the process has already gone away.
      child.once('error', onError);
      if (copy) child.once('exit', copy.remove);
      if (child.pid) child.kill();
    };
    const timer = setTimeout(() => {
      if (!child.pid) return onError();
      if (child.exitCode !== null || child.signalCode !== null) return exited(child.exitCode);
      cleanup();
      if (copy) child.once('exit', copy.remove);
      resolve(child.pid);
    }, startupMs);
    child.once('error', onError);
    child.once('exit', exited);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  }).catch(async error => {
    await copy?.remove();
    throw error;
  });
}
