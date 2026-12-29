import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { AiMarkerRecord, AiMarkersManager, AiMarkerSeverity } from '../analysis/aiMarkersManager';
import { slash } from '../project/model';
import { edtPath, source } from './edtWorkspace';
import type { ToolExecutionContext } from './registry';

type Args = Record<string, unknown>;
type Details = { id: number; priority?: string; location?: string; marker_highlighted_text?: string };
// Eclipse ids are numeric. Keep them stable for the lifetime of each VS Code
// diagnostic without exposing or changing native marker ids in other modes.
const sessions = new WeakMap<AiMarkersManager, { next: number; details: WeakMap<AiMarkerRecord, Details> }>();

function details(manager: AiMarkersManager, record: AiMarkerRecord) {
  let session = sessions.get(manager);
  if (!session) {
    session = { next: 1, details: new WeakMap() };
    sessions.set(manager, session);
  }
  let value = session.details.get(record);
  if (!value) {
    value = { id: session.next++ };
    session.details.set(record, value);
  }
  return value;
}

function locate(text: string, file: string, line: number, match: string) {
  let from = 0, to = text.length, current = 1;
  for (const eol of text.matchAll(/\r\n|[\r\n]/g)) {
    if (line === current) { to = eol.index; break; }
    current++;
    from = eol.index + eol[0].length;
  }
  if (line > current) throw Error(`marker_line ${line} is beyond the end of file: ${file} (${current} lines)`);
  let ambiguous = false;
  for (const [start, end] of [[from, to], [Math.max(0, from - 200), to + 500], [0, text.length]]) {
    const area = text.slice(start, end);
    const index = area.indexOf(match);
    if (index < 0) continue;
    if (index !== area.lastIndexOf(match)) {
      ambiguous = true;
      break;
    }
    const offset = start + index;
    if (offset < from || offset > to) {
      current = 1;
      from = 0;
      for (const eol of text.slice(0, offset).matchAll(/\r\n|[\r\n]/g)) {
        current++;
        from = eol.index + eol[0].length;
      }
    }
    const column = offset - from + 1;
    return { line: current, location: `Line ${current} [${column}:${column + match.length}]` };
  }
  const context = text.slice(Math.max(0, from - 40), to + 200).replaceAll('\n', '\\n').replaceAll('\r', '\\r');
  const reason = ambiguous ? 'is ambiguous (several occurrences)' : 'not found';
  throw Error(`Target content ${reason} in line ${line}.\nSearch text: "${match}"\nContext around line: ${context}${to + 200 < text.length ? '...' : ''}`);
}

