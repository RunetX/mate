import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Script } from 'node:vm';
import * as vscode from 'vscode';
import { privateFile, safe, slash } from '../project/model';
import { xmlFields } from '../project/xmlText';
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

// Gson accepts integral decimal strings for Integer fields. Report invalid
// input before running the tool, instead of silently widening a read/search.
function javaInteger(value: unknown, fallback = 0) {
  if (value == null) return fallback;
  if (typeof value === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) value = Number(value);
  return typeof value === 'number' && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647 ? value : NaN;
}

function javaBoolean(value: unknown, fallback: boolean) {
  if (value == null) return fallback;
  if (typeof value === 'string') return value.toLowerCase() === 'true';
  return typeof value === 'boolean' ? value : undefined;
}

// ProjectDescriptionReader resolves XML entities and ignores comments. Read
// only the same description fields and never follow linked resources or DTDs.
function projectDescription(text: string) {
  const build_commands: string[] = [], natures: string[] = [];
  let comment = '';
  const valid = xmlFields(text, (key, value) => {
    switch (key) {
      case 'projectDescription/comment': comment = value; break;
      case 'projectDescription/buildSpec/buildCommand/name': build_commands.push(value.trim()); break;
      case 'projectDescription/natures/nature': natures.push(value.trim()); break;
    }
  });
  if (valid) return { build_commands, natures, comment };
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

export async function describeProject(root?: string, identity?: TalksIdentity) {
  const project = projectInfo(root, identity);
  if (!project) return [];
  let description;
  try {
    const file = await edtPath(project.path, '.project');
    const stat = await fs.lstat(file);
    if (stat.isFile() && stat.nlink === 1 && stat.size < 256 * 1024) description = projectDescription(await fs.readFile(file, 'utf8'));
  } catch { /* a VS Code folder need not have an Eclipse project descriptor */ }
  // The original tool serializes its Project fields in declaration order.
  // Eclipse's ProjectDescriptionReader defaults a missing comment to "".
  return [{
    name: project.name, uuid: project.uuid, path: project.path,
    is_open: project.is_open, exists: project.exists, is_current: project.is_current,
    // EDT reports configuration protection (EditingSupport), independent of
    // chat permissions. A VS Code folder has no EDT configuration model.
    read_only: false, session_id: project.session_id,
    ...(description ?? { build_commands: [], natures: [], comment: '' }),
    details: project.details ?? {},
  }];
}

export async function source(file: string) {
  if (isContainer(file) || privateFile(file)) throw new Error('Чтение двоичного контейнера запрещено.');
  const doc = documents().find(d => d.uri.scheme === 'file' && !path.relative(d.uri.fsPath, file));
  const stat = await fs.lstat(file).catch(error => {
    if (!doc?.isDirty || error.code !== 'ENOENT') throw error;
  });
  if (stat && (!stat.isFile() || stat.nlink > 1)) throw Error('Ожидается обычный файл без ссылок.');
  if (doc?.isDirty) return { text: doc.getText(), unsaved: true };
  if (!stat || stat.size > 8 * 1024 * 1024) throw new Error('Ожидается текстовый файл до 8 МБ.');
  const text = await fs.readFile(file, 'utf8');
  if (text.includes('\0')) throw new Error('Файл содержит двоичные данные.');
  return { text, unsaved: undefined };
}

export async function readEdtFile(root: string, args: Args, tracker?: FileModificationTracker) {
  const first = javaInteger(args.first_line), lines = javaInteger(args.lines_number);
  if (Number.isNaN(first) || Number.isNaN(lines) || (args.path != null && typeof args.path === 'object')) {
    throw Error('Cannot deserialize arguments. JSON must be a single object with double-quoted keys and strings. Use this example: {\n' +
      '  "path": "C:/Projects/MyProject/src/Catalogs/Nomencaltura/Module.bsl",\n  "first_line": 1,\n  "lines_number": 10\n}');
  }
  if (typeof args.path !== 'string' || !args.path.trim()) throw Error('`path` is required.');
  const file = await edtPath(root, args.path);
  const { text } = await source(file).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      throw Error('The file "' + args.path + '" does not exist within the IDE project context.');
    }
    throw error;
  });
  await tracker?.recordRead(file, text);
  const start = integer(first, 1, Number.MAX_SAFE_INTEGER);
  const count = integer(lines, 1000, 2000);
  return readView(file, text, start, count);
}

