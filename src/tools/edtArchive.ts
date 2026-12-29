import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import * as paths from 'node:path';
import JSZip from 'jszip';
import type { EditRollbackStack, ReadOnlyPathGuard } from './fileTracker';
import { isContainer } from '../unwrapper/engine';
import type { Readable } from 'node:stream';
import { privateFile, relative } from '../project/model';
import { edtPath, glob } from './edtWorkspace';
import type { ToolExecutionContext } from './registry';

// yauzl 3.4 provides lazy async iteration. Its promise API ships without TS declarations.
interface Entry {
  fileName: string;
  externalFileAttributes: number;
  uncompressedSize: number;
  compressedSize: number;
  getLastModDate(): Date;
}
const zip: { openPromise(path: string, opts: { autoClose: boolean }): Promise<{
  entryCount: number;
  eachEntry(): AsyncIterable<Entry>;
  openReadStreamPromise(entry: Entry): Promise<Readable>;
  close(): void;
}> } = require('yauzl');

async function statIfPresent(file: string) {
  return fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

async function requireArchive(file: string, path: string) {
  const stat = await statIfPresent(file);
  if (!stat?.isFile()) {
    throw new Error(`The file "${path}" does not exist within the IDE project context. The file may exist outside the project directory, but IDE tools can only access files within the current project scope.`);
  }
  if (stat.size > 128 * 1024 * 1024) throw new Error('Ожидается ZIP-файл до 128 МБ.');
}

export async function edtArchive(read: boolean, args: Record<string, unknown>, ctx: ToolExecutionContext) {
  if (typeof args.path !== 'string' || !args.path.trim()) throw new Error('`path` is required.');
  if (read && (typeof args.entry_path !== 'string' || !args.entry_path.trim())) throw new Error('`entry_path` is required.');
  if (!ctx.workspaceRoot) throw new Error('Нет выбранного проекта.');
  const path = args.path;
  const file = await edtPath(ctx.workspaceRoot, path);
  await requireArchive(file, path);
  const wanted = read ? relative(String(args.entry_path ?? '')) : undefined;
  const pattern = typeof args.pattern === 'string' ? args.pattern.replace(/\\/g, '/') : '';
  if (pattern.length > 1024 || (wanted && privateFile(wanted))) throw new Error('Недопустимый путь в архиве.');
  const archive = await zip.openPromise(file, { autoClose: false }).catch(() => {
    const location = read ? `the entry "${wanted}" of the archive` : 'the archive';
    const hint = /\.(?:mxlx|dcs)$/i.test(path)
      ? ' This is not an archive and not damaged: EDT keeps a 1C template body as XML. Read it with 1C_EditMetadata inspectTemplate and change it with the template operations.'
      : '';
    throw new Error(`Cannot read ${location} "${path}".${hint}`);
  });
  const entries: Record<string, unknown>[] = [];
  let chars = 0, total = 0, compressed = 0, truncated = false;
  try {
    if (archive.entryCount > 100000) throw new Error('Слишком много элементов в архиве.');
    for await (const entry of archive.eachEntry()) {
      ctx.signal?.throwIfAborted();
      const name = entry.fileName.replace(/[\\/]+/g, '/');
      const directory = name.endsWith('/');
      const size = entry.uncompressedSize;
      total += size;
      compressed += entry.compressedSize;
      if (privateFile(name)) continue;
      if (read) {
        if (directory && name.slice(0, -1) === wanted) throw new Error(`The entry "${wanted}" is a directory, not a file.`);
        if (directory || name !== wanted) continue;
        if (size > 8 * 1024 * 1024) throw new Error('Слишком большой элемент архива.');
        const stream = await archive.openReadStreamPromise(entry);
        stream.setEncoding('utf8');
        let content = '';
        for await (const chunk of stream) {
          ctx.signal?.throwIfAborted();
          if (chunk.includes('\0')) throw new Error('Двоичный файл в архиве.');
          content += chunk;
          if (content.length > 262144) break;
        }
        return { path, entry_path: name, content: content.slice(0, 262144), size, truncated: content.length > 262144 };
      }
      if (pattern.trim() && !glob(directory ? name.slice(0, -1) : name, pattern, false, true)) continue;
      if (entries.length >= 5000 || chars + name.length >= 131072) {
        truncated = true;
        continue;
      }
      chars += name.length + 80;
      const date = entry.getLastModDate();
      entries.push({ path: name, kind: directory ? 'directory' : 'file', size: directory ? 0 : size,
        compressed_size: directory ? 0 : entry.compressedSize, modified_at: date.getTime() > 0 ? date.toISOString().replace(/\.000Z$/, 'Z') : undefined });
    }
    if (read) throw new Error(`The archive "${path}" has no entry "${wanted}". Use ZipList to see the entry names.`);
    return { path, entries, entry_count: archive.entryCount, total_bytes: total, compressed_bytes: compressed, truncated };
  } finally {
    archive.close();
  }
}

type ArchiveArgs = Record<string, unknown>;
type Member = { path: string; data: Buffer };
const maxBytes = 32 * 1024 * 1024;
const excluded = new Set(['bin', 'obj', 'artifacts', 'node_modules']);

async function pack(root: string, path: string, args: ArchiveArgs, signal?: AbortSignal) {
  if (!Array.isArray(args.paths) || !args.paths.length) {
    throw new Error('`paths` is required and must name at least one file or directory.');
  }
  if (args.paths.length > 1024) throw new Error('`paths` accepts at most 1024 entries.');
  const existing = await statIfPresent(path);
  if (existing?.isDirectory()) throw new Error(`The path "${args.path}" is a directory; \`path\` must name the archive to create.`);
  if (existing) throw new Error(`The file "${args.path}" already exists. Pass "overwrite": true to replace it.`);
  const archive = new JSZip();
  const members = new Set<string>();
  let bytes = 0, visited = 0;
  async function add(file: string, name: string) {
    signal?.throwIfAborted();
    if (++visited > 10000) throw new Error('Слишком много путей для упаковки.');
    if (file === path || privateFile(name) || isContainer(file) || name.split('/').some(n => n.startsWith('.'))) return;
    const safeFile = await edtPath(root, file);
    const stat = await statIfPresent(safeFile);
    if (!stat) throw new Error(`The path "${file}" does not exist within the IDE project context.`);
    if (stat.isDirectory()) {
      for (const item of (await fs.readdir(file)).sort()) {
        if (args.exclude_defaults !== false && excluded.has(item)) continue;
        await add(paths.join(file, item), name + '/' + item);
      }
      return;
    }
    if (!stat.isFile() || stat.nlink > 1 || members.size >= 1024 || bytes + stat.size > maxBytes) {
      throw new Error('Ожидается до 1024 обычных файлов суммарно до 32 МБ.');
    }
    const key = name.toLowerCase();
    if (members.has(key)) throw new Error(`Two selected paths produce the same archive entry "${name}". Pack them separately.`);
    if (Buffer.byteLength(name) > 0xffff || relative(name) !== name) throw new Error('Недопустимый путь в архиве.');
    const data = await fs.readFile(safeFile, { signal });
    if ((bytes += data.length) > maxBytes) throw new Error('Превышен объём данных.');
    members.add(key);
    // JSZip writes UTC components, while ZipEntry.setTime uses local wall time.
    const date = new Date(stat.mtimeMs - stat.mtime.getTimezoneOffset() * 60_000);
    archive.file(name, data, { date, createFolders: false });
  }
  for (const input of args.paths) {
    if (typeof input !== 'string' || !input.trim()) throw new Error('Every entry of `paths` must be a non-empty path.');
    const file = await edtPath(root, input, true);
    await add(file, paths.basename(file));
  }
  if (!members.size) throw new Error('Nothing to pack: every selected path was empty or excluded.');
  signal?.throwIfAborted();
  // ZipOutputStream emits a data descriptor after each deflated file.
  const data = await archive.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', streamFiles: true });
  signal?.throwIfAborted();
  return { members: [{ path, data }], result: { path, entries: members.size, bytes,
    compressed_bytes: data.length, overwritten: false } };
}

async function unpack(root: string, path: string, args: ArchiveArgs, signal?: AbortSignal) {
  if (typeof args.destination !== 'string' || !args.destination.trim()) throw new Error('`destination` is required.');
  await requireArchive(path, String(args.path));
  const destination = await edtPath(root, args.destination, true);
  const pattern = typeof args.pattern === 'string' ? args.pattern.replace(/\\/g, '/') : args.pattern ?? '';
  if (typeof pattern !== 'string' || pattern.length > 1024) throw new Error('Некорректный шаблон.');
  const archive = await zip.openPromise(path, { autoClose: false }).catch(() => {
    throw new Error(`Cannot extract the archive "${path}".`);
  });
  const members: Member[] = [];
  let skipped = 0, bytes = 0;
  try {
    if (archive.entryCount > 100000) throw new Error('Слишком много элементов в архиве.');
    for await (const entry of archive.eachEntry()) {
      signal?.throwIfAborted();
      const name = entry.fileName.replace(/\/$/, '');
      if (pattern.trim() && !glob(name, pattern, false, true)) { skipped++; continue; }
      if (entry.fileName.endsWith('/')) continue;
      if (relative(name) !== name || name.split('/').some(n => n.startsWith('.')) ||
          (entry.externalFileAttributes >>> 28) === 10) throw new Error('Недопустимое имя или ссылка в архиве.');
      if (members.length >= 40 || bytes + entry.uncompressedSize > maxBytes) {
        throw new Error('Уточните pattern. Разрешено до 40 файлов суммарно до 32 МБ.');
      }
      const target = await edtPath(root, paths.join(destination, name));
      const stream = await archive.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        signal?.throwIfAborted();
        if ((bytes += chunk.length) > maxBytes) throw new Error('Превышен объём данных.');
        chunks.push(chunk);
      }
      members.push({ path: target, data: Buffer.concat(chunks) });
    }
  } finally {
    archive.close();
  }
  return { members, result: { path, destination: args.destination,
    files: members.map(item => ({ path: item.path, bytes: item.data.length })), skipped, overwrite: false, truncated: false } };
}

