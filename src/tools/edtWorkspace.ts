import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Script } from 'node:vm';
import * as vscode from 'vscode';
import { privateFile, safe, slash } from '../project/model';
import { isContainer } from '../unwrapper/engine';
import type { TalksIdentity } from '../api/talksSession';
import type { FileModificationTracker } from './fileTracker';
import type { NavigationHistoryTracker } from './ideTools';
import type { ToolExecutionContext } from './registry';

type Args = Record<string, unknown>;
const ignored = /^(?:\.|(?:node_modules|dist|out|bin|build|target|__pycache__)$)/i;
const binary = /\.(?:bin|bmp|class|com|docx?|exe|gif|jar|jpe?g|odp|odt|p12|pdf|png|pptx?|psd|svg|xlsx?|zip|cf|cfe|cfu|dt|epf|erf|mxl|grs|geo|st|1cd)$/i;

function integer(value: unknown, fallback: number, max: number) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? Math.min(max, value) : fallback;
}

export async function edtPath(root: string, value: unknown, allowRoot = false) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Не указан путь.');
  const input = slash(value);
  if (input.split('/').includes('..') || input.startsWith('//') || (!path.isAbsolute(input) && path.win32.isAbsolute(input))) {
    throw new Error('Недопустимый путь проекта.');
  }
  const rel = path.relative(root, path.resolve(root, input));
  if ((!rel && !allowRoot) || privateFile(rel)) throw new Error('Запрещённый путь проекта.');
  // safe checks each component with lstat, including new files under existing junctions.
  return safe(root, rel || '.');
}

function documents() {
  return vscode.workspace.textDocuments ?? [];
}

export function projectInfo(root: string | undefined, identity?: TalksIdentity) {
  if (!root || vscode.workspace.isTrusted === false) return;
  const folder = vscode.workspace.workspaceFolders?.find(f => f.uri.fsPath === root);
  const selected = identity?.root === root ? identity : undefined;
  return {
    name: selected?.name ?? folder?.name ?? path.basename(root), uuid: selected?.uuid, path: root,
    is_open: true, exists: true, is_current: true, session_id: selected?.sessionId,
    build_commands: [], natures: [],
    ...(selected?.configuration && { details: { '1C project details': selected.configuration } }),
  };
}

export async function describeProject(root?: string, identity?: TalksIdentity, readOnly = false) {
  const project = projectInfo(root, identity);
  if (!project) return [];
  let xml = '';
  try {
    const file = await edtPath(project.path, '.project');
    const stat = await fs.stat(file);
    if (stat.isFile() && stat.size < 256 * 1024) xml = await fs.readFile(file, 'utf8');
  } catch { /* a VS Code folder need not have an Eclipse project descriptor */ }
  const values = (pattern: RegExp) => Array.from(xml.matchAll(pattern), m => m[1].trim());
  const details = project.details ?? {};
  return [{
    ...project, read_only: readOnly, details,
    comment: /<comment>([^<]*)<\/comment>/.exec(xml)?.[1],
    natures: values(/<nature>([^<]+)<\/nature>/g),
    build_commands: values(/<buildCommand>\s*<name>([^<]+)<\/name>/g),
  }];
}

export async function source(file: string) {
  if (isContainer(file) || privateFile(file)) throw new Error('Чтение двоичного контейнера запрещено.');
  const doc = documents().find(d => d.uri.scheme === 'file' && !path.relative(d.uri.fsPath, file));
  if (doc?.isDirty) return { text: doc.getText(), unsaved: true };
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('Ожидается текстовый файл до 8 МБ.');
  const text = await fs.readFile(file, 'utf8');
  if (text.includes('\0')) throw new Error('Файл содержит двоичные данные.');
  return { text, unsaved: undefined };
}

export async function readEdtFile(root: string, args: Args, tracker?: FileModificationTracker) {
  const file = await edtPath(root, args.path);
  const { text } = await source(file);
  await tracker?.recordRead(file, text);
  const start = integer(args.first_line, 1, Number.MAX_SAFE_INTEGER);
  const count = integer(args.lines_number, 1000, 2000);
  return numberedContent(file, text, start, count);
}

export function numberedContent(file: string, text: string, start = 1, count = 1000) {
  const content = text.replace(/^\uFEFF/, '');
  const separators = new Set(content.match(/\r\n?|\n/g) ?? []);
  const endings = separators.size > 1 ? 'mixed' : separators.has('\r\n') ? 'CRLF'
    : separators.has('\n') ? 'LF' : separators.has('\r') ? 'CR' : 'none';
  const lines = content.split(/\r\n?|\n/);
  if (lines.at(-1) === '') lines.pop();
  let body = '', n = 0, cut = '';
  for (const line of lines.slice(start - 1, start - 1 + count)) {
    if (n && body.length + line.length > 100000) break;
    const number = start + n++;
    body += String(number).padStart(7) + ':' + line.slice(0, 100000) + '\n';
    if (line.length > 100000) {
      cut = 'note: line ' + number + ' has ' + line.length + ' characters; only the first 100000 are shown. To edit it, use a unique fragment from the shown part.\n';
      break;
    }
  }
  return 'path: ' + file + '\ncharset: UTF-8\nline_endings: ' + endings + '\nlines: ' +
    (n ? start + '-' + (start + n - 1) : 'none') + ' of ' + lines.length + '\n' +
    (lines.length && !/[\r\n]$/.test(content) ? 'note: no line break at the end of the file\n' : '') + cut +
    (start + n <= lines.length ? 'truncate_desc: Result TRUNCATED: use first_line and lines_number to retrieve more content. Next unread line: ' + (start + n) + '.\n' : '') +
    '---\n' + body;
}

