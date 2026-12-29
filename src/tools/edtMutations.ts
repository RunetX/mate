import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ToolContent } from '../api/types';
import { edtPath } from './edtWorkspace';
import { replaceContent } from './contentReplacer';
import type { RegisteredTool, ToolExecutionContext, ToolExecutionMeta } from './registry';

type Args = Record<string, unknown>;

// WriteRefusals in EDT remembers refused overwrites across turns. The key
// contains the dialog identity and the normalized, already validated path.
export class WriteRefusals {
  private readonly entries = new Map<string, number>();

  clear() { this.entries.clear(); }

  forDialog(id: string, file: string) {
    const key = id + '\n' + file.toLowerCase();
    const touch = (at: number) => {
      this.entries.delete(key);
      this.entries.set(key, at);
      if (this.entries.size > 500) this.entries.delete(this.entries.keys().next().value!);
    };
    return {
      refused: () => touch(performance.now()),
      clear: () => this.entries.delete(key),
      checkDelete: (instruction: string, display: string) => {
        const at = this.entries.get(key);
        if (at === undefined) return;
        if (performance.now() - at > 30 * 60 * 1000) {
          this.entries.delete(key);
          return;
        }
        touch(at);
        const explicit = /(?<![\p{L}\p{N}\p{M}_])(?:удал(?:и|ить|яй|ите)(?![\p{L}\p{N}\p{M}_])|(?:delete|remove)\s+(?:(?:the|this)\s+)?file)/iu;
        if (explicit.test(instruction)) return;
        throw Error('The file "' + display + '" was not deleted: \x60Write\x60 refused to overwrite it in this conversation, ' +
          'and deleting it to write it anew would lose the same content that refusal protects. Change only the needed fragments ' +
          'with \x60Edit\x60, use "overwrite": true only if the user asked to replace the whole file, or ask the user.');
      },
    };
  }
}

type Mutation = NonNullable<ToolExecutionMeta['mutation']>;
const noMatch = 'Original content not found in file. Verify the `old_content`.';

function prefixed(text: string) {
  let expected: number | undefined;
  for (const line of text.split(/\r\n?|\n/)) {
    if (!line) continue;
    if (line[7] !== ':' || !/^ *\d+$/.test(line.slice(0, 7))) return false;
    const number = Number(line.slice(0, 7));
    if (expected !== undefined && expected !== number) return false;
    expected = number + 1;
  }
  return expected !== undefined;
}

const unprefix = (text: string) => prefixed(text) ? text.replace(/^[ \d]{7}:/gm, '') : text;
const normalize = (text: string) => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

export function writeText(args: Args) {
  if (typeof args.content !== 'string') throw Error('`content` is required.');
  if (prefixed(args.content)) throw Error('`content` starts every line with a `Read` line-number prefix (like `      1:`). The prefix is not part of the file: strip it from every line and call `Write` again.');
  const endings = String(args.line_endings ?? '').trim().toUpperCase();
  const eol = new Map([['CRLF', '\r\n'], ['LF', '\n'], ['CR', '\r']]).get(endings);
  if (endings && !eol) throw Error('Unsupported `line_endings`: "' + args.line_endings + '". Use LF, CRLF or CR, or omit it to write `content` as is.');
  if (String(args.charset_name ?? '').trim() && !/^utf-?8$/i.test(String(args.charset_name))) {
    throw Error('Unsupported charset: "' + args.charset_name + '"');
  }
  return eol ? args.content.replace(/\r\n?|\n/g, eol) : args.content;
}

function editText(args: Args) {
  if (typeof args.old_content !== 'string') throw Error('`old_content` is required and cannot be null.');
  if (typeof args.new_content !== 'string') throw Error('`new_content` is required.');
  if (prefixed(args.new_content) && !prefixed(args.old_content)) {
    throw Error('`new_content` starts every line with a `Read` line-number prefix (like `      1:`). The prefix is not part of the file: strip it and retry.');
  }
  const before = unprefix(args.old_content), after = unprefix(args.new_content);
  if (args.occurrence != null && (!Number.isSafeInteger(args.occurrence) || Number(args.occurrence) < 1 || args.replace_all || !before)) {
    throw Error('`occurrence` requires non-empty `old_content`, must be a positive one-based index and cannot be combined with `replace_all=true`.');
  }
  if (args.replace_all && !before) throw Error('`old_content` is empty: `replace_all` needs a fragment to look for. Pass the exact text to replace.');
  return { before, after };
}

export function mutationLocation(text: string, offset: number, length: number) {
  const end = offset + length;
  const firstLine = text.slice(0, offset).split('\n').length;
  const lastLine = firstLine + text.slice(offset, end).split('\n').length - 1;
  const column = (at: number) => at ? at - text.lastIndexOf('\n', at - 1) : 1;
  return { firstLine, lastLine, startColumn: column(offset), endColumn: column(end) };
}