// Resolve and check the complete batch before writing. Only exclusive creation is
// supported: a binary file cannot be restored by the editor's text undo stack.
export async function writeArchive(create: boolean, args: ArchiveArgs, ctx: ToolExecutionContext,
  guard: ReadOnlyPathGuard, rollback: EditRollbackStack) {
  const root = ctx.workspaceRoot;
  if (!root) throw new Error('Нет выбранного проекта.');
  if (typeof args.path !== 'string' || !args.path.trim()) throw new Error('`path` is required.');
  if (args.overwrite) throw new Error('Перезапись при работе с архивами недоступна.');
  const path = await edtPath(root, args.path);
  if (!/\.zip$/i.test(path)) throw new Error('Ожидается файл .zip.');
  const { members, result } = await (create ? pack : unpack)(root, path, args, ctx.signal);
  const targets = new Set<string>();
  for (const item of members) {
    guard.assertWritable(root, item.path);
    const key = item.path.toLowerCase();
    if ([...targets].some(t => t === key || key.startsWith(t + paths.sep) || t.startsWith(key + paths.sep))) {
      throw new Error('Совпадающие пути в архиве.');
    }
    targets.add(key);
    if (await statIfPresent(item.path)) {
      throw new Error(`The file "${item.path}" already exists. Pass "overwrite": true to replace it` +
        (create ? '.' : ', or extract into another destination.'));
    }
  }
  const ids: string[] = [];
  try {
    for (const item of members) {
      const fullPath = item.path;
      const digest = createHash('sha256').update(item.data).digest('hex');
      const length = item.data.length;
      guard.assertWritable(root, fullPath);
      await ctx.validateWrite?.(fullPath);
      ctx.signal?.throwIfAborted();
      // Validation can yield while the destination or the write policy changes.
      await edtPath(root, fullPath);
      await fs.mkdir(paths.dirname(fullPath), { recursive: true });
      await edtPath(root, fullPath);
      guard.assertWritable(root, fullPath);
      ctx.signal?.throwIfAborted();
      await fs.writeFile(fullPath, item.data, { flag: 'wx' });
      ids.push(rollback.push({
        fullPath, relativePath: paths.relative(root, fullPath), operation: 'create', existedBefore: false,
        description: create ? 'Создание архива' : 'Распаковка файла',
        validateRollback: async () => {
          await edtPath(root, fullPath);
          guard.assertWritable(root, fullPath);
          if ((await fs.stat(fullPath)).size !== length ||
              createHash('sha256').update(await fs.readFile(fullPath)).digest('hex') !== digest) {
            throw new Error('Файл изменён после создания.');
          }
        },
      }).id);
    }
  } catch (error) {
    const failures = [];
    for (const id of ids.reverse()) {
      const undone = await rollback.rollbackById(id);
      if (!undone.ok) failures.push(undone.message);
    }
    if (failures.length) throw new Error(String(error) + '\n' + failures.join('\n'));
    throw error;
  }
  return { status: 'ok' as const, content: JSON.stringify(result, null, 2),
    ...(ids.length === 1 && { meta: { filePath: members[0].path, rollbackId: ids[0] } }) };
}