function present(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

const fileKey = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file;

async function prepare(root: string, project: string, item: Args) {
  if (!present(item?.path)) throw Error('path is required');
  if (!present(item.message)) throw Error('message is required');
  const actions = [item.action_prompt, item.action_title, item.action_description].filter(present);
  if (!present(item.type) && !actions.length && !present(item.severity)) throw Error('type is required');
  const line = item.marker_line ?? item.start_line;
  if (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1) throw Error('marker_line must be a positive integer');
  const match = item.marker_highlighted_text ?? item.action_highlighted_text;
  if (!present(match)) throw Error('marker_highlighted_text is required');
  if (present(item.type) && item.type.toLowerCase() !== 'ai_marker') throw Error('Поддерживается только ai_marker.');
  if (actions.length && actions.length !== 3) {
    throw Error('action_prompt, action_title, and action_description must be provided together for ai_marker');
  }
  const file = await edtPath(root, item.path);
  const relative = slash(path.relative(root, file));
  const stat = await fs.lstat(file).catch(error => {
    if (error.code === 'ENOENT') throw Error('File not found: ' + item.path);
    throw error;
  });
  if (!stat.isFile() || stat.nlink > 1) throw Error('Нужен обычный файл проекта без ссылок.');
  const { text } = await source(file);
  if (Buffer.byteLength(text) > 8 * 1024 * 1024) throw Error('Ожидается текстовый файл до 8 МБ.');
  const pos = locate(text, '/' + project + '/' + relative, line, match);
  const level = String(item.severity).trim().toLowerCase();
  const severity: AiMarkerSeverity = level === 'error' ? 'error' : ['warn', 'warning'].includes(level) ? 'warning' : 'info';
  const rank = item.priority == null ? undefined : String(item.priority).toLowerCase();
  const priority = rank == null || rank === 'high' || rank === 'low' ? rank : 'normal';
  return {
    file, relative,
    marker: { line: pos.line, severity, message: item.message, actionPrompt: actions[0], details: actions[2] },
    info: { priority, location: pos.location, marker_highlighted_text: match },
  };
}

async function setMarkers(args: Args, root: string, project: string, manager: AiMarkersManager, signal?: AbortSignal) {
  if (!Array.isArray(args.markers) || !args.markers.length) throw Error('At least one marker is required');
  // SetMarkers rolls back the entire call if any item fails. Validate the
  // batch before publishing diagnostics, including the existing per-file cap.
  const pending = [];
  const counts = new Map<string, number>();
  const errors: string[] = [];
  for (const [index, item] of args.markers.entries()) {
    signal?.throwIfAborted();
    try {
      const request = await prepare(root, project, item);
      const key = fileKey(request.file);
      const count = counts.get(key) ?? manager.getMarkers(request.file).length;
      if (count >= 32) throw Error('Достигнут лимит маркеров файла.');
      counts.set(key, count + 1);
      pending.push(request);
    } catch (error) {
      errors.push(`Marker [${index}] error: ${error instanceof Error ? error.message : String(error)}; `);
    }
  }
  signal?.throwIfAborted();
  if (errors.length) throw Error(`Completed with errors: ${errors.join('')}. Markers set: ${pending.length}`);
  const before = new Map<string, AiMarkerRecord[]>();
  try {
    for (const { file, relative, marker, info } of pending) {
      signal?.throwIfAborted();
      const key = fileKey(file);
      if (!before.has(key)) before.set(key, manager.getMarkers(file));
      const [record] = manager.addMarkers(file, relative, [marker]);
      if (!record) throw Error('Достигнут лимит маркеров файла.');
      Object.assign(details(manager, record), info);
    }
  } catch (error) {
    // A diagnostic collection may fail after a previous file was published.
    // Roll back only records created or replaced by this synchronous batch.
    for (const [file, previous] of before) {
      const current = manager.getMarkers(file);
      const added = current.filter(m => !previous.some(p => p.id === m.id));
      if (added.length) manager.deleteMarkers(file, { ids: added.map(m => m.id) });
      for (const old of previous) {
        if (current.includes(old)) continue;
        const [restored] = manager.addMarkers(old.fullPath, old.relativePath, [old]);
        if (restored) Object.assign(details(manager, restored), details(manager, old));
      }
    }
    throw error;
  }
  return { status: 'ok' as const, content: `Successfully created ${pending.length} markers` };
}

export async function edtMarkers(name: string, args: Args, ctx: ToolExecutionContext, manager: AiMarkersManager, project: string) {
  const root = ctx.workspaceRoot;
  if (name !== 'SetMarkers' && !present(args.project_name)) {
    throw Error(name === 'GetMarkers' ? 'Project name is required.' : 'Project name is required');
  }
  if (!root) {
    if (name !== 'GetMarkers') throw Error('Нет выбранного проекта.');
    return { status: 'ok' as const, content: JSON.stringify({ total_markers: 0, markers_incomplete: true, markers: [] }, null, 2) };
  }
  if (name === 'SetMarkers') return setMarkers(args, root, project, manager, ctx.signal);
  const file = args.path ? await edtPath(root, args.path) : undefined;
  if (name === 'DeleteMarkers') {
    if (!file || (!present(args.id) && !(typeof args.id === 'number' && Number.isSafeInteger(args.id) && args.id > 0))) {
      throw Error('Кент удаляет отдельные маркеры по path и id.');
    }
    const found = manager.getMarkers(file).find(m => String(details(manager, m).id) === String(args.id) || m.id === args.id);
    ctx.signal?.throwIfAborted();
    if (!found || !manager.deleteMarkers(file, { ids: [found.id] })) throw Error('Marker not found with id: ' + args.id);
    return { status: 'ok' as const, content: `Marker with id ${args.id} deleted successfully` };
  }
  const markers = [];
  for (const m of manager.getMarkers(file)) {
    ctx.signal?.throwIfAborted();
    if (args.marker_type && args.marker_type !== 'ai_marker') continue;
    if (!await edtPath(root, m.fullPath).catch(() => undefined)) continue;
    const { id, ...info } = details(manager, m);
    markers.push({ id, path: m.fullPath, start_line: m.line, message: m.message, type: 'ai_marker', severity: m.severity, ...info });
  }
  const weight = { error: 0, warning: 1, info: 2 };
  const priority = (value?: string) => value === 'high' ? 0 : value === 'low' ? 2 : 1;
  markers.sort((a, b) => weight[a.severity] - weight[b.severity] || priority(a.priority) - priority(b.priority));
  const start = Math.max(0, Number(args.first_index) || 0);
  const count = Number(args.max_count) > 0 ? Math.min(3000, Number(args.max_count)) : 32;
  const page = markers.slice(start, start + count);
  const next = start + page.length;
  let step = markers.length ? 'Markers remain. Inspect and fix all relevant returned markers before reporting success.' : undefined;
  if (next < markers.length) step += ` Pagination is incomplete: call GetMarkers again with first_index ${next} and max_count ${count} to inspect the remaining markers.`;
  // Only AI markers have a complete local store. No 1C validator runs here.
  const incomplete = !args.marker_type || ['marker', 'task', 'problem', 'text', 'bookmark', '1c', 'unknown'].includes(String(args.marker_type));
  return { status: 'ok' as const, content: JSON.stringify({
    total_markers: markers.length, markers_incomplete: incomplete, required_next_step: step, markers: page,
  }, null, 2) };
}