function prepareEdit(args: Args, original: string, before: string, after: string) {
  const text = normalize(original), fragment = normalize(before);
  if (!before && text) {
    throw Error('`old_content` is empty, but the file "' + args.path + '" is not. An empty `old_content` only fills an empty file. To insert text, set `old_content` to the existing text next to the insertion point and repeat it in `new_content` together with the new text.');
  }
  if (text.trim() === fragment.trim() && text.split('\n').filter(s => s.trim()).length >= 3) {
    throw Error('`old_content` is the entire content of "' + args.path + '": that replaces the whole file, which is an overwrite, not an edit. If the user explicitly asked to replace this file\'s content, use `Write` with "overwrite": true. Otherwise put into `old_content` only the fragment that changes.');
  }
  let offset = text.indexOf(fragment);
  if (args.occurrence != null) {
    if (!fragment) throw Error(noMatch);
    for (let i = 1; offset >= 0 && i < Number(args.occurrence); i++) offset = text.indexOf(fragment, offset + fragment.length);
    if (offset < 0) throw Error(noMatch);
    return { edit: { old_text: original, new_text: text.slice(0, offset) + normalize(after) + text.slice(offset + fragment.length) },
      position: mutationLocation(text, offset, fragment.length) };
  }
  return { edit: { old_text: before, new_text: after, replace_all: args.replace_all === true },
    position: offset < 0 ? undefined : mutationLocation(text, offset, fragment.length) };
}

// Only translate replacement errors. Preserve messages from the workspace guard, preview or rollback.
function editFailure(message: string, original: string, { error, matches, notFound }: ReturnType<typeof replaceContent>) {
  if (error !== message) return message;
  if (notFound) return noMatch;
  if (!matches?.length) return message;
  const text = normalize(original);
  const lines = ['Multiple matches found for `old_content`: ' + matches.length + '.', 'Match locations:'];
  for (const [index, m] of matches.slice(0, 20).entries()) {
    const p = mutationLocation(text, m.offset, m.length);
    lines.push('- occurrence ' + (index + 1) + ': line ' + p.firstLine + ', column ' + p.startColumn +
      (p.firstLine === p.lastLine ? '' : ' through line ' + p.lastLine + ', column ' + p.endColumn));
  }
  if (matches.length > 20) lines.push('- ... and ' + (matches.length - 20) + ' more');
  lines.push('Retry with `occurrence` set to the numbered exact match you want, or change `old_content` to a unique fragment with more surrounding lines (minimum 3).');
  return lines.join('\n');
}

// Share the text and location checks with the private plan. No path lookup or file I/O.
export function editDraftText(args: Args, original: string) {
  const { before, after } = editText(args);
  const { position } = prepareEdit(args, original, before, after);
  if (!position) throw Error(noMatch);
  const change = replaceContent(original, before, after);
  if (!change.ok) throw Error(editFailure(change.error!, original, change));
  return { content: change.newContent, position };
}

export function refusedOverwrite(file: string) {
  return Error('The file "' + file + '" already exists and is not empty. Only if the user explicitly asked to replace this existing file\'s whole content, call `Write` again with "overwrite": true. Otherwise tell the user the file exists, or, if the task is to change it, change only the needed fragments with `Edit`; do not replace the whole file through `Edit`.');
}

// All writes go through the same self-confirming tools, including their read-only checks and rollback stack.
export async function edtMutation(name: string, args: Args, ctx: ToolExecutionContext, tool: RegisteredTool,
  dialog?: { refusal: (file: string) => ReturnType<WriteRefusals['forDialog']>; instruction: string }) {
  if (typeof args.path !== 'string' || !args.path.trim()) throw Error('`path` is required.');
  if (!ctx.workspaceRoot) throw Error('Нет выбранного проекта.');
  const file = await edtPath(ctx.workspaceRoot, args.path);
  const protection = dialog?.refusal(file);
  const relative = path.relative(ctx.workspaceRoot, file);
  const display = relative.replace(/\\/g, '/');
  const content = name === 'Write' ? writeText(args) : undefined;
  const parts = name === 'Edit' ? editText(args) : undefined;
  const stat = await fs.stat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
  });
  if (stat && !stat.isFile()) throw Error('Ожидается файл.');
  if (stat && stat.nlink > 1) throw Error('Файл имеет несколько ссылок.');
  if (content !== undefined) {
    if (stat?.size && args.overwrite !== true) {
      protection?.refused();
      throw refusedOverwrite(args.path);
    }
    const result = await tool.execute({ path: relative, content }, {
      ...ctx, validateWrite: async (target, expected) => {
        if (expected && args.overwrite !== true) throw Error('Файл изменён с момента подготовки правки.');
        await ctx.validateWrite?.(target, expected);
      },
    });
    if (result.status !== 'ok') return result;
    protection?.clear();
    return { ...result, content: (stat?.size ? 'File overwritten: "' : 'File written: "') + args.path + '".\n' };
  }
  if (!stat) throw Error('The file "' + args.path + '" does not exist.');
  if (name === 'Delete' && dialog) protection?.checkDelete(dialog.instruction, String(args.path));
  const original = await fs.readFile(file, 'utf8');
  const prepared = parts && prepareEdit(args, original, parts.before, parts.after);
  const result = await tool.execute({ path: relative, ...prepared?.edit }, {
    ...ctx, validateWrite: async (target, expected) => {
      if (expected !== original) throw Error('Файл изменён с момента подготовки правки.');
      await ctx.validateWrite?.(target, expected);
    },
  });
  if (result.status !== 'ok') {
    if (parts && result.status === 'error') {
      result.content = editFailure(result.content, original, replaceContent(original, parts.before, parts.after));
    }
    return result;
  }
  if (name === 'Delete') protection?.clear();
  const mutation: Mutation | undefined = parts ? prepared?.position : { removedLines: original ? original.split(/\r?\n/).length : 0 };
  return { ...result, content: (parts ? 'File updated: "' : 'File deleted: "') + display + '".',
    meta: { ...result.meta, mutation } };
}