export function numberedContent(file: string, text: string, start = 1, count = 1000) {
  return readView(file, text, start, count).text;
}

// EDT exposes two representations. The structured one preserves the original
// delimiters. The human-readable one always uses LF and describes the whole file.
function readView(file: string, source: string, start: number, count: number) {
  const delimiters = ['\n', '\r\n', '\r'].map((value, i) => ({
    value, name: ['LF', 'CRLF', 'CR'][i], count: 0, lines: [] as number[],
  }));
  const separators = /\r\n?|\n/g;
  const limit = 100000;
  let body = '', structured = '', total = 0, n = 0, cut = '', exhausted = false;
  for (let pos = 0; pos < source.length;) {
    const separator = separators.exec(source);
    const end = separator?.index ?? source.length;
    const delimiter = separator?.[0] ?? '';
    ++total;
    if (delimiter) {
      const entry = delimiters.find(d => d.value === delimiter)!;
      if (++entry.count <= 20) entry.lines.push(total);
    }
    if (total >= start && n < count && !exhausted) {
      const line = source.slice(pos === 0 && source.startsWith('\uFEFF') ? 1 : pos, end);
      if (n && body.length + line.length > limit) exhausted = true;
      else {
        const numbered = String(total).padStart(7) + ':' + line.slice(0, limit);
        ++n;
        body += numbered + '\n';
        structured += numbered + (line.length <= limit ? delimiter : '');
        if (line.length > limit) {
          exhausted = true;
          cut = 'line ' + total + ' has ' + line.length + ' characters; only the first ' + limit + ' are shown.';
        }
      }
    }
    pos = end + delimiter.length;
  }
  const used = delimiters.filter(d => d.count);
  const dominant = used.reduce((max, d) => d.count > max.count ? d : max, delimiters[0]);
  const endings = used.length < 2 ? used[0]?.name ?? 'none' : 'mixed (' +
    used.map(d => d.name + ': ' + d.count + (d === dominant ? '' : ' - lines ' + d.lines.join(', ') +
      (d.count > 20 ? ', ...' : ''))).join('; ') + "). Edit keeps each line's own ending.";
  const more = start + n <= total;
  const truncate = 'Result TRUNCATED: use first_line and lines_number to retrieve more content.' +
    (more ? ' Next unread line: ' + (start + n) + '.' : '');
  const note = [more && 'There are more lines in the file that were not read. Increase lines_number parameter to read more content.',
    cut && 'L' + cut.slice(1)].filter(Boolean).join(' ');
  const json = { charset_name: 'UTF-8', total_lines: total, ...(note && { note, truncate_desc: truncate }), content: structured };
  const text = 'path: ' + file + '\ncharset: UTF-8\nline_endings: ' + endings + '\nlines: ' +
    (n ? start + '-' + (start + n - 1) : 'none') + ' of ' + total + '\n' +
    (total && !/[\r\n]$/.test(source) ? 'note: no line break at the end of the file\n' : '') +
    (cut && 'note: ' + cut + ' To edit it, use a unique fragment from the shown part.\n') +
    (more ? 'truncate_desc: ' + truncate + '\n' : '') + '---\n' + body;
  return { json, text };
}

// Split top-level alternatives only. Keep glob syntax out of user-supplied
// regular expressions and bound the expansion of nested brace lists.
function alternatives(pattern: string, delimiter: string) {
  const result: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < pattern.length; i++) {
    if ('[{'.includes(pattern[i])) depth++;
    if (depth && ']}'.includes(pattern[i])) depth--;
    if (!depth && pattern[i] === delimiter) {
      result.push(pattern.slice(start, i));
      start = i + 1;
    }
  }
  return [...result, pattern.slice(start)];
}