function patterns(value: unknown) {
  if (value === undefined) return [];
  const items = Array.isArray(value) ? value : [value];
  if (!items.every(x => typeof x === 'string' && x.length <= 1024)) throw new Error('Неверный шаблон пути.');
  return items.map(x => slash(x));
}

// Dynamic programming keeps glob matching bounded for repeated ** and *.
export function glob(file: string, pattern: string, fold: boolean): boolean {
  if (fold) { file = file.toLowerCase(); pattern = pattern.toLowerCase(); }
  const names = pattern.includes('/') ? file.split('/') : [path.basename(file)];
  const parts = pattern.split('/');
  const seen = new Set<string>();
  function match(i: number, j: number): boolean {
    if (i === parts.length) return j === names.length;
    const key = i + ':' + j;
    if (seen.has(key)) return false;
    seen.add(key);
    const part = parts[i];
    if (part === '**') return match(i + 1, j) || (j < names.length && match(i, j + 1));
    if (j >= names.length) return false;
    const word = names[j];
    let x = 0, y = 0, star = -1, back = 0;
    while (y < word.length) {
      if (part[x] === '*') { star = x++; back = y; }
      else if (part[x] === '?' || part[x] === word[y]) { x++; y++; }
      else if (star >= 0) { x = star + 1; y = ++back; }
      else return false;
    }
    return /^\**$/.test(part.slice(x)) && match(i + 1, j + 1);
  }
  return match(0, 0);
}

export async function* walk(dir: string, signal?: AbortSignal, depth = 0, limit = 64): AsyncGenerator<{ file: string; depth: number; directory: boolean }> {
  const items = await fs.readdir(dir, { withFileTypes: true });
  items.sort((a, b) => a.name.localeCompare(b.name));
  for (const item of items) {
    signal?.throwIfAborted();
    if (item.isSymbolicLink() || (ignored.test(item.name) && !(item.isFile() && item.name === '.project')) || privateFile(item.name)) continue;
    const file = path.join(dir, item.name);
    if (item.isFile() || item.isDirectory()) yield { file, depth, directory: item.isDirectory() };
    if (item.isDirectory() && depth < limit) yield* walk(file, signal, depth + 1, limit);
  }
}

export async function edtGlob(args: Args, ctx: ToolExecutionContext) {
  const root = ctx.workspaceRoot;
  if (!root) throw new Error('Нет выбранного проекта.');
  const base = await edtPath(root, args.path ?? root, true);
  const include = patterns(args.pattern ?? '*');
  const exclude = patterns(args.ignore);
  const max = integer(args.max_count, 100, 3000);
  const depth = args.depth === 0 ? 0 : integer(args.depth, include.includes('*') ? 3 : 64, 64);
  const items: { path: string; type: string; modified: number }[] = [];
  let reached = 0;
  for await (const item of walk(base, ctx.signal, 0, depth)) {
    const rel = slash(path.relative(base, item.file));
    if (!include.some(p => glob(rel, p, !!args.ignore_case)) || exclude.some(p => glob(rel, p, !!args.ignore_case))) continue;
    items.push({ path: item.file, type: item.directory ? 'directory' : 'file', modified: Math.floor((await fs.stat(item.file)).mtimeMs) });
    reached = Math.max(reached, item.depth);
    if (items.length > max && args.sort !== 'modified') break;
  }
  if (args.sort === 'modified') items.sort((a, b) => b.modified - a.modified);
  return { stats: { total_items: Math.min(items.length, max), max_depth_reached: reached, truncated: items.length > max,
    ...(items.length <= max || args.sort === 'modified' ? { total_matches: items.length } : {}) },
    items: items.slice(0, max), ...(items.length > max && { truncate_desc: 'Result TRUNCATED' }),
    ...(!args.path && { path_inferred: '\x60path\x60 was not given; listed the root of the only open project: ' + root }) };
}

// Only this fixed program is executed. Model arguments enter as RegExp data. A timeout
// bounds pathological expressions even when a single exec() would block the extension host.
const matchLines = new Script(`{
  const expression = new RegExp(pattern, flags);
  const lines = text.split(/\\r\\n?|\\n/);
  if (lines.at(-1) === '') lines.pop();
  let n = 0;
  for (let i = 0; i < lines.length && n < remaining; i++) {
    const m = expression.exec(lines[i]);
    if (!m) continue;
    n++;
    if (!count) hits.push({ line: i+1, offset: m.index, length: m[0].length, text: lines[i] });
  }
  n;
}`);