function html(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function summary(name: string, id: string, args: Args, meta: ToolExecutionMeta | undefined, ru: boolean) {
  const target = String(args.path);
  const href = html(target.replace(/\\/g, '/').replace(/:/g, '%3A'));
  const range = meta?.mutation;
  const first = range?.firstLine ?? meta?.startLine ?? 1;
  const last = range?.lastLine ?? meta?.endLine ?? first;
  const line = first === last ? String(first) : first + '-' + last;
  const coords = name === 'Edit' ? ':' + [first, range?.startColumn ?? 1, last, range?.endColumn ?? 1].join(':') : '';
  const label = html(path.basename(target)) + (coords ? ' ' + line : '');
  const link = '<a href="edt-file://' + href + coords + '" title="' + html(target) + '">' + label + '</a>';
  const count = (sign: string, n: number) => '<span style="color: ' + (sign === '+' ? 'green' : 'red') +
    '; font-weight: bold">' + sign + n + '</span>';
  if (name === 'Delete') {
    return link + (ru ? ' удалено' : ' deleted') + (range?.removedLines ? ' ' + count('-', range.removedLines) : '');
  }

  const write = name === 'Write';
  const changes = write ? { before: '', after: writeText(args) } : editText(args);
  const before = changes.before ? changes.before.split(/\r?\n/) : [];
  const after = changes.after || write ? changes.after.split(/\r?\n/) : [];
  let start = 0, end = 0;
  while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++;
  while (end < Math.min(before.length, after.length) - start && before.at(-end - 1) === after.at(-end - 1)) end++;
  const added = after.length - start - end, removed = before.length - start - end;
  const counts = [added && count('+', added), removed && count('-', removed)].filter(Boolean).join(' ');
  const action = write ? (ru ? ' записано ' : ' written ') : (ru ? ' изменено ' : ' modified ');
  const rows: string[] = [];
  const row = (number: number, text: string, sign = '') => {
    const color = sign === '+' ? 'green' : 'red';
    const value = sign ? '<span style="color: ' + color + '">' + sign + html(text) + '</span>' : ' ' + html(text);
    rows.push(' <a href="edt-file://' + href + ':' + number + ':1">' + number + '</a> ' + value);
  };
  for (let i = 0; i < start; i++) row(first + i, after[i]);
  for (let i = start; i < before.length - end; i++) row(first + i, before[i], '-');
  for (let i = start; i < after.length - end; i++) row(first + i, after[i], '+');
  for (let i = after.length - end; i < after.length; i++) row(first + i, after[i]);
  const diff = ru ? 'Открыть сравнение' : 'Open comparison';
  return link + action + counts + '\n\n' +
    '<pre style="background: var(--code-bg); padding: 6px 8px; border-radius: 2px; color: var(--text-color); white-space: pre; overflow: auto;"><code>' +
    rows.join('\n') + '\n</code></pre>' +
    (write ? '' : '\n\n<a href="edt-diff://' + html(id) + '" title="' + diff + '">' + diff + '</a>');
}

export function edtMutationResult(name: string, result: ToolContent, raw: string, durationMs: number,
  ru: boolean, meta?: ToolExecutionMeta): ToolContent {
  const error = result.status === 'error';
  const details: Record<string, unknown> = { auto_call: error, duration_ms: durationMs };
  if (error) {
    if (/^(?:The file "|`content` starts every line)/.test(result.content ?? '')) {
      details.response_markdown = result.content;
    } else {
      details.hide_after = true;
      details.response_markdown = ru ? 'Попробуем другой способ ...' : "Let's try another way ...";
    }
  } else if (result.status === 'ok') {
    details.response_markdown = summary(name, result.tool_call_id, JSON.parse(raw), meta, ru);
  }
  return { ...result, role: 'tool', durationMs, details };
}
