import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { edtJson } from './edtJson';
import { normalize1CKind } from '../context/metadataParser';
import { slash } from '../project/model';
import { edtPath, source, walk } from './edtWorkspace';
import type { ToolExecutionContext } from './registry';

type Args = Record<string, unknown>;
type Method = { file: string; name: string; line: number; calls: { name: string; inLoop: boolean }[] };
type Edge = { method: Method; inLoop: boolean };

// Both adapters need the loop nesting at the invocation, including a
// condition in the loop header. Preserve UTF-16 offsets for VS Code ranges.
function* bslSymbols(text: string) {
  let depth = 0, line = -1;
  for (const part of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    line++;
    const raw = part[0];
    if (/^\s*[#&]/.test(raw)) continue;
    const code = raw.replace(/^([ \t]*)\|/, '$1"')
      .replace(/"(?:""|[^"\r\n])*"?|'[^'\r\n]*'?|\/\/.*/g, value => ' '.repeat(value.length));
    const declaration = /^\s*(?:асинх\s+|async\s+)?(?:процедура|функция|procedure|function)\s+([\p{L}_][\p{L}\d_]*)\s*\(/iu.exec(code);
    if (declaration) {
      depth = 0;
      yield { kind: 'method' as const, name: declaration[1], line };
      continue;
    }
    if (/^\s*(?:конецпроцедуры|конецфункции|endprocedure|endfunction)(?![\p{L}\d_])/iu.test(code)) {
      depth = 0;
      yield { kind: 'end' as const };
      continue;
    }
    for (const token of code.matchAll(/([\p{L}_][\p{L}\d_]*)(\s*\()?/gu)) {
      const name = token[1].toLowerCase();
      const keyword = code[token.index - 1] !== '.';
      if (keyword && /^(?:для|пока|for|while)$/.test(name)) depth++;
      else if (keyword && /^(?:конеццикла|enddo)$/.test(name)) depth = Math.max(0, depth - 1);
      else if (token[2]) yield { kind: 'call' as const, name, inLoop: depth > 0, offset: part.index + token.index };
    }
  }
}

export function loopCallSites(text: string) {
  const sites: { start: number; end: number }[] = [];
  for (const token of bslSymbols(text)) {
    if (token.kind === 'call' && token.inLoop) sites.push({ start: token.offset, end: token.offset + token.name.length });
  }
  return sites;
}

export async function localHierarchy(root: string, file: string, project: string, line: number, symbol: string,
  depth: number, direction: unknown, signal?: AbortSignal) {
  const methods: Method[] = [];
  const byName = new Map<string, Method[]>();
  let budget = 32 * 1024 * 1024;
  for await (const entry of walk(root, signal)) {
    if (entry.directory || !/\.(bsl|os)$/i.test(entry.file)) continue;
    const { text } = await source(await edtPath(root, entry.file));
    if ((budget -= text.length) < 0 || methods.length > 10000) throw Error('Слишком большой проект для локального анализа BSL.');
    let current: Method | undefined;
    for (const token of bslSymbols(text)) {
      if (token.kind === 'method') {
        current = { file: entry.file, name: token.name, line: token.line, calls: [] };
        methods.push(current);
        const key = token.name.toLowerCase();
        const list = byName.get(key) ?? [];
        list.push(current);
        byName.set(key, list);
      } else if (token.kind === 'end') current = undefined;
      else current?.calls.push({ name: token.name, inLoop: token.inLoop });
    }
  }
  const seed = methods.find(m => !path.relative(m.file, file) && m.line === line && m.name.toLowerCase() === symbol.toLowerCase());
  if (!seed) throw Error('В указанной строке не найден метод BSL.');
  const outgoing = new Map<Method, Edge[]>(), incoming = new Map<Method, Edge[]>();
  for (const m of methods) {
    const edges = new Map<Method, Edge>();
    for (const {name, inLoop} of m.calls) {
      const candidates = byName.get(name) ?? [];
      const target = candidates.length === 1 ? candidates[0] : candidates.find(c => c.file === m.file);
      if (!target) continue;
      // EDT groups CALLEES by target and uses the first source reference.
      // CALLERS is grouped by source reference, preserving distinct calls.
      if (!edges.has(target)) edges.set(target, { method: target, inLoop });
      const callers = incoming.get(target) ?? [];
      callers.push({ method: m, inLoop });
      incoming.set(target, callers);
    }
    outgoing.set(m, [...edges.values()]);
  }
  const graph = direction === 'CALLERS' ? incoming : outgoing;
  let limit = 200;
  function visit(item: Method, seen: Set<Method>): Args[] {
    const entries: Args[] = [];
    for (const { method: m, inLoop } of graph.get(item) ?? []) {
      if (limit <= 0) break;
      const recursive = seen.has(m);
      const truncated = (--limit === 0 || seen.size >= depth) && !recursive;
      // 1.1.1 leaves offset and length at Java's default zero for both directions.
      entries.push({ project_name: project, module_path: slash(path.relative(root, m.file)), line_number: m.line + 1,
        method_signature: m.name, offset: 0, length: 0, in_loop: inLoop, recursive, truncated,
        children: truncated || recursive ? [] : visit(m, new Set(seen).add(m)) });
    }
    return entries;
  }
  return { entries: visit(seed, new Set([seed])) };
}

// VS Code CPU profiles contain zero-based source locations and microsecond deltas.
// Only report BSL frames whose sources resolve inside the active project.
interface Frame { id: number; children?: number[]; hitCount?: number; callFrame: { url: string; functionName: string; lineNumber: number } }
interface Profile { nodes: Frame[]; startTime: number; endTime: number; samples: number[]; timeDeltas: number[] }
async function analyzeProfile(file: string, root: string, args: Args, signal?: AbortSignal) {
  const profile = await edtPath(root, file);
  if ((await fs.lstat(profile)).nlink !== 1) throw Error('Ссылки на профили запрещены.');
  const data: Profile = JSON.parse((await source(profile)).text);
  if (!Array.isArray(data.nodes) || !Array.isArray(data.samples) || !Array.isArray(data.timeDeltas) ||
      data.timeDeltas.length !== data.samples.length || data.nodes.length > 50000 ||
      !Number.isFinite(data.endTime - data.startTime) || data.endTime < data.startTime) throw Error('Неверный профиль CPU.');
  const parent = new Map<number, number>();
  const own = new Map<number, number>(), total = new Map<number, number>(), hits = new Map<number, number>();
  for (const node of data.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  for (const [i, sample] of data.samples.entries()) {
    const elapsed = data.timeDeltas[i] / 1000;
    if (!Number.isFinite(elapsed) || elapsed < 0) throw Error('Неверный интервал профиля.');
    own.set(sample, (own.get(sample) ?? 0) + elapsed);
    for (let id: number | undefined = sample, d = 0; id !== undefined; id = parent.get(id)) {
      if (++d > 256) throw Error('Некорректное дерево профиля.');
      hits.set(id, (hits.get(id) ?? 0) + 1);
      total.set(id, (total.get(id) ?? 0) + elapsed);
    }
  }
  const entries = new Map<string, { module: string; method: string; ownMs: number; totalMs: number;
    lines: {lineNo: number; code: string; ownMs: number; totalMs: number; execCount: number}[] }>();
  const keys = new Set<string>();
  let sourceLines: string[] | undefined;
  let all = 0;
  for (const { id, callFrame: f, hitCount } of data.nodes) {
    signal?.throwIfAborted();
    if (!/\.(bsl|os)$/i.test(f.url)) continue;
    const input = f.url.startsWith('file:') ? fileURLToPath(f.url) : f.url;
    const target = await edtPath(root, input).catch(() => undefined);
    if (!target || !Number.isSafeInteger(f.lineNumber) || f.lineNumber < 0 || typeof f.functionName !== 'string') continue;
    const stat = await fs.lstat(target).catch(() => undefined);
    if (!stat?.isFile() || stat.nlink !== 1) continue;
    const module = slash(path.relative(root, target)), scope = module + '#' + f.functionName;
    const ownMs = own.get(id) ?? 0, totalMs = total.get(id) ?? 0;
    const execCount = typeof hitCount === 'number' && Number.isSafeInteger(hitCount) && hitCount >= 0 ? hitCount : hits.get(id) ?? 0;
    all += ownMs;
    keys.add(scope);
    if (args.scope && args.scope !== scope) continue;
    const m = entries.get(scope) ?? { module, method: f.functionName, ownMs: 0, totalMs: 0, lines: [] };
    m.ownMs += ownMs;
    m.totalMs += totalMs;
    // A scope identifies one module. Read its BSL source once for all frames.
    if (args.scope) sourceLines ??= (await source(target)).text.split(/\r\n?|\n/);
    const code = sourceLines?.[f.lineNumber] ?? '';
    m.lines.push({ lineNo: f.lineNumber + 1, code, ownMs, totalMs, execCount });
    entries.set(scope, m);
  }
  const name = path.basename(file);
  if (!entries.size) return { measurement: { name, durationMs: 0, note: args.scope
    ? 'Scope not found: ' + args.scope + ', available: ' + [...keys].slice(0, 5).join(', ')
    : 'No profiling data available', methodsCount: 0, ownSumMs: 0, coveragePct: 0 }, methods: [] };
  const pct = (n: number, denominator: number) => denominator ? Math.round(100 * n / denominator) : 0;
  const durationMs = (data.endTime - data.startTime) / 1000;
  const ownSumMs = args.scope ? [...entries.values()][0].ownMs : all;
  // ProfilingServiceHelper uses the frequency of the first source line, not
  // the sum across all lines. In a VS Code CPU profile the unit is samples.
  const ranked = [...entries].map(([scope, m]) => ({ scope, ...m,
    execCount: m.lines.reduce((first, line) => first.lineNo <= line.lineNo ? first : line).execCount }));
  const key = args.sort === 'count' ? 'execCount' : args.sort === 'total' ? 'totalMs' : 'ownMs';
  const measurement = { name, durationMs: Math.round(durationMs * 100) / 100,
    minPercentile: args.scope ? args.min_percentile : undefined, keptLines: undefined as number | undefined,
    droppedLines: undefined as number | undefined,
    note: args.scope
      ? 'scoped to ' + args.scope + '; ownSumMs is the own time of this method and is the base for line ownPct' +
        '; coveragePct is identical to overview and is not affected by the scope; durationMs covers the whole measurement, not this scope'
      : 'overview: sorted by ' + args.sort + '; ownPct is relative to ownSumMs, not to durationMs' +
        '; coveragePct below 100 means part of the session is spent outside profiled BSL lines; call with scope=module#method for line detail',
    methodsCount: entries.size, ownSumMs: Math.round(ownSumMs), coveragePct: pct(all, durationMs) };
  const methods = ranked.sort((a, b) => b[key] - a[key]).slice(0, Number(args.top ?? 10)).map(m => {
    const lineCount = m.lines.length;
    let lines;
    if (args.scope) {
      // Nearest rank over all own times. Keep every line tied at the boundary.
      m.lines.sort((a, b) => b.ownMs - a.ownMs);
      const rank = Math.max(1, Math.ceil(Number(args.min_percentile) / 100 * lineCount));
      const cutoff = m.lines[lineCount - rank].ownMs;
      lines = m.lines.filter(l => l.ownMs >= cutoff).map(l => ({
        lineNo: l.lineNo, code: l.code, execCount: l.execCount, ownMs: Math.round(l.ownMs),
        ownPct: pct(l.ownMs, m.ownMs), totalMs: Math.round(l.totalMs),
      }));
      measurement.keptLines = lines.length;
      measurement.droppedLines = lineCount - lines.length;
    }
    return { method: m.method, module: m.module, ownMs: Math.round(m.ownMs), ownPct: args.scope ? 100 : pct(m.ownMs, ownSumMs),
      totalMs: args.scope ? 0 : Math.round(m.totalMs), lines, execCount: m.execCount, lineCount, scope: args.scope ? undefined : m.scope };
  });
  return { measurement, methods };
}

export async function profiling(args: Args, ctx: ToolExecutionContext) {
  const scope = String(args.scope ?? '').trim();
  const sort = String(args.sort ?? 'own').trim().toLowerCase();
  if (!String(args.result_type ?? '').trim()) throw Error("result_type is required. Use 'last', 'name', or 'all'.");
  args = { ...args, scope, sort, result_type: String(args.result_type).toLowerCase() };
  if (args.result_type === 'name' && (typeof args.result_name !== 'string' || !args.result_name.trim())) {
    throw Error("result_name is required when result_type='name'.");
  }
  if (!Number.isInteger(args.top ?? 10) || Number(args.top ?? 10) < 1) throw Error('top must be at least 1. Recommended value is 10-20.');
  if (Number(args.top) > 1000) throw Error('Неверные параметры профилирования.');
  if (!scope && args.min_percentile != null) throw Error("min_percentile can only be used when scope is specified. For overview, use 'top' instead.");
  if (scope) {
    const percentile = Number(args.min_percentile ?? 90);
    if (!(percentile >= 0 && percentile <= 100)) throw Error('min_percentile must be between 0 and 100. Recommended minimum is 90.');
    args.min_percentile = percentile;
    if (sort !== 'own') throw Error('sort parameter can only be used in overview mode (without scope).');
  }
  if (!['count', 'own', 'total'].includes(sort)) throw Error("sort must be 'own', 'total', or 'count'. Default is 'own'.");
  if (!['all', 'last', 'name'].includes(String(args.result_type))) throw Error("Invalid result_type: " + args.result_type + ". Use 'last', 'name', or 'all'.");
  const root = ctx.workspaceRoot;
  const files: {file: string; modified: number}[] = [];
  if (root) for await (const { file, directory } of walk(root, ctx.signal)) {
    if (directory || !/\.cpuprofile$/i.test(file) || args.result_type === 'name' && path.basename(file) !== args.result_name) continue;
    files.push({ file, modified: (await fs.stat(file)).mtimeMs });
    if (files.length > 32) throw Error('Слишком много профилей.');
  }
  const results = [];
  for (const { file } of files.sort((a, b) => b.modified - a.modified)) {
    results.push(await analyzeProfile(file, root!, args, ctx.signal));
    if (args.result_type !== 'all') break;
  }
  if (!results.length) throw Error('No profiling results available.');
  return { results, total_results: results.length };
}

// Gson preserves the fractional part of integral double fields.
export function profileJson(profile: Awaited<ReturnType<typeof profiling>>) {
  return edtJson(profile).replace(/^([ ]*"(?:durationMs|minPercentile)": \d+)(,?)$/gm, '$1.0$2');
}

// Conservative, read-only subset. Do not give a successful QL verdict for
// expressions or plans the local metadata reader cannot actually check.
export async function validateQuery(args: Args, ctx: ToolExecutionContext, project: string) {
  if (typeof args.query !== 'string' || !args.query.trim()) {
    throw Error('ValidateQuery: parameter \x60query\x60 is required and must be non-empty.');
  }
  const root = ctx.workspaceRoot;
  if (!root || args.project_name && args.project_name !== project) throw Error('Нет выбранного проекта 1С.');
  if (args.query.length > 32768) throw Error('Неверный текст запроса.');
  const query = args.query.replace(/\/\/[^\r\n]*/g, '').trim().replace(/;\s*$/, '');
  const unsupported = 'Локальная проверка не поддерживает эту конструкцию. Требуется валидатор QL EDT.';
  const issues: {severity: string; line: number; message: string}[] = [];
  const error = (text: string, message: string) => issues.push({ severity: 'error',
    line: query.slice(0, Math.max(0, query.indexOf(text))).split('\n').length, message });
  const dcs = args.dcs_mode === true;
  const literal = /^(?:выбрать|select)\s+\d{1,15}\s+(?:как|as)\s+([\p{L}_][\p{L}\p{N}_]*)(?:\s+((?:итоги\s+по|totals\s+by)\s+([\p{L}_][\p{L}\p{N}_]*)))?$/iu.exec(query);
  const match = /^(?:выбрать|select)\s+([\s\S]+?)\s+(?:из|from)\s+([\p{L}_][\p{L}\p{N}_]*)\.([\p{L}_][\p{L}\p{N}_]*)(?:\s+(?:как|as)\s+([\p{L}_][\p{L}\p{N}_]*))?$/iu.exec(query);
  if (literal) {
    if (literal[2]) {
      if (literal[1].toLowerCase() !== literal[3].toLowerCase()) throw Error(unsupported);
      if (dcs) error(literal[2], 'Для компоновки данных нельзя указывать итоги');
    }
  } else if (!match || dcs) throw Error(unsupported);
  else {
    const [, fields, alias, name, table] = match;
    const kind = normalize1CKind(alias);
    if (!kind || !['Catalogs', 'Documents', 'InformationRegisters', 'AccumulationRegisters'].includes(kind)) throw Error(unsupported);
    const candidates = ['src/' + kind + '/' + name + '/' + name + '.mdo', kind + '/' + name + '.xml',
      'src/cf/' + kind + '/' + name + '.xml'];
    let xml: string | undefined;
    for (const rel of candidates) {
      const file = await edtPath(root, rel);
      try { xml = (await source(file)).text; break; }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    }
    if (!xml) {
      const configured = await Promise.all(['src/Configuration/Configuration.mdo', 'Configuration.xml', 'src/cf/Configuration.xml',
        ...(args.project_name === project ? ['.project'] : [])]
        .map(async rel => fs.stat(await edtPath(root, rel)).then(s => s.isFile(), () => false)));
      if (!configured.some(Boolean)) throw Error('Нет метаданных конфигурации для проверки запроса.');
      error(alias + '.' + name, "Таблица с именем '" + alias + '.' + name + "' не найдена");
    }
    const names = new Set<string>();
    if (xml) {
      const common = kind === 'Catalogs' ? 'Ссылка Ref Код Code Наименование Description ПометкаУдаления DeletionMark'
        : kind === 'Documents' ? 'Ссылка Ref Дата Date Номер Number Проведен Posted ПометкаУдаления DeletionMark' : 'Период Period';
      for (const n of common.split(' ')) names.add(n.toLowerCase());
      for (const m of xml.matchAll(/<(?:name|Name)>([^<]+)<\//g)) names.add(m[1].toLowerCase());
    }
    for (const field of fields.split(',')) {
      ctx.signal?.throwIfAborted();
      const expr = field.trim().replace(/\s+(?:как|as)\s+[\p{L}_][\p{L}\d_]*$/iu, '');
      if (expr === '*') continue;
      const id = /^(?:([\p{L}_][\p{L}\d_]*)\.)?([\p{L}_][\p{L}\d_]*)$/u.exec(expr);
      if (!id) throw Error(unsupported);
      if (id[1] && id[1].toLowerCase() !== (table || name).toLowerCase()) error(expr, 'Неизвестный псевдоним ' + id[1]);
      if (!names.has(id[2].toLowerCase())) error(expr, "Поле '" + expr + "' не найдено");
    }
  }
  return { ok: true, project, errors: issues.length, warnings: 0, issue_count: issues.length, issues: issues.slice(0, 100),
    environment: { validator: 'Kent local metadata subset', dcs } };
}
