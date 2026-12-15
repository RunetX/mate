import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import {
  contentHash,
  digest,
  Manifest,
  parallel,
  persist,
  planPath,
  parseProject,
  Project,
  readJson,
  safe,
} from './model';
import { stale } from './providers';

const execute = promisify(execFile);
export interface GitStatus {
  branch: string;
  head: string;
  changed: number;
  conflicts: number;
  ahead?: number;
  behind?: number;
  fingerprint: string;
}
export async function gitStatus(root: string, signal?: AbortSignal): Promise<GitStatus> {
  try {
    const { stdout } = await execute(
      'git',
      ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v2', '--branch', '-z'],
      { cwd: root, windowsHide: true, signal, maxBuffer: 32 * 1024 * 1024 },
    );
    const records = stdout.split('\0');
    const field = (name: string) =>
      records.find((x) => x.startsWith('# branch.' + name + ' '))?.split(' ')[2] || '';
    const counts = records.find((x) => x.startsWith('# branch.ab '))?.split(' ');
    let changed = 0,
      conflicts = 0;
    for (let i = 0; i < records.length; i++) {
      if (records[i].startsWith('u ')) conflicts++;
      if (/^[12u?] /.test(records[i])) changed++;
      if (records[i].startsWith('2 ')) i++;
    }
    return {
      branch: field('head'),
      head: field('oid'),
      ahead: counts ? Number(counts[2]) : undefined,
      behind: counts ? -Number(counts[3]) : undefined,
      changed,
      conflicts,
      fingerprint: digest(stdout),
    };
  } catch {
    signal?.throwIfAborted();
    throw new Error('Не удалось проверить Git. Проверьте привязку репозитория.');
  }
}

export async function projectFile(root: string) {
  for (const name of ['.kent', planPath]) {
    const stat = await fs.lstat(path.join(root, name)).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (stat?.isSymbolicLink()) throw new Error('Ссылки в настройках проекта запрещены');
  }
  return path.join(root, planPath);
}
export async function openProject(root: string): Promise<Project | undefined> {
  try {
    return parseProject(await fs.readFile(await projectFile(root), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
}
export async function locked<T>(home: string, key: string, fn: () => Promise<T>): Promise<T> {
  const file = path.join(home, 'locks', digest(key.toLowerCase()) + '.lock');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const owner = { pid: process.pid, id: randomUUID() };
  const acquire = () => fs.writeFile(file, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
  try {
    await acquire();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    const old = await readJson(file, owner);
    let dead = false;
    try {
      process.kill(old.pid, 0);
    } catch (err) {
      dead = (err as NodeJS.ErrnoException).code === 'ESRCH';
    }
    if (!dead) throw new Error('Другой процесс Кента выполняет операцию. Повторите сверку позже.');
    // Only one contender may retire a particular stale lock.
    const guard = file + '.' + old.id;
    await fs.writeFile(guard, '', { flag: 'wx' });
    try {
      if ((await readJson(file, owner)).id !== old.id) throw new Error(stale);
      await fs.unlink(file);
      await acquire();
    } finally {
      await fs.rm(guard, { force: true });
    }
  }
  try {
    return await fn();
  } finally {
    if ((await readJson(file, owner)).id === owner.id) await fs.rm(file, { force: true });
  }
}

export function fileMap(m: Manifest): Map<string, string> {
  const files = new Map<string, string>(),
    unique = new Set<string>();
  for (const { files: entries } of Object.values(m))
    for (const [file, hash] of Object.entries(entries)) {
      if (unique.has(file.toLowerCase())) throw new Error('Совпадают имена файлов объектов');
      unique.add(file.toLowerCase());
      files.set(file, hash);
    }
  return files;
}
export async function checkedRead(dir: string, file: string, expected: string | undefined) {
  const full = await safe(dir, file);
  const bytes = await fs.readFile(full).catch((e) => {
    if (e.code !== 'ENOENT') throw e;
    return undefined;
  });
  if ((bytes && contentHash(file, bytes)) !== expected) throw new Error(stale);
  return bytes;
}
export async function materialize(
  dir: string,
  m: Manifest,
  source: (id: string) => string,
  signal?: AbortSignal,
) {
  fileMap(m);
  await fs.mkdir(dir, { recursive: true });
  await parallel(Object.entries(m), async ([id, r]) => {
    for (const [file, hash] of Object.entries(r.files)) {
      signal?.throwIfAborted();
      const bytes = await checkedRead(source(id), file, hash);
      const target = await safe(dir, file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, bytes!, { flag: 'wx' });
    }
  });
}

// Save all before-images before replacing the first project file.
export async function publish(
  dir: string,
  source: string,
  backup: string,
  from: Manifest,
  to: Manifest,
  guard: (file: string) => void,
  before: () => Promise<void>,
  signal?: AbortSignal,
) {
  const a = fileMap(from),
    b = fileMap(to);
  const changes = [...new Set([...a.keys(), ...b.keys()])].filter((f) => a.get(f) !== b.get(f));
  const lower = new Set(changes.map((f) => f.toLowerCase()));
  if (lower.size !== changes.length)
    throw new Error('Переименование с изменением регистра требует ручного согласования');
  const plan = changes.map((file) => ({ file, old: a.get(file), next: b.get(file) }));
  for (const { file, old, next } of plan) {
    signal?.throwIfAborted();
    guard(await safe(dir, file));
    const bytes = await checkedRead(dir, file, old);
    if (bytes) {
      const dst = await safe(backup, file);
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.writeFile(dst, bytes, { flag: 'wx' });
    }
    if (next) await checkedRead(source, file, next);
  }
  await persist(path.join(backup, 'plan.json'), plan);
  await before();
  const done: typeof plan = [];
  async function replace(file: string, expected: string | undefined, hash: string | undefined, tree: string) {
    const target = await safe(dir, file);
    guard(target);
    if (!hash) {
      await checkedRead(dir, file, expected);
      await fs.unlink(target);
      return;
    }
    const bytes = await checkedRead(tree, file, hash);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmp = target + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(tmp, bytes!, { flag: 'wx' });
      await checkedRead(dir, file, expected);
      if (expected) await fs.rename(tmp, target);
      else await fs.copyFile(tmp, target, fs.constants.COPYFILE_EXCL);
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }
  try {
    for (const item of plan) {
      signal?.throwIfAborted();
      await replace(item.file, item.old, item.next, source);
      done.push(item);
    }
  } catch (e) {
    for (const item of done.reverse()) {
      try {
        await replace(item.file, item.next, item.old, backup);
      } catch {
        throw new Error('Нужна ручная проверка. Предыдущие версии файлов сохранены в журнале Кента.');
      }
    }
    throw e;
  }
}
