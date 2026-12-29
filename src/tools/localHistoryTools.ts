import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { resolveWorkspacePath } from './pathSafety';
import { RegisteredTool } from './registry';

export interface LocalHistoryRevision {
  id: string;
  timestamp: number;
  sha256: string;
  content: string;
  lineCount: number;
}

function normKey(fullPath: string): string {
  const resolved = path.resolve(fullPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function hashText(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

/**
 * Computes a compact unified diff with 1-based line numbers for changed lines (`+` side).
 * Uses an LCS-based diff capped for very large files so it remains fast and deterministic.
 */
export function computeUnifiedLineDiff(
  oldText: string,
  newText: string,
  contextLines = 3,
  edtFilePath?: string,
): { hasChanges: boolean; diffText: string; changedNewLines: number[] } {
  const lines = (text: string) => edtFilePath
    ? text.replace(/\r\n?/g, '\n').match(/[^\n]+\n?|\n/g) ?? []
    : text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
  const a = lines(oldText);
  const b = lines(newText);

  // Trim common prefix and suffix first (fast path for large BSL modules)
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  if (prefix + suffix === a.length && prefix + suffix === b.length) {
    return { hasChanges: false, diffText: '', changedNewLines: [] };
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  type Op = { type: 'eq' | 'del' | 'add'; oldLine?: number; newLine?: number; text: string };
  const ops: Op[] = [];

  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'eq', oldLine: i + 1, newLine: i + 1, text: a[i] });
  }

  // Use DP LCS when middle slice is reasonable; fallback to replacement block for massive edits
  if (aMid.length * bMid.length <= 250_000) {
    const m = aMid.length;
    const n = bMid.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (aMid[i] === bMid[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        ops.push({
          type: 'eq',
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
          text: aMid[i],
        });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'del', oldLine: prefix + i + 1, text: aMid[i] });
        i++;
      } else {
        ops.push({ type: 'add', newLine: prefix + j + 1, text: bMid[j] });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: 'del', oldLine: prefix + i + 1, text: aMid[i] });
      i++;
    }
    while (j < n) {
      ops.push({ type: 'add', newLine: prefix + j + 1, text: bMid[j] });
      j++;
    }
  } else {
    for (let i = 0; i < aMid.length; i++) {
      ops.push({ type: 'del', oldLine: prefix + i + 1, text: aMid[i] });
    }
    for (let j = 0; j < bMid.length; j++) {
      ops.push({ type: 'add', newLine: prefix + j + 1, text: bMid[j] });
    }
  }

  for (let i = 0; i < suffix; i++) {
    const oldIdx = a.length - suffix + i;
    const newIdx = b.length - suffix + i;
    ops.push({ type: 'eq', oldLine: oldIdx + 1, newLine: newIdx + 1, text: b[newIdx] });
  }

  const changedNewLines: number[] = [];
  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type !== 'eq') {
      changedIndices.push(idx);
      if (ops[idx].type === 'add' && ops[idx].newLine !== undefined) {
        changedNewLines.push(ops[idx].newLine!);
      }
    }
  }

  if (changedIndices.length === 0) {
    return { hasChanges: false, diffText: '', changedNewLines: [] };
  }

  // Group into hunks with contextLines
  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const last = hunks[hunks.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const outLines: string[] = [];
  if (edtFilePath) {
    const file = edtFilePath.replace(/\\/g, '/');
    outLines.push(`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`);
  }
  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end + 1);
    const firstOld = slice.find((o) => o.oldLine !== undefined)?.oldLine ?? 1;
    const firstNew = slice.find((o) => o.newLine !== undefined)?.newLine ?? 1;
    if (edtFilePath) {
      const range = (start: number, count: number) => count === 1 ? String(start) : `${count ? start : start - 1},${count}`;
      const before = range(firstOld, slice.filter(op => op.type !== 'add').length);
      const after = range(firstNew, slice.filter(op => op.type !== 'del').length);
      outLines.push(`@@ -${before} +${after} @@`);
      for (const op of slice) {
        outLines.push(({ eq: ' ', add: '+', del: '-' })[op.type] + op.text.replace(/\n$/, ''));
        if (!op.text.endsWith('\n')) outLines.push('\\ No newline at end of file');
      }
      continue;
    }
    outLines.push(`@@ -${firstOld} +${firstNew} @@`);
    for (const op of slice) {
      if (op.type === 'eq') {
        outLines.push(`  ${op.newLine}: ${op.text}`);
      } else if (op.type === 'del') {
        outLines.push(`- ${op.oldLine}: ${op.text}`);
      } else {
        outLines.push(`+ ${op.newLine}: ${op.text}`);
      }
    }
  }

  return {
    hasChanges: true,
    diffText: outLines.join('\n') + (edtFilePath ? '\n' : ''),
    changedNewLines,
  };
}

/**
 * Lightweight session-scoped local history store (analog of Eclipse Local History in 1C:EDT).
 * Works in projects with or without Git.
 */
export class LocalHistoryStore {
  private readonly history = new Map<string, LocalHistoryRevision[]>();
  private readonly maxPerFile: number;
  private counter = 0;