export async function edtSearch(args: Args, ctx: ToolExecutionContext, identity?: TalksIdentity) {
  const project = projectInfo(ctx.workspaceRoot, identity);
  const query = args.search_query;
  if (typeof query !== 'string' || !query.trim()) throw new Error("Field 'search_query' is required and cannot be empty.");
  let pattern = args.regex !== false ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*').replace(/\\\?/g, '.');
  if (args.regex === false && pattern.startsWith('.*')) pattern = '^' + pattern;
  const flags = args.case_sensitive === false ? 'iu' : 'u';
  new RegExp(pattern, flags);
  const filters = patterns(args.file_path_patterns);
  const first = integer(args.first_index, 0, 3000);
  const max = integer(args.max_count, 100, 3000);
  if (first >= 3000) throw new Error("Parameter 'first_index' cannot be greater than or equal to 3000. Maximum pagination depth is 3000 results.");
  const budget = Math.min(first + max + 1, 3000);
  const mode = String(args.output_mode ?? '').trim().toLowerCase() || 'content';
  if (!['count', 'content', 'files_with_matches'].includes(mode)) throw new Error('Неизвестный output_mode.');
  const count = mode === 'count';
  const files = count || mode === 'files_with_matches';
  const matches: Args[] = [];
  let total = 0;
  if (project) {
    const base = await edtPath(project.path, args.path || project.path, true);
    const single = (await fs.stat(base)).isFile();
    const entries = single ? [{ file: base, directory: false }] : walk(base, ctx.signal);
    for await (const { file, directory } of entries) {
      ctx.signal?.throwIfAborted();
      if (directory || binary.test(file) || ignored.test(path.basename(file))) continue;
      const rel = single ? path.basename(base) : slash(path.relative(base, file));
      if (filters.length && !filters.some(p => glob(rel, p, false))) continue;
      const data = await source(file).catch(() => undefined);
      if (!data) continue;
      const hits: { line: number; offset: number; length: number; text: string }[] = [];
      const matched: number = matchLines.runInNewContext({ pattern, flags, count, text: data.text.replace(/^\uFEFF/, ''), hits,
        remaining: count ? Infinity : files ? 1 : budget - matches.length }, { timeout: 500 });
      if (!matched) continue;
      const common = { project_name: project.name, path: file, unsaved: data.unsaved };
      total += matched;
      if (files) matches.push({ ...common, ...(count && { count: matched }) });
      else for (const hit of hits) {
        const start = Math.min(Math.max(0, hit.offset - 166), Math.max(0, hit.text.length - 500));
        const excerpt = (start ? '…' : '') + hit.text.slice(start, start + 500) + (hit.text.length > start + 500 ? '…' : '');
        matches.push({ ...common, offset: hit.offset, length: hit.length, line_offset: hit.offset, line_length: hit.length,
          line_number: hit.line, line_content: excerpt });
      }
      if (matches.length >= budget) break;
    }
  }
  return { total_results: matches.length,
    ...(matches.length >= budget ? {
      truncate_desc: 'Result TRUNCATED: use first_index and max_count to retrieve more results.',
    } : {}), ...(count && { total_matches: total }),
    ...(args.regex === false && !matches.length && query.includes('|') && {
      hint: 'No line contains the literal text, `|` included. To find any of the alternatives, call again with "regex": true and the same search_query.',
    }), results: matches.slice(first, Math.min(first + max, 3000)) };
}

export async function visualContext(root: string | undefined, args: Args) {
  const editor = vscode.window?.activeTextEditor;
  const limit = integer(args.max_field_length, 2000, 10000);
  const snapshot: Args = { windows: [{ title: 'Visual Studio Code', is_active: true, fields: [] }] };
  if (root && editor?.document.uri.scheme === 'file') {
    const file = await edtPath(root, editor.document.uri.fsPath).catch(() => undefined);
    if (file) snapshot.active_editor = {
      title: path.basename(file), path: slash(path.relative(path.dirname(root), file)), is_dirty: editor.document.isDirty,
      visible_text: editor.visibleRanges.map(range => editor.document.getText(range)).join('\n').slice(0, limit),
      selected_text: editor.selection.isEmpty ? '' : editor.document.getText(editor.selection).slice(0, limit),
      cursor_line: editor.selection.active.line + 1, cursor_column: editor.selection.active.character + 1,
    };
  }
  return snapshot;
}

export async function navigationHistory(root: string | undefined, args: Args, tracker?: NavigationHistoryTracker) {
  const max = integer(args.max_entries, 20, 1000);
  const entries: Args[] = [];
  for (const entry of tracker?.getEntries() ?? []) {
    if (!entry.absolutePath || !root) continue;
    const file = await edtPath(root, entry.absolutePath).catch(() => undefined);
    if (file) entries.push({ index: entries.length, text: path.basename(file) + ':' + entry.line,
      project_name: path.basename(root), path: file, is_current: !entries.length });
  }
  entries.reverse().forEach((item, index) => { item.index = index; });
  return { has_more: entries.length >= max, entries: entries.slice(-max) };
}
