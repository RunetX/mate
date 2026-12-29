import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { setTimeout as pause } from 'node:timers/promises';
import { XmlFormat, xmlFormats } from '../unwrapper/engine';

export interface Component {
  extension?: string;
  folder: string;
  format: XmlFormat;
}
export interface Project {
  version: 1;
  name: string;
  components: Component[];
  git: boolean;
}
export interface Binding {
  id: string;
  label: string;
  role: 'dev' | 'test' | 'production';
  mode: 'read' | 'strict' | 'auto';
  provider: 'auto' | 'native' | 'designer';
  type: 'file' | 'server';
  address: string;
  exe?: string;
  user?: string;
  emptyRevision?: string;
}
export interface Revision {
  name: string;
  hash: string;
  files: Record<string, string>;
}
export type Manifest = Record<string, Revision>;
export type Direction = 'local' | 'incoming' | 'conflict' | 'equal';
export interface Difference {
  id: string;
  name: string;
  direction: Direction;
  paths: string[];
}
export const titleOf = (c: Component) => c.extension || 'Основная конфигурация';
export const digest = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
export const slash = (p: string) => p.replace(/\\/g, '/');
export const planPath = '.kent/project.json';
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function relative(input: string, allowRoot = false): string {
  const rel = slash(input.trim());
  if (rel === '.' && allowRoot) return rel;
  if (
    !rel ||
    /[:\x00-\x1f<>"|*?]/.test(rel) ||
    rel
      .split('/')
      .some(
        (p) =>
          !p ||
          /[. ]$/.test(p) ||
          /^(?:\.kent|\.git|\.vscode|node_modules|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?)$/i.test(p),
      )
  ) {
    throw new Error('Недопустимый путь в проекте');
  }
  return rel;
}

export async function safe(root: string, file: string): Promise<string> {
  let p = root;
  for (const piece of relative(file, true).split('/')) {
    p = path.join(p, piece);
    const stat = await fs.lstat(p).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
      return undefined;
    });
    if (stat?.isSymbolicLink()) throw new Error('Ссылки в исходниках запрещены');
  }
  return p;
}
export function parseProject(data: string): Project {
  const project = JSON.parse(data.replace(/^\uFEFF/, '')) as Project;
  if (
    project.version !== 1 ||
    !project.name?.trim() ||
    typeof project.git !== 'boolean' ||
    !Array.isArray(project.components) ||
    !project.components.length
  ) {
    throw new Error('Некорректное описание проекта Кента');
  }
  const dirs: string[] = [];
  const names = new Set<string>();
  for (const c of project.components) {
    c.folder = relative(c.folder, true);
    const id = (c.extension ?? '').toLowerCase();
    if (
      names.has(id) ||
      (c.extension !== undefined && !/^[\p{L}_][\p{L}\p{N}_]*$/u.test(c.extension)) ||
      !xmlFormats.includes(c.format)
    ) {
      throw new Error('Проверьте имена компонентов и формат XML');
    }
    const dir = c.folder.toLowerCase() + '/';
    if (dirs.some((d) => d === './' || dir === './' || dir.startsWith(d) || d.startsWith(dir)))
      throw new Error('Каталоги компонентов пересекаются');
    names.add(id);
    dirs.push(dir);
  }
  return project;
}
export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw e;
  }
}
export async function persist(file: string, data: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

// Group nested forms, modules, commands and templates with their owning metadata object.
export function owner(file: string): string {
  const parts = file.split('/');
  if (parts.length === 1 || parts[0] === 'Ext') return 'Configuration';
  return parts[0] + '/' + (parts.length === 2 ? parts[1].replace(/\.xml$/i, '') : parts[1]);
}
const skip = /^(?:\.git|\.kent|\.vscode|node_modules|\.DS_Store|ConfigDumpInfo\.xml)$/i;
export function privateFile(file: string) {
  return /(?:^|[\\/])\.kent(?:[\\/]|$)|\.1cd(?:\.kent-journal)?$/i.test(file);
}
const textFormats = /\.(?:xml|bsl|html|txt)$/i;
export function contentHash(file: string, data: Buffer): string {
  if (!textFormats.test(file) || !isUtf8(data)) return digest(data);
  // Git and Designer may rewrite line endings, keep BOM significant for platform modules.
  return digest(data.toString('utf8').replace(/\r\n/g, '\n'));
}
export async function parallel<T>(items: T[], process: (item: T) => Promise<void>) {
  // Do not tear down a staging directory while another worker is still using it.
  let failed = false;
  async function worker() {
    while (!failed && items.length) {
      try {
        await process(items.pop()!);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  }
  const results = await Promise.allSettled(Array.from({ length: Math.min(6, items.length) }, worker));
  const error = results.find((x) => x.status === 'rejected');
  if (error?.status === 'rejected') throw error.reason;
}
// Another editor or Git can briefly lock a module while replacing it. Retry only that read.
async function readSource(file: string, signal?: AbortSignal): Promise<Buffer> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await fs.readFile(file, { signal });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 4 || !code || !['EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE', 'EPERM', 'ENOENT'].includes(code)) {
        throw err;
      }
      await pause(100 * 2 ** attempt, undefined, { signal });
    }
  }
}

