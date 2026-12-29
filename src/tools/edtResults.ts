import * as path from 'node:path';
import type { ToolContent, UiLanguage } from '../api/types';

function count(value: string | number) {
  return '<span style="color: green; font-weight: bold">' + value + '</span>';
}

function escape(value: string) {
  return value.replace(/[\\\x60*_#[\](){}+.!-]/g, '\\$&');
}

// The link is part of the Java tool response. It is never opened by the extension.
function link(file: string, ...coords: number[]) {
  const href = file.replace(/\\/g, '/').replace(/:/g, '%3A') + coords.map(n => ':' + n).join('');
  return '<a href="edt-file://' + href + '" title="' + file + '">' + path.basename(file) + '</a>';
}

function searchSummary(data: { total_results: number; truncate_desc?: string; results: {
  project_name: string; path: string; line_number?: number; count?: number;
}[] }, args: Record<string, unknown>, ru: boolean) {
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
    for (const item of data.results) {
      const line = item.line_number ?? 0;
      md += '- **' + link(item.path, line, 0) + '** - ' + (ru ? 'строка ' : 'Line ') + line +
        (item.count === undefined ? '' : ' (' + item.count + ')') + '\n';
    }
    md += '\n';
  }
  return md;
}

export function edtResult(name: string, result: ToolContent, durationMs: number, raw = '{}', language: UiLanguage = 'ru'): ToolContent {
  if (name === 'NoCall' && result.status === 'ok') {
    return { tool_call_id: result.tool_call_id, name, status: 'accepted', content: null, details: { auto_call: true } };
  }
  if (['Skill', 'AskUser', 'MetaDataEdit', 'FormEdit', 'PlanExit', 'EnterPlanMode', 'Code', 'ValidateQuery'].includes(name) || result.status === 'rejected') {
    return { ...result, name };
  }
  const ru = language === 'ru';
  const details: Record<string, unknown> = { auto_call: !['Write', 'Edit', 'Delete', 'Svg'].includes(name), duration_ms: durationMs };
  if (['GetProjects', 'GetVisualContext', 'Skills', 'DeleteMarkers', 'GetCommands', 'ZipCreate'].includes(name)) details.hide_after = true;
  if (name === 'GetCallHierarchy') details.hide_after = false;
  let content = result.content;
  let plain: string | undefined;
  if (result.status === 'ok' && content) {
    if (name === 'SearchText' || name === 'Glob') {
      const data = JSON.parse(content);
      const args = JSON.parse(raw?.trim() || '{}');
      if (name === 'SearchText') {
        data.duration_ms = durationMs;
        details.hide_after = !data.results.length;
        details.response_markdown = searchSummary(data, args, ru);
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
      plain = ['url', 'status', 'content_type', 'start_index', 'next_index', 'truncated', 'error']
        .filter(k => Object.hasOwn(data, k)).map(k => k + ': ' + data[k]).join('\n') + '\n---\n' + data.content;
    } else if (name === 'GetProjects') {
      const projects: {name: string; comment?: string}[] = JSON.parse(content);
      details.response_markdown = (ru ? 'Загружено проектов ' : 'Projects loaded ') + count(projects.length) +
        (ru ? '\n\n**Проекты**\n\n' : '\n\n**Projects**\n\n') +
        projects.map(p => '- [x] **' + escape(p.name) + '**' + (p.comment?.trim() ? ' - ' + escape(p.comment.trim()) : '') + '\n').join('');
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
      const header = /^path: (.+)\ncharset: .+\nline_endings: .+\nlines: (?:(\d+)-(\d+)|none) of (\d+)\n/.exec(content);
      if (header) {
        const start = Number(header[2] ?? 1), end = Number(header[3] ?? 0);
        const last = content.split('\n').at(-2) ?? '';
        details.hide_after = header[4] === '0';
        details.response_markdown = link(header[1], start - 1, 0, end, end ? Math.max(0, last.length - 8) : 0) +
          (ru ? ' прочитано ' : ' read ') + count((end - start + 1) + '/' + header[4]);
      }
    } else if (name === 'GetMarkers') details.hide_after = !JSON.parse(content).markers.length;
    else if (name === 'ZipExtract') details.hide_after = !JSON.parse(content).files.length;
    else if (name === 'ZipList') details.hide_after = !JSON.parse(content).entries.length;
  }
  return { ...result, role: 'tool', content, durationMs, details,
    ...(plain && { plain_content: plain }),
    ...((name === 'Read' || name === 'ReadPlanFile') && result.status === 'ok' && content && { plain_content: content }) };
}
