import * as path from 'node:path';
import type { ToolExecutionMeta } from './registry';
import { planTools, missingPlanPath } from './edtPlan';
import { edtSvgResult } from './edtSvg';
import { edtMutationResult } from './edtMutations';
import { edtGitResult } from './edtGit';
import type { ToolContent, UiLanguage } from '../api/types';

function count(value: string | number) {
  return '<span style="color: green; font-weight: bold">' + value + '</span>';
}

function escape(value: string) {
  return value.replace(/[\\\x60*_#[\](){}+.!-]/g, '\\$&');
}

function executeSummary(raw: string, data: { exit_code: number; std_out: string; std_err: string }, ru: boolean) {
  const args = JSON.parse(raw);
  const command = [args.executable, ...(args.args ?? [])].join(' ');
  const stream = (label: string, text: string) => text ? '\n\n__' + label + ':__\n```\n' + text + '\n```\n' : '';
  return '`' + command + (ru ? '` выполнено\n\n**Подробности**\n\n__Код завершения:__ `'
    : '` executed\n\n**Details**\n\n__Exit Code:__ `') + data.exit_code + '`' +
    stream(ru ? 'Стандартный вывод' : 'stdOut', data.std_out) + stream(ru ? 'Вывод ошибок' : 'stdErr', data.std_err);
}

// The link is part of the Java tool response. It is never opened by the extension.
function link(file: string, ...coords: number[]) {
  const href = file.replace(/\\/g, '/').replace(/:/g, '%3A') + coords.map(n => ':' + n).join('');
  // EDT's IFiles uses the qualified name for a common module in a source tree.
  const common = /(?:^|[\\/])src[\\/]CommonModules[\\/]([\p{L}_][\p{L}\p{N}_]*)[\\/]Module\.bsl$/u.exec(file);
  const label = common ? 'CommonModule→' + common[1] + '→Module' : path.basename(file);
  return '<a href="edt-file://' + href + '" title="' + file + '">' + label + '</a>';
}

function searchSummary(data: { total_results: number; truncate_desc?: string; results: {
  project_name: string; path: string; line_number?: number; count?: number;
}[] }, args: Record<string, unknown>, ru: boolean, lines?: number[]) {
  const n = data.results.length;
  const total = data.total_results > Number(args.max_count ?? 100) || args.first_index ? data.total_results + (data.truncate_desc ? '+' : '') + '/' + n : n;
  let md = (ru ? 'Найдено совпадений ' : 'Matches found ') + count(total) +
    (ru ? '\n\nЗапрос' : '\n\nQuery') + ': \x60' + args.search_query + '\x60';
  if (Array.isArray(args.file_path_patterns) && args.file_path_patterns.length) {
    md += (ru ? '\n\nШаблоны файлов' : '\n\nFile patterns') + ': \x60' + args.file_path_patterns.join('\x60, \x60') + '\x60';
  }
  if (n) {
    md += (ru ? '\n\n**Результаты поиска**\n\n' : '\n\n**Search Results**\n\n') +
      '**' + escape(data.results[0].project_name) + '** (' + n + (ru ? ' совпадений)\n\n' : ' matches)\n\n');
    for (const [i, item] of data.results.entries()) {
      const line = item.line_number ?? lines?.[i] ?? 0;
      md += '- **' + link(item.path, line, 0) + '** - ' + (ru ? 'строка ' : 'Line ') + line +
        (item.count === undefined ? '' : ' (' + item.count + ')') + '\n';
    }
    md += '\n';
  }
  return md;
}

const html = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const revision = (...ids: string[]) => '<span style="color: blue; font-weight: normal">' + ids.map(html).join(' -> ') + '</span>';

interface HistoryEntry {
  revision_id: string; formatted_time: string; file_size: number; location: string; is_current: boolean;
}

function historySummary(content: string, raw: string, ru: boolean) {
  const args = JSON.parse(raw);
  const entries: HistoryEntry[] = JSON.parse(content).entries;
  const title = (ru ? 'Найдено ' : 'Found ') + count(entries.length) + (ru ? ' записей истории для ' : ' history entries for ') +
    escape(args.file_path) + (ru ? ' в ' : ' in ') + escape(args.project_name);
  if (!entries.length) return title + (ru ? '\n\nИстория для этого файла не найдена.' : '\n\nNo local history found for this file.');
  return title + (ru ? '\n\n**Просмотр истории**\n\n' : '\n\n**View History**\n\n') +
    entries.map(entry => '### **' + revision(entry.revision_id) + '**' +
      (entry.is_current ? (ru ? ' (текущий)' : ' (current)') : '') + ' - ' + entry.formatted_time +
      (ru ? '\n\n**Размер файла:** ' : '\n\n**File Size:** ') + entry.file_size + ' bytes' +
      (ru ? '\n**Расположение:** ' : '\n**Location:** ') + escape(entry.location) + '\n\n---\n\n').join('');
}

function changesSummary(content: string, ru: boolean) {
  const data = JSON.parse(content);
  const change = revision(data.from_revision_id, data.to_revision_id);
  const title = (ru ? (data.has_changes ? 'Найдены локальные изменения для ' : 'Локальные изменения для ')
    : (data.has_changes ? 'Local changes found for ' : 'No local changes found for ')) +
    '**' + escape(data.file_path) + '** (' + (ru ? 'ревизия' : 'revision') + ' **' + change + '**) ' +
    (ru ? 'в' : 'in') + ' **' + escape(data.project_name) + '**';
  if (!data.has_changes) return title + (ru ? ' не найдены.' : '.');
  const lines: string[] = data.diff_text.split('\n');
  const hunks: string[] = [];
  let line = 0, oldLine = 0;
  for (const text of lines) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (header) {
      oldLine = Number(header[1]);
      line = Number(header[2]);
      hunks.push('<span style="color: cyan">' + html(text) + '</span>');
    } else if (hunks.length) {
      const deleted = text.startsWith('-'), added = text.startsWith('+');
      const number = deleted ? oldLine : line;
      const markup = added || deleted ? '<span style="color: ' + (added ? 'green' : 'red') + '">' + html(text) + '</span>'
        : text.startsWith(' ') ? html(text) : ' ';
      hunks.push(' <a href="edt-file://' + html(data.file_path) + ':' + number + ':1">' + number + '</a> ' + markup);
      if (!added) oldLine++;
      if (!deleted) line++;
    }
  }
  return title + '\n\n**' + html(data.file_path) + '**\n\n' +
    '<pre style="background: var(--code-bg); padding: 6px 8px; border-radius: 2px; color: var(--text-color); white-space: pre; overflow: auto;"><code>' +
    hunks.join('\n') + '\n</code></pre>';
}

interface HierarchyEntry {
  module_path: string;
  method_signature: string;
  line_number: number;
  in_loop: boolean;
  recursive: boolean;
  truncated: boolean;
  children: HierarchyEntry[];
}

function hierarchySummary(entries: HierarchyEntry[], root: string, ru: boolean) {
  const title = ru ? 'Иерархия вызовов загружена с ' + count(entries.length) + ' вызовами'
    : 'Call hierarchy loaded with ' + count(entries.length) + ' callers';
  if (!entries.length) return title + (ru ? '\n\nВызывающие методы не найдены' : '\n\nNo callers found for this method');
  const shared = (entry: HierarchyEntry): boolean =>
    entry.module_path === entries[0].module_path && entry.children.every(shared);
  const common = entries.every(shared);
  const label = (file: string) => escape(file.replaceAll('\\', '/').replace(/^src\//, ''));
  const lines = [title, '', (ru ? 'Детали иерархии вызовов' : 'Call hierarchy details') +
    (common ? ': ' + label(entries[0].module_path) : ''), '', root?.trim() ? root : '<unknown>'];
  function add(entry: HierarchyEntry, indent: string) {
    const flags = [entry.in_loop && 'in loop', entry.recursive && 'recursive', entry.truncated && 'truncated'].filter(Boolean);
    lines.push(indent + '- ' + (entry.method_signature || '<unknown>') + ':' + entry.line_number +
      (flags.length ? ' [' + flags.join(', ') + ']' : '') +
      (common ? '' : ' [' + label(entry.module_path) + ':' + entry.line_number + ']'));
    for (const child of entry.children) add(child, indent + '  ');
  }
  for (const entry of entries) add(entry, '');
  return lines.join('\n') + '\n';
}

export function edtResult(name: string, result: ToolContent, durationMs: number, raw = '{}', language: UiLanguage = 'ru',
  meta?: ToolExecutionMeta): ToolContent {
  if (planTools.has(name)) {
    if (result.status === 'error' && result.content === missingPlanPath(language)) return { ...result, name };
    if (meta?.planFile) {
      // Match the base operation rendered by the IDE before JS returns its receipt.
      name = name.slice(0, -'PlanFile'.length);
      raw = JSON.stringify({ ...JSON.parse(raw.trim() || '{}'), path: meta.planFile });
    }
  }
  if (name === 'Code' && meta?.codeDetails) {
    return { ...result, name, status: meta.codeTimedOut ? 'timeout' : result.status, details: meta.codeDetails };
  }
  if (name === 'NoCall' && result.status === 'ok') {
    return { tool_call_id: result.tool_call_id, name, status: 'accepted', content: null, details: { auto_call: true } };
  }
  if (['Skill', 'AskUser', 'MetaDataEdit', 'FormEdit', 'PlanExit', 'EnterPlanMode', 'Code', 'ValidateQuery'].includes(name) || result.status === 'rejected') {
    return { ...result, name };
  }
  const ru = language === 'ru';
  if (name === 'JGit') return edtGitResult(result, raw, durationMs, ru);
  if (['Write', 'Edit', 'Delete'].includes(name)) return edtMutationResult(name, result, raw, durationMs, ru, meta);
  if (name === 'Svg') return edtSvgResult(result, raw, durationMs, ru, meta);
  const details: Record<string, unknown> = { auto_call: true, duration_ms: durationMs };
  if (['GetProjects', 'GetVisualContext', 'DeleteMarkers', 'GetCommands'].includes(name)) details.hide_after = true;
  if (name === 'GetCallHierarchy') details.hide_after = false;
  let content = result.content;
  let plain = result.plain_content;
  if (name === 'Skills') {
    details.response_markdown = '🚀 Skills';
    if (result.status === 'error') {
      delete details.auto_call;
      details.response_markdown += '\r\n\r\n\r\n\r\n<span style="color: red; font-weight: normal; opacity: 0.3">❌</span>' +
        '<span style="font-weight: normal; opacity: 0.3"> ' + (ru ? 'Ошибка' : 'Error') + '</span>';
    } else details.hide_after = true;
  }
  if (result.status === 'error' && ['Read', 'Glob', 'NavigationHistory', 'SearchText', 'ZipList', 'ZipRead',
    'SetMarkers', 'DeleteMarkers', 'GetMarkers', 'ImportProjects', 'ZipCreate', 'ZipExtract', 'GetProfilingHistory', 'LocalHistory', 'LocalChanges', 'GetCallHierarchy',
    'JShellManual', 'JShellSession', 'JShell', 'Fetch', 'Execute', '1C_Find', '1C_GetObject', '1C_EditMetadata'].includes(name)) {
    if ((name === 'Fetch' && content?.startsWith('Web search is not available in this environment.')) ||
        (name === '1C_GetObject' && /^(?:Project name is required\.|Object not found: )/.test(content ?? '')) ||
        (name === '1C_Find' && /^(?:At least one project must|Invalid values for parameter )/.test(content ?? '')) ||
        (['ZipCreate', 'ZipExtract'].includes(name) && !/^\x60(?:path|paths|destination)\x60 is required/.test(content ?? '')) ||
        (['ZipList', 'ZipRead'].includes(name) && /^(?:The (?:file|archive|entry) |Cannot read )/.test(content ?? '')) ||
        (name === 'Read' && content?.startsWith('The file "')) || (name === 'Glob' &&
        (content?.startsWith('Unknown sort "') || content === 'The "path" parameter is required and must be a valid directory path.'))) {
      details.response_markdown = content;
    } else {
      details.hide_after = true;
      details.response_markdown = ru ? 'Попробуем другой способ ...' : "Let's try another way ...";
    }
  }
  if (result.status === 'ok' && content) {
    if (name === 'SearchText' || name === 'Glob') {
      const data = JSON.parse(content);
      const args = JSON.parse(raw?.trim() || '{}');
      if (name === 'SearchText') {
        data.duration_ms = durationMs;
        details.hide_after = !data.results.length;
        details.response_markdown = searchSummary(data, args, ru, meta?.searchLines);
      } else {
        data.stats.duration_ms = durationMs;
        details.hide_after = !data.stats.total_items;
        const n = count(data.stats.total_items);
        details.response_markdown = (ru ? 'Найдено ' + n + ' элементов по шаблону: ' : 'Found ' + n + ' items matching pattern: ') +
          escape(String(args.pattern ?? '*'));
      }
      content = JSON.stringify(data);
    } else if (name === 'Fetch') {
      const data = JSON.parse(content);
      const url = data.url.replace(/[\[\]()]/g, (c: string) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
      details.response_markdown = (ru ? 'Прочитано ' : 'Read ') + '[' + url + '](' + url + ')';
      plain = ['url', 'status', 'content_type', 'start_index', 'next_index', 'truncated', 'error']
        .filter(k => Object.hasOwn(data, k)).map(k => k + ': ' + data[k]).join('\n') + '\n---\n' + data.content;
    } else if (name === 'Execute') {
      details.auto_call = false;
      details.response_markdown = executeSummary(raw, JSON.parse(content), ru);
    } else if (name === 'GetProjects') {
      const projects: {name: string; comment?: string}[] = JSON.parse(content);
      details.response_markdown = (ru ? 'Загружено проектов ' : 'Projects loaded ') + count(projects.length) +
        (ru ? '\n\n**Проекты**\n\n' : '\n\n**Projects**\n\n') +
        projects.map(p => '- [x] **' + escape(p.name) + '**' + (p.comment?.trim() ? ' - ' + escape(p.comment.trim()) : '') + '\n').join('');
    } else if (name === 'GetCommands' || name === 'GetCommandCategories') {
      const label = name === 'GetCommands' ? (ru ? 'Загружено команд ' : 'Commands loaded ')
        : (ru ? 'Загружено категорий команд ' : 'Command categories loaded ');
      details.response_markdown = label + count(JSON.parse(content).length);
    } else if (name === 'GetCallHierarchy') {
      const root = JSON.parse(raw.trim() || '{}').method_signature ?? 'method';
      details.request_markdown = (ru ? 'Иерархия вызовов для ' : 'Call hierarchy for ') + escape(root);
      details.response_markdown = hierarchySummary(JSON.parse(content).entries, root, ru);
    } else if (name === 'GetProfilingHistory') {
      const format = (n: number, digits: number) => n.toFixed(digits).replace('.', ru ? ',' : '.');
      const { results } = JSON.parse(content) as { results: {
        measurement: { durationMs: number }; methods: { method: string; ownPct: number }[];
      }[] };
      const lines = results.map(r => format(r.measurement.durationMs, 2) + ' ms' + (r.methods.length
        ? ' | ' + r.methods.map(m => m.method + ': ' + format(m.ownPct, 1) + '%').join('; ') : ''));
      details.hide_after = true;
      details.request_markdown = ru ? 'Проверка результатов профилирования' : 'Profiling results checker ';
      details.response_markdown = "<span style='color: gray'>" + (lines.join('<br>') || 'No profiling results found.') + '</span>';
    } else if (name === '1C_GetObject') {
      const data = JSON.parse(content.replace(/^\x60project_name\x60 was not given;[^\n]*\n/, ''));
      details.response_markdown = (ru ? 'Получен объект 1С: ' : '1C object retrieved: ') + (data.fqn ?? 'Unknown');
    } else if (name === '1C_Find') {
      const json = content.replace(/^(?:\x60project_names\x60 was not given;[^\n]*\n)?(?:Showing \d+ of [^\n]*\n)?/, '');
      if (json.startsWith('[')) {
        const n = JSON.parse(json).length;
        details.hide_after = !n;
        details.response_markdown = (ru ? 'Найдено объектов 1С: ' : 'Found 1C objects: ') + count(n);
      }
    } else if (name === '1C_EditMetadata') {
      details.response_markdown = '1C metadata operation completed';
    } else if (name === '1c_debug') {
      const command = JSON.parse(raw).command;
      details.response_markdown = ru ? 'Команда отладки ' + command + ' выполнена' : 'Debug command ' + command + ' executed';
    } else if (name === 'JShell') {
      const args = JSON.parse(raw);
      details.auto_call = false;
      details.response_markdown = args.response_description + '\n\n**Details**\n\n\x60\x60\x60java\n' + args.code + '\n\x60\x60\x60';
    } else if (name === 'JShellManual' || name === 'JShellSession') {
      details.auto_call = false;
      details.response_markdown = name === 'JShellManual' ? (ru ? 'API выбран' : 'API selected')
        : (ru ? 'Сеанс выполнения кода создан' : 'Code session created');
    } else if (name === 'GetVisualContext') {
      details.response_markdown = '🚀 GetVisualContext';
    } else if (name === 'NavigationHistory') {
      const { entries }: {entries: {path: string; text: string}[]} = JSON.parse(content);
      const n = count(entries.length);
      details.response_markdown = (ru ? 'Найдено ' + n + ' записей навигации' : 'Found ' + n + ' navigation entries') +
        (entries.length ? (ru ? '\n\n**Просмотр истории навигации**\n\n' : '\n\n**View Navigation History**\n\n') +
          entries.map(e => '- ' + escape(e.text) + ' ' + link(e.path) + '\n').join('') :
          ru ? '\n\nИстория навигации не найдена.' : '\n\nNo navigation history found.');
    } else if (name === 'Read') {
      const text = plain ?? content;
      const header = /^path: (.+)\ncharset: .+\nline_endings: .+\nlines: (?:(\d+)-(\d+)|none) of (\d+)\n/.exec(text);
      if (header) {
        const requested = JSON.parse(raw.trim() || '{}').first_line;
        const start = header[2] ? Number(header[2]) : Number.isSafeInteger(requested) && requested > 0 ? requested : 1;
        const end = Number(header[3] ?? start - 1);
        const last = text.split('\n').at(-2) ?? '';
        details.hide_after = header[4] === '0';
        details.response_markdown = link(header[1], start - 1, 0, end, header[3] ? Math.max(0, last.length - 8) : 0) +
          (ru ? ' прочитано ' : ' read ') + count((end - start + 1) + '/' + header[4]);
      }
    } else if (name === 'ImportProjects') {
      const data = JSON.parse(content);
      if (data.operation === 'scan') details.response_markdown = (ru ? 'Найдено проектов: ' : 'Projects found: ') +
        data.projects.length + (ru ? ' в ' : ' in ') + '\x60' + escape(data.root) + '\x60';
    } else if (name === 'SetMarkers') {
      details.response_markdown = ru ? 'Маркеры успешно созданы' : 'Markers created successfully';
    } else if (name === 'DeleteMarkers') {
      details.response_markdown = ru ? 'Маркеры успешно удалены' : 'Markers deleted successfully';
    } else if (name === 'GetMarkers') {
      const { markers, total_markers } = JSON.parse(content);
      details.hide_after = !markers.length;
      details.response_markdown = (ru ? 'Загружено маркеров ' : 'Markers loaded ') + count(markers.length + '/' + total_markers);
    } else if (name === 'LocalHistory') details.response_markdown = historySummary(content, raw, ru);
    else if (name === 'LocalChanges') details.response_markdown = changesSummary(content, ru);
    else if (name === 'ZipCreate') {
      const data = JSON.parse(content);
      details.hide_after = true;
      details.response_markdown = (ru ? 'Архив создан, элементов: ' + data.entries + ': ' :
        'Archive created with ' + data.entries + ' entries: ') + escape(data.path);
    } else if (name === 'ZipExtract') {
      const data = JSON.parse(content);
      const n = data.files.length;
      details.hide_after = !n;
      details.response_markdown = (ru ? 'Распаковано ' + n + ' файлов в ' : 'Extracted ' + n + ' files to ') + escape(data.destination);
    } else if (name === 'ZipList') {
      const n = JSON.parse(content).entries.length;
      details.hide_after = !n;
      details.response_markdown = (ru ? 'Элементов архива получено ' : 'Archive entries listed ') + n;
    } else if (name === 'ZipRead') {
      const entry = JSON.parse(content);
      details.response_markdown = escape(entry.entry_path) + (ru ? ' прочитано ' : ' read ') + count(entry.content.length);
    }
  }
  return { ...result, role: 'tool', content, durationMs, details,
    ...(plain && { plain_content: plain }),
    ...(!plain && (name === 'Read' || name === 'ReadPlanFile') && result.status === 'ok' && content && { plain_content: content }) };
}