export async function inspectTree(
  root: string,
  signal?: AbortSignal,
  touched?: Set<string>,
  prior?: Manifest,
): Promise<Manifest> {
  const buckets = new Map<string, string[]>();
  const partial = touched && prior ? touched : undefined;
  const previous = new Set(Object.values(prior ?? {}).map((o) => o.name.split('/')[0]));
  const kinds = partial && new Set([...partial].map((k) => k.split('/')[0]));
  async function walk(dir: string, rel: string) {
    signal?.throwIfAborted();
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((e) => {
      if (e.code === 'ENOENT' && !rel) return [];
      throw e;
    });
    for (const entry of entries) {
      if (!rel && skip.test(entry.name)) continue;
      const file = rel + entry.name;
      if (privateFile(file)) throw new Error('Храните информационную базу отдельно от исходников');
      if (entry.isSymbolicLink()) throw new Error('Ссылка в дереве исходников');
      if (entry.isDirectory()) {
        if (!rel && entry.name !== 'Ext' && kinds && !kinds.has(file)) continue;
        if (!rel && entry.name !== 'Ext' && !previous.has(file)) {
          // A workspace root can also contain docs, tests and source code unrelated to the dump.
          const entries = await fs.readdir(path.join(dir, entry.name), { withFileTypes: true });
          if (!entries.some((e) => e.isFile() && /\.xml$/i.test(e.name))) continue;
        }
        if (rel && partial && !partial.has(owner(file + '/x'))) continue;
        await walk(path.join(dir, entry.name), file + '/');
      } else if (entry.isFile()) {
        if (!rel && !/^(Configuration\.xml|ParentConfigurations\.bin)$/i.test(file)) continue;
        if (rel && !rel.slice(0, -1).includes('/') && rel !== 'Ext/' && !/\.xml$/i.test(file)) continue;
        const label = owner(relative(file));
        if (partial && !partial.has(label)) continue;
        const list = buckets.get(label) ?? [];
        list.push(file);
        buckets.set(label, list);
      }
    }
  }
  await walk(root, '');
  const objects: Manifest = Object.create(null);
  if (partial && prior) for (const [k, v] of Object.entries(prior)) if (!partial.has(v.name)) objects[k] = v;
  await parallel([...buckets.entries()], async ([name, files]) => {
    const hashes: Record<string, string> = Object.create(null);
    let uuid = '';
    for (const f of files.sort()) {
      signal?.throwIfAborted();
      const b = await readSource(path.join(root, f), signal);
      hashes[f] = contentHash(f, b);
      if (f === name + '.xml')
        uuid = /\buuid="([a-f0-9-]{36})"/i.exec(b.toString('utf8', 0, 16384))?.[1].toLowerCase() ?? '';
    }
    const key = name === 'Configuration' ? 'root' : uuid || 'file:' + name;
    if (objects[key]) throw new Error('Повторяющийся UUID объекта ' + name);
    objects[key] = { name, hash: digest(JSON.stringify(hashes)), files: hashes };
  });
  return objects;
}
export function compare(local: Manifest, remote: Manifest, base: Manifest): Difference[] {
  const keys = new Set([...Object.keys(local), ...Object.keys(remote), ...Object.keys(base)]);
  const rows = [...keys].sort().map((id) => {
    const l = local[id],
      r = remote[id],
      b = base[id];
    const direction: Direction =
      l?.hash === r?.hash
        ? 'equal'
        : l?.hash === b?.hash
          ? 'incoming'
          : r?.hash === b?.hash
            ? 'local'
            : 'conflict';
    const paths = [...new Set([...Object.keys(l?.files ?? {}), ...Object.keys(r?.files ?? {})])].filter(
      (k) => l?.files[k] !== r?.files[k],
    );
    return { id, name: (l || r || b).name, direction, paths };
  });
  const seen = new Map<string, Difference>();
  for (const d of rows)
    for (const file of d.paths) {
      const key = file.toLowerCase(),
        other = seen.get(key);
      if (other && other !== d) d.direction = other.direction = 'conflict';
      seen.set(key, d);
    }
  return rows;
}
export function stamp(m: Manifest): string {
  return digest(
    JSON.stringify(
      Object.keys(m)
        .sort()
        .map((id) => [id, m[id].hash]),
    ),
  );
}
export function confirmed(local: Manifest, remote: Manifest, base: Manifest): Manifest {
  const next = { ...base };
  for (const d of compare(local, remote, base))
    if (d.direction === 'equal') {
      if (local[d.id]) next[d.id] = local[d.id];
      else delete next[d.id];
    }
  return next;
}

export function selectChanges(
  local: Manifest,
  remote: Manifest,
  base: Manifest,
  direction: 'local' | 'incoming',
  ids?: string[],
  resolve = false,
) {
  const diff = compare(local, remote, base).filter((d) => d.direction !== 'equal');
  const requested = ids && new Set(ids);
  const selected = diff.filter((d) => (requested ? requested.has(d.id) : d.direction === direction));
  if (ids && ids.length !== selected.length)
    throw new Error('Повторите сверку и выберите существующие изменения');
  if (!selected.length) throw new Error('Нет выбранных изменений');
  if (selected.some((d) => d.direction !== direction && !(resolve && d.direction === 'conflict')))
    throw new Error('Нужно вручную разрешить конфликт');
  const structure = selected.some(
    (d) => !local[d.id] || !remote[d.id] || local[d.id].name !== remote[d.id].name || d.id === 'root',
  );
  if (structure && diff.length !== selected.length)
    throw new Error(
      'Структура и состав конфигурации связаны. Сначала согласуйте остальные изменения компонента.',
    );
  const selectedIds = new Set(selected.map((d) => d.id));
  const occupied = new Set(
    diff.filter((o) => !selectedIds.has(o.id)).flatMap((o) => o.paths.map((p) => p.toLowerCase())),
  );
  if (selected.some((d) => d.paths.some((p) => occupied.has(p.toLowerCase()))))
    throw new Error('Конфликт имён файлов объектов');
  return { selected, structure };
}