function patterns(value: unknown, multiple = false) {
  if (value == null) return [];
  const items = Array.isArray(value) ? value : [value];
  if (!items.every(x => typeof x === 'string' && x.length <= 1024)) throw new Error('Неверный шаблон пути.');
  const result: string[] = [];
  function expand(pattern: string, depth = 0) {
    if (result.length >= 128 || depth > 16) throw Error('Слишком много вариантов шаблона.');
    const group = /\{([^{}\/]*)\}/.exec(pattern);
    if (group) {
      const options = alternatives(group[1], ',');
      if (options.length > 1) {
        for (const option of options) expand(pattern.slice(0, group.index) + option +
          pattern.slice(group.index + group[0].length), depth + 1);
        return;
      }
    }
    result.push(pattern);
  }
  for (const item of items) {
    if (!multiple) expand(slash(item));
    else for (const part of alternatives(slash(item), '|')) if (part.trim()) expand(part.trim());
  }
  return multiple && !result.length ? ['*'] : result;
}

function inClass(value: string, group: string) {
  const negative = group[0] === '!' || group[0] === '^';
  for (let i = negative ? 1 : 0; i < group.length; i++) {
    if (group[i + 1] === '-' && group[i] < group[i + 2]) {
      if (value >= group[i] && value <= group[i + 2]) return !negative;
      i += 2;
    } else if (value === group[i]) return !negative;
  }
  return negative;
}

// Dynamic programming keeps glob matching bounded for repeated ** and *.
export function glob(file: string, pattern: string, fold: boolean, classes = false): boolean {
  if (fold) { file = file.toLowerCase(); pattern = pattern.toLowerCase(); }
  const names = pattern.includes('/') ? file.split('/') : [path.basename(file)];
  // Java String.split("/") drops trailing empty elements. The slash
  // still anchors the pattern to the search root in PatternMatcher.
  const parts = pattern.replace(/\/+$/, '').split('/');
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
      const end = classes && part[x] === '[' ? part.indexOf(']', x + 1) : -1;
      if (part[x] === '*') { star = x++; back = y; }
      else if (end > x + 1 && inClass(word[y], part.slice(x + 1, end))) { x = end + 1; y++; }
      else if (end <= x + 1 && (part[x] === '?' || part[x] === word[y])) { x++; y++; }
      else if (star >= 0) { x = star + 1; y = ++back; }
      else return false;
    }
    return /^\**$/.test(part.slice(x)) && match(i + 1, j + 1);
  }
  return match(0, 0);
}

export async function* walk(dir: string, signal?: AbortSignal, depth = 0, limit = 64,
  exclude?: (file: string) => boolean, mode?: 'glob' | 'search',
  expired?: () => boolean): AsyncGenerator<{ file: string; depth: number; directory: boolean }> {
  const items = await fs.readdir(dir, { withFileTypes: true });
  // SearchText excludes build and target in addition to the Glob defaults.
  // Private paths, dotfiles and links stay off limits in both modes.
  const skip = mode === 'glob' ? /^(?:\.|(?:node_modules|bin|__pycache__)$)/i
    : mode === 'search' ? /^(?:\.|(?:node_modules|bin|__pycache__|build|target)$)/i : ignored;
  items.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (const item of items) {
    signal?.throwIfAborted();
    if (expired?.()) return;
    if (item.isSymbolicLink() || (skip.test(item.name) && !(item.isFile() && item.name === '.project')) || privateFile(item.name)) continue;
    const file = path.join(dir, item.name);
    if (exclude?.(file)) continue;
    if (item.isFile() || item.isDirectory()) yield { file, depth, directory: item.isDirectory() };
    if (item.isDirectory() && depth < limit) yield* walk(file, signal, depth + 1, limit, exclude, mode, expired);
  }
}

