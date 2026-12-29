import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ToolExecutionContext } from './registry';
import { edtPath, source } from './edtWorkspace';
import { computeUnifiedLineDiff, type LocalHistoryStore } from './localHistoryTools';

type Args = Record<string, unknown>;

function historyTime(timestamp: number) {
  const offset = -new Date(timestamp).getTimezoneOffset();
  const local = new Date(timestamp + offset * 60000).toISOString().slice(0, -1).replace(/0+$/, '').replace(/\.$/, '');
  const pad = (n: number) => String(n).padStart(2, '0');
  return local + (offset ? (offset > 0 ? '+' : '-') + pad(Math.floor(Math.abs(offset) / 60)) + ':' + pad(Math.abs(offset) % 60) : 'Z');
}

export async function edtHistory(changes: boolean, args: Args, ctx: ToolExecutionContext, project: string | undefined, store: LocalHistoryStore) {
  const { project_name, file_path } = args;
  if (typeof project_name !== 'string' || !project_name.trim()) throw Error('`project_name` is required.');
  if (typeof file_path !== 'string' || !file_path.trim()) throw Error('`file_path` is required.');
  if (!ctx.workspaceRoot || project !== project_name) throw Error(`The project "${project_name}" does not exist.`);
  const file = await edtPath(ctx.workspaceRoot, file_path);
  const stat = await fs.stat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
  });
  if (!stat?.isFile()) throw Error(`The file "${file_path}" does not exist within the IDE project context. The file may exist outside the project directory, but IDE tools can only access files within the current project scope.`);
  const live = await source(file);
  const saved = store.getRevisions(file);
  const limit = Number.isInteger(args.max_entries) ? Number(args.max_entries) : 20;
  const current = { id: 'current', content: live.text, timestamp: Math.trunc(stat.mtimeMs), location: file, dirty: !!live.unsaved };
  const revisions = saved.slice(0, limit > 0 ? limit - 1 : undefined).map(({ timestamp, content }) => {
    const id = path.basename(file) + '_' + historyTime(timestamp).slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    return { id, timestamp, content, location: 'local_history:' + id, dirty: false };
  });
  const all = [current, ...revisions];
  if (!changes) return {
    has_more: all.length === limit, current_is_dirty: current.dirty,
    differs_from_latest: saved.length ? current.content !== saved[0].content : undefined,
    entries: all.map((r, index) => ({
      index, revision_id: r.id, timestamp: r.timestamp, formatted_time: historyTime(r.timestamp),
      file_size: Buffer.byteLength(r.content), location: r.location, is_current: index === 0,
      is_dirty: r.dirty, is_oldest: index === all.length - 1,
    })),
  };

  const str = (v: unknown) => typeof v === 'string' && v.trim() ? v : '';
  const pair = ['from_', 'to_'].some(k => str(args[k + 'revision_id']) || str(args[k + 'history_location']) || args[k + 'index'] != null);
  const defaultDiff = !pair && !str(args.revision_id) && !str(args.history_location);
  const fail = (msg: string): never => { throw Error('Failed to get local changes: ' + msg); };
  function resolve(prefix: string) {
    const location = str(args[prefix + 'history_location']);
    const index = prefix ? args[prefix + 'index'] : undefined;
    let id = str(args[prefix + 'revision_id']);
    if (location) {
      // A history selector is not permission to open an arbitrary file.
      if (location === file) return current;
      if (!location.startsWith('local_history:')) return fail('Invalid local history location.');
      id = location.slice('local_history:'.length) || id;
    } else if (index != null) {
      return all[Number(index)] ?? fail(`Local history entry with index "${index}" was not found.`);
    } else {
      if (!id || id.toLowerCase() === 'current') return current;
      if (/^(latest|previous|oldest)$/i.test(id)) {
        return revisions.at(id.toLowerCase() === 'oldest' ? -1 : 0) ?? fail('No local history entries available.');
      }
    }
    if (!id) return fail('Revision id is required to resolve history state.');
    return revisions.find(r => r.id === id) ?? fail(`Local history entry "${id}" was not found.`);
  }
  const from = defaultDiff ? revisions[0] ?? current : resolve(pair ? 'from_' : '');
  const to = pair ? resolve('to_') : current;
  const context_lines = Number.isInteger(args.context_lines) && Number(args.context_lines) > 0 ? Number(args.context_lines) : 3;
  ctx.signal?.throwIfAborted();
  const diff_text = from.content === to.content ? '' : computeUnifiedLineDiff(from.content, to.content, context_lines, file_path).diffText;
  return {
    project_name, file_path, from_revision_id: from.id, from_history_location: from.location,
    to_revision_id: to.id, to_history_location: to.location, context_lines, has_changes: !!diff_text,
    current_is_dirty: from.dirty || to.dirty,
    note: defaultDiff && !revisions.length ? 'The file has no local history yet, so there is nothing to compare the current content with.' : undefined,
    diff_text,
  };
}