  constructor(maxPerFile = 20) {
    this.maxPerFile = Math.max(2, maxPerFile);
  }

  public recordSnapshot(fullPath: string, content: string, keepRevisionId?: string): LocalHistoryRevision {
    const key = normKey(fullPath);
    const list = this.history.get(key) ?? [];
    const digest = hashText(content);
    const last = list[list.length - 1];
    if (last && last.sha256 === digest) {
      return last;
    }

    this.counter += 1;
    const rev: LocalHistoryRevision = {
      id: `rev-${this.counter}-${digest.slice(0, 6)}`,
      timestamp: Date.now(),
      sha256: digest,
      content,
      lineCount: content.split(/\r?\n/).length,
    };
    list.push(rev);
    if (list.length > this.maxPerFile) {
      // A burst of saves can outlast the history window. Keep the outstanding review's base.
      list.splice(list[0].id === keepRevisionId ? 1 : 0, 1);
    }
    this.history.set(key, list);
    return rev;
  }

  public getRevisions(fullPath: string): LocalHistoryRevision[] {
    return [...(this.history.get(normKey(fullPath)) ?? [])].reverse();
  }

  public getRevision(fullPath: string, revisionId?: string): LocalHistoryRevision | undefined {
    const list = this.history.get(normKey(fullPath)) ?? [];
    if (list.length === 0) {
      return undefined;
    }
    if (!revisionId || revisionId === 'latest') {
      return list[list.length - 1];
    }
    if (revisionId === 'previous') {
      return list.length >= 2 ? list[list.length - 2] : list[0];
    }
    return list.find((r) => r.id === revisionId);
  }
}

export interface LocalHistoryTool extends RegisteredTool {
  readonly history: LocalHistoryStore;
}

export function createLocalHistoryTools(
  store: LocalHistoryStore,
  readLiveContent?: (fullPath: string) => Promise<string>,
): LocalHistoryTool[] {
  const getCurrent = async (fullPath: string): Promise<string> => {
    if (readLiveContent) {
      return readLiveContent(fullPath);
    }
    return fs.readFile(fullPath, 'utf8');
  };

  const localHistoryTool: LocalHistoryTool = {
    history: store,
    readOnly: true,
    definition: {
      name: 'local_history',
      description:
        'Возвращает список локальных ревизий (снапшотов) файла в текущей сессии VS Code (работает и без Git).',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Относительный путь к файлу от корня рабочего пространства',
          },
        },
        required: ['path'],
      },
    },
    execute: async (args, ctx) => {
      if (!ctx.workspaceRoot) {
        return { status: 'error', content: 'Рабочее пространство не открыто.' };
      }
      const relPath = String(args.path ?? '');
      const fullPath = resolveWorkspacePath(ctx.workspaceRoot, relPath);
      const revisions = store.getRevisions(fullPath);
      if (revisions.length === 0) {
        return {
          status: 'ok',
          content: `Локальная история для ${relPath} пока пуста (новый или несохранённый в этой сессии файл).`,
        };
      }
      const lines = revisions.map(
        (r, i) =>
          `${i === 0 ? '* ' : '  '}${r.id} | ${new Date(r.timestamp).toLocaleTimeString('ru-RU')} | строк: ${r.lineCount} | sha: ${r.sha256}`,
      );
      return {
        status: 'ok',
        content: `Локальная история ${relPath} (от новых к старым):\n${lines.join('\n')}`,
      };
    },
  };

  const localChangesTool: LocalHistoryTool = {
    history: store,
    readOnly: true,
    definition: {
      name: 'local_changes',
      description:
        'Возвращает построчный diff между указанной ревизией локальной истории (или latest/previous) и текущим содержимым файла.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Относительный путь к файлу',
          },
          from_revision_id: {
            type: 'string',
            description: 'ID ревизии локальной истории, либо "latest" / "previous" (по умолчанию "latest")',
          },
        },
        required: ['path'],
      },
    },
    execute: async (args, ctx) => {
      if (!ctx.workspaceRoot) {
        return { status: 'error', content: 'Рабочее пространство не открыто.' };
      }
      const relPath = String(args.path ?? '');
      const fromRev = typeof args.from_revision_id === 'string' ? args.from_revision_id : 'latest';
      const fullPath = resolveWorkspacePath(ctx.workspaceRoot, relPath);

      const currentText = await getCurrent(fullPath);
      const base = store.getRevision(fullPath, fromRev);
      if (!base) {
        const totalLines = currentText.split(/\r?\n/).length;
        return {
          status: 'ok',
          content: `Базовая ревизия для ${relPath} отсутствует — считаем файл новым (${totalLines} строк). Используйте read_file для просмотра.`,
        };
      }

      const diff = computeUnifiedLineDiff(base.content, currentText);
      if (!diff.hasChanges) {
        return {
          status: 'ok',
          content: `Изменений между ${base.id} и текущим состоянием ${relPath} нет.`,
        };
      }
      return {
        status: 'ok',
        content: `Diff ${relPath} (${base.id} -> current), изменённых строк (+): ${diff.changedNewLines.length}:\n${diff.diffText}`,
      };
    },
  };

  return [localHistoryTool, localChangesTool];
}