const ignoredCache = (file: string) => /^(?:obj|tmp|temp|cache)$/.test(path.basename(file));

export async function edtGlob(args: Args, ctx: ToolExecutionContext) {
  const requestedDepth = javaInteger(args.depth, -1), requestedCount = javaInteger(args.max_count);
  const fold = javaBoolean(args.ignore_case, false);
  if (Number.isNaN(requestedDepth) || Number.isNaN(requestedCount) || fold === undefined ||
      [args.path, args.pattern, args.sort].some(value => value != null && typeof value === 'object') ||
      (args.ignore != null && !Array.isArray(args.ignore))) {
    throw Error('Cannot deserialize arguments. Use this example: {\n  "path": "C:\\\\workspace\\\\project",\n' +
      '  "pattern": "src/**/*.bsl",\n  "depth": 3,\n  "max_count": 100\n}');
  }
  const root = ctx.workspaceRoot;
  const inferred = args.path == null || (typeof args.path === 'string' && !args.path.trim());
  if (!root && inferred) throw Error('The "path" parameter is required and must be a valid directory path.');
  if (!root) throw new Error('Нет выбранного проекта.');
  const sort = String(args.sort ?? '').trim().toLowerCase() || 'none';
  if (sort !== 'none' && sort !== 'modified') {
    throw Error('Unknown sort "' + args.sort + '": use "none" (the first matches found, the default) or "modified" (the newest of the whole tree).');
  }
  const base = await edtPath(root, inferred ? root : args.path, true);
  if (!await fs.stat(base).then(entry => entry.isDirectory(), () => false)) {
    throw Error('The directory "' + args.path + '" does not exist or is not a directory.');
  }
  const include = patterns(String(args.pattern ?? '*'), true);
  const exclude = patterns(args.ignore).map(p => p.replace(/\/+$/, '')).filter(Boolean);
  // GlobListing.Visitor.isIgnored calls matches(relative, pattern) without
  // the case folding used for the inclusion pattern.
  const skip = (file: string) => ignoredCache(file) || exclude.some(p => glob(slash(path.relative(base, file)), p, false, true));
  const max = integer(requestedCount, 100, 3000);
  const implicit = Math.max(...include.map(p => p === '*' ? 3 : p.includes('**') || !p.includes('/') ? 64 : p.split('/').length - 1));
  const depth = requestedDepth === 0 ? 0 : integer(requestedDepth, Math.min(implicit, 64), 64);
  type Match = { path: string; type: string; modified: number; depth: number };
  const found: Match[] = [];
  const newest = (a: Match, b: Match) => b.modified - a.modified || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  let total = 0;
  let incomplete = false;
  const deadline = Date.now() + 30_000;
  const expired = () => incomplete ||= Date.now() >= deadline;
  for await (const item of walk(base, ctx.signal, 0, depth, skip, 'glob', expired)) {
    const rel = slash(path.relative(base, item.file));
    if (!include.some(p => glob(rel, p, fold, true))) continue;
    if (++total > max && sort === 'none') break;
    found.push({ path: item.file, type: item.directory ? 'directory' : 'file',
      modified: Math.floor((await fs.stat(item.file)).mtimeMs), depth: item.depth });
    if (found.length >= max * 2) found.sort(newest).length = max;
  }
  // Even the default first-found subset is returned sorted, with ties by path.
  const selected = found.sort(newest).slice(0, max);
  const truncated = total > max || incomplete;
  const stopped = total > max && sort === 'none';
  const truncate = incomplete
    ? 'Result INCOMPLETE: the listing stopped after 30 s, so matches in the part not walked are missing. Narrow path, pattern or depth.'
    : stopped
      ? 'Result TRUNCATED: these are the first ' + max + ' matches found - not all of them and not the newest; another call may return others. Narrow path or pattern, or pass "sort": "modified" for the newest matches of the whole tree and their total count.'
      : 'Result TRUNCATED: these are the newest of ' + total + ' matches. Narrow path or pattern, or raise max_count, to see others.';
  return { stats: { total_items: selected.length, max_depth_reached: Math.max(0, ...selected.map(item => item.depth)), truncated,
    ...(!stopped && { total_matches: total }) },
    items: selected.map(({ path, type, modified }) => ({ path, type, modified })), ...(truncated && { truncate_desc: truncate }),
    ...(inferred && { path_inferred: '\x60path\x60 was not given; listed the root of the only open project: ' + root }) };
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
    if (!count || n === 1) hits.push({ line: i+1, offset: m.index, length: m[0].length, text: lines[i] });
  }
  n;
}`);

function wildcard(query: string) {
  let pattern = '';
  for (let i = 0; i < query.length; i++) {
    const c = query[i];
    if (c === '*' || c === '?') pattern += c === '*' ? '.*' : '.';
    else if (c === '\\' && '*?\\'.includes(query[i + 1])) pattern += '\\' + query[++i];
    else pattern += /[.+^$()|[\]{}\\]/.test(c) ? '\\' + c : c;
  }
  return pattern.startsWith('.*') ? '^' + pattern : pattern;
}

// SearchText uses Pattern.UNICODE_CHARACTER_CLASS. In JS even the u flag
// leaves \w and \d ASCII-only, which misses Cyrillic BSL identifiers.
function searchPattern(query: string) {
  const word = '\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\p{Join_Control}';
  let inGroup = false;
  return query.replace(/\\.|[[\]]/gu, token => {
    switch (token) {
      case '[': inGroup = true; break;
      case ']': inGroup = false; break;
      case '\\d': return '\\p{Nd}';
      case '\\D': return '\\P{Nd}';
      case '\\s': return '\\p{White_Space}';
      case '\\S': return '\\P{White_Space}';
      case '\\w': return inGroup ? word : '[' + word + ']';
      case '\\W': if (!inGroup) return '[^' + word + ']'; break;
      case '\\b':
      case '\\B': {
        if (inGroup) break;
        const before = '(?<=[' + word + '])', after = '(?=[' + word + '])';
        const noBefore = '(?<![' + word + '])', noAfter = '(?![' + word + '])';
        return '(?:' + (token === '\\b' ? before + noAfter + '|' + noBefore + after
          : before + after + '|' + noBefore + noAfter) + ')';
      }
    }
    return token;
  });
}

export async function edtSearch(args: Args, ctx: ToolExecutionContext, identity?: TalksIdentity) {
  const project = projectInfo(ctx.workspaceRoot, identity);
  const offset = javaInteger(args.first_index), requestedCount = javaInteger(args.max_count);
  const regex = javaBoolean(args.regex, true), sensitive = javaBoolean(args.case_sensitive, true);
  if (Number.isNaN(offset) || Number.isNaN(requestedCount) || regex === undefined || sensitive === undefined ||
      [args.path, args.search_query, args.output_mode].some(value => value != null && typeof value === 'object') ||
      (args.file_path_patterns != null && !Array.isArray(args.file_path_patterns))) {
    throw Error('Cannot deserialize arguments. JSON format is invalid or missing required fields. Use this example: {\n' +
      '  "search_query": "Test.*Service",\n  "path": "C:\\\\workspace\\\\projects\\\\core-api",\n' +
      '  "file_path_patterns": ["src/**/*.bsl", "*.mdo", "**/config/Configuration.xml"],\n' +
      '  "case_sensitive": true,\n  "regex": true,\n  "first_index": 0,\n  "max_count": 100\n}\n\n' +
      "Required field: 'search_query' (string)\nOptional fields: 'path' (string), 'file_path_patterns' (array), " +
      "'case_sensitive' (boolean), 'regex' (boolean), 'first_index' (integer), 'max_count' (integer), 'output_mode' (string)");
  }
  const query = String(args.search_query ?? '');
  if (!query.trim()) throw new Error("Field 'search_query' is required and cannot be empty.");
  const pattern = regex ? searchPattern(query) : wildcard(query);
  const flags = sensitive ? 'u' : 'iu';
  new RegExp(pattern, flags);
  const filters = patterns(args.file_path_patterns);
  const first = integer(offset, 0, 3000);
  const max = integer(requestedCount, 100, 3000);
  if (first >= 3000) throw new Error("Parameter 'first_index' cannot be greater than or equal to 3000. Maximum pagination depth is 3000 results.");
  const budget = Math.min(first + max + 1, 3000);
  const mode = String(args.output_mode ?? '').trim().toLowerCase() || 'content';
  if (!['count', 'content', 'files_with_matches'].includes(mode)) {
    throw Error("Field 'output_mode' must be one of: content, files_with_matches, count.");
  }
  const count = mode === 'count';
  const files = count || mode === 'files_with_matches';
  const matches: Args[] = [];
  const lines: number[] = [];
  let total = 0;
  if (project) {
    const fromWorkspace = args.path == null || (typeof args.path === 'string' && !args.path.trim());
    const base = await edtPath(project.path, fromWorkspace ? project.path : args.path, true);
    const single = (await fs.stat(base).catch(error => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw Error('The path "' + args.path + '" does not exist.');
      throw error;
    })).isFile();
    const entries = single ? [{ file: base, directory: false }] : walk(base, ctx.signal, 0, 64, ignoredCache, 'search');
    for await (const { file, directory } of entries) {
      ctx.signal?.throwIfAborted();
      if (directory || binary.test(file) || file.endsWith('~') ||
          (ignored.test(path.basename(file)) && !(single && path.basename(file) === '.project'))) continue;
      const relative = single ? path.basename(base) : slash(path.relative(base, file));
      const rel = fromWorkspace ? '/' + project.name + '/' + relative : relative;
      if (filters.length && !filters.some(p => glob(rel, p, false, true))) continue;
      const data = await source(file).catch(() => undefined);
      if (!data) continue;
      const hits: { line: number; offset: number; length: number; text: string }[] = [];
      const matched: number = matchLines.runInNewContext({ pattern, flags, count, text: data.text.replace(/^\uFEFF/, ''), hits,
        remaining: count ? Infinity : files ? 1 : budget - matches.length }, { timeout: 500 });
      if (!matched) continue;
      const common = { project_name: project.name, path: file };
      total += matched;
      if (files) {
        matches.push({ ...common, ...(count && { count: matched }), unsaved: data.unsaved });
        lines.push(hits[0].line);
      } else for (const hit of hits) {
        const start = Math.min(Math.max(0, hit.offset - 166), Math.max(0, hit.text.length - 500));
        const excerpt = (start ? '…' : '') + hit.text.slice(start, start + 500) + (hit.text.length > start + 500 ? '…' : '');
        matches.push({ ...common, offset: hit.offset, length: hit.length, line_offset: hit.offset, line_length: hit.length,
          line_number: hit.line, line_content: excerpt, unsaved: data.unsaved });
      }
      if (matches.length >= budget) break;
    }
  }
  const json = { total_results: matches.length,
    ...(matches.length >= budget ? {
      truncate_desc: 'Result TRUNCATED: use first_index and max_count to retrieve more results.',
    } : {}), ...(count && { total_matches: total }),
    ...(!regex && !matches.length && query.includes('|') && {
      hint: 'No line contains the literal text, `|` included. To find any of the alternatives, call again with "regex": true and the same search_query.',
    }), results: matches.slice(first, Math.min(first + max, 3000)) };
  return { json, lines: lines.slice(first, first + max) };
}

async function visualWindow(root: string | undefined, args: Args, chatVisible: boolean, signal?: AbortSignal) {
  // The extension host can see its own window only. Like VisualWindow,
  // omit is_active for an unfocused window and filter windows, not the editor.
  const active = vscode.window.state.focused;
  // The original handler falls back to a fresh Arguments object on any
  // deserialization error, dropping even the other valid argument.
  const max = javaInteger(args.max_field_length);
  const valid = !Number.isNaN(max) && (args.scope == null || typeof args.scope !== 'object');
  if (valid && !active && args.scope === 'focused_window') return [];
  const groups: { title: string }[] = [];
  const fields: Args[] = [];
  const limit = valid ? integer(max, 2000, 2000) : 2000;
  const tabs = (selected: string | undefined, options: string[]) => {
    // GetVisualContextMcpTool limits field values, not group titles or options.
    if (selected) groups.push({ title: selected });
    fields.push({
      value: selected?.slice(0, limit), kind: 'tabs',
      options: options.length ? options.slice(0, 100) : undefined,
      is_truncated: options.length > 100 || (selected?.length ?? 0) > limit || undefined,
    });
  };
  for (const group of vscode.window?.tabGroups?.all ?? []) {
    const options: string[] = [];
    let selected: string | undefined;
    for (const tab of group.tabs) {
      signal?.throwIfAborted();
      if (!root || (options.length > 100 && !tab.isActive)) continue;
      // Don't transmit arbitrary tab labels, external documents, private
      // paths or titles from a different folder in a multi-root workspace.
      const input = tab.input as { uri?: vscode.Uri } | undefined;
      if (input?.uri?.scheme !== 'file') continue;
      const file = await edtPath(root, input.uri.fsPath).catch(() => undefined);
      if (!file) continue;
      const label = path.basename(file);
      if (tab.isActive) selected = label;
      options.push(label);
    }
    if (!group.tabs.length || options.length) tabs(selected, options);
  }
  if (chatVisible) tabs('Кент', ['Кент']);
  return [{
    is_active: active || undefined, groups: groups.length ? groups : undefined,
    title: vscode.env.appName, fields: fields.length ? fields : undefined,
  }];
}

export async function visualContext(root: string | undefined, args: Args, chatVisible = false, signal?: AbortSignal) {
  const editor = vscode.window?.activeTextEditor;
  const limit = 8192;
  const project = projectInfo(root);
  const snapshot: Args = { windows: await visualWindow(project?.path, args, chatVisible, signal) };
  signal?.throwIfAborted();
  if (project && editor?.document.uri.scheme === 'file') {
    const file = await edtPath(project.path, editor.document.uri.fsPath).catch(() => undefined);
    if (file) snapshot.active_editor = {
      title: path.basename(file), path: project.name + '/' + slash(path.relative(project.path, file)), is_dirty: editor.document.isDirty,
      visible_text: editor.visibleRanges.map(range => editor.document.getText(range)).join('\n').slice(0, limit) || undefined,
      selected_text: editor.selection.isEmpty ? undefined : editor.document.getText(editor.selection).slice(0, limit) || undefined,
      cursor_line: editor.selection.active.line + 1, cursor_column: editor.selection.active.character + 1,
    };
  }
  return snapshot;
}

export async function navigationHistory(root: string | undefined, args: Args, tracker?: NavigationHistoryTracker) {
  const parsed = javaInteger(args.max_entries);
  if (Number.isNaN(parsed)) {
    throw Error('Cannot deserialize arguments. Use this example: {\n  "max_entries": 20\n}');
  }
  const max = parsed > 0 ? parsed : 20;
  const project = projectInfo(root);
  const entries: Args[] = [];
  const history = tracker?.getEntries() ?? [];
  for (const entry of history) {
    if (!entry.absolutePath || !project) continue;
    const file = await edtPath(project.path, entry.absolutePath).catch(() => undefined);
    if (file) entries.push({ index: entries.length, text: path.basename(file),
      project_name: project.name, path: file, is_current: entry === history[0] });
  }
  entries.reverse().forEach((item, index) => { item.index = index; });
  return { has_more: entries.length >= max, entries: entries.slice(-max) };
}
