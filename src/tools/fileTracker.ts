import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { privateFile } from '../project/model';
import { isContainer } from '../unwrapper/engine';

function normalizePathKey(fullPath: string): string {
  const resolved = path.resolve(fullPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export interface FileSnapshot {
  sha256: string;
  mtimeMs: number;
  recordedAt: number;
}

/**
 * Tracks files read or written by the agent to detect external modifications before applying edits
 * (modeled after 1C:EDT's `FileModificationTracker`).
 */
export class FileModificationTracker {
  private readonly snapshots = new Map<string, FileSnapshot>();

  public async recordRead(fullPath: string, content: string, mtimeMs?: number): Promise<void> {
    let actualMtime = mtimeMs;
    if (actualMtime === undefined) {
      try {
        const stat = await fs.stat(fullPath);
        actualMtime = stat.mtimeMs;
      } catch {
        actualMtime = Date.now();
      }
    }
    this.snapshots.set(normalizePathKey(fullPath), {
      sha256: sha256(content),
      mtimeMs: actualMtime,
      recordedAt: Date.now(),
    });
  }

  public async recordWrite(fullPath: string, content: string): Promise<void> {
    await this.recordRead(fullPath, content);
  }

  public forget(fullPath: string): void {
    this.snapshots.delete(normalizePathKey(fullPath));
  }

  public hasSnapshot(fullPath: string): boolean {
    return this.snapshots.has(normalizePathKey(fullPath));
  }

  /**
   * Verifies that the file has not changed externally since the last recorded read/write.
   * Files never tracked via `read_file` are allowed so user-attached context still works.
   */
  public checkNotModifiedExternally(
    fullPath: string,
    currentContent: string,
  ): { ok: true } | { ok: false; reason: string } {
    const snap = this.snapshots.get(normalizePathKey(fullPath));
    if (!snap) {
      return { ok: true };
    }
    const currentHash = sha256(currentContent);
    if (currentHash !== snap.sha256) {
      return {
        ok: false,
        reason:
          'Файл был изменён извне после последнего чтения агентом. Вызовите read_file для получения актуального содержимого перед повторной правкой.',
      };
    }
    return { ok: true };
  }
}

export type RollbackOperation = 'edit' | 'create' | 'delete';

export interface RollbackEntry {
  id: string;
  fullPath: string;
  relativePath: string;
  operation: RollbackOperation;
  description: string;
  existedBefore: boolean;
  previousContent?: string;
  newContent?: string;
  appliedAt: number;
  rolledBack?: boolean;
  validateRollback?: () => Promise<void>;
}

/**
 * In-memory rollback stack for agent file mutations (modeled after 1C:EDT's `EditRollback` + `DiffPreviewStore`).
 */
export class EditRollbackStack {
  private readonly entries: RollbackEntry[] = [];
  private readonly byId = new Map<string, RollbackEntry>();
  private readonly maxEntries: number;

  constructor(maxEntries = 50) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  public push(entry: Omit<RollbackEntry, 'id' | 'appliedAt'>): RollbackEntry {
    const fullEntry: RollbackEntry = {
      ...entry,
      id: crypto.randomUUID(),
      appliedAt: Date.now(),
      rolledBack: false,
    };
    this.entries.push(fullEntry);
    this.byId.set(fullEntry.id, fullEntry);
    if (this.entries.length > this.maxEntries) {
      const dropped = this.entries.shift();
      if (dropped) {
        this.byId.delete(dropped.id);
      }
    }
    return fullEntry;
  }

  public getById(id: string): RollbackEntry | undefined {
    return this.byId.get(id);
  }

  public peek(): RollbackEntry | undefined {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (!this.entries[i].rolledBack) {
        return this.entries[i];
      }
    }
    return undefined;
  }

  public get size(): number {
    return this.entries.filter((e) => !e.rolledBack).length;
  }

  public list(): RollbackEntry[] {
    return this.entries.filter((e) => !e.rolledBack).reverse();
  }

  private async applyRollback(
    entry: RollbackEntry,
    tracker?: FileModificationTracker,
  ): Promise<{ ok: boolean; entry: RollbackEntry; message: string }> {
    try {
      await entry.validateRollback?.();
      if (!entry.existedBefore) {
        try {
          await fs.unlink(entry.fullPath);
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            throw err;
          }
        }
        tracker?.forget(entry.fullPath);
        entry.rolledBack = true;
        return {
          ok: true,
          entry,
          message: `Откат выполнен: удалён созданный файл ${entry.relativePath}.`,
        };
      }

      const contentToRestore = entry.previousContent ?? '';
      await fs.mkdir(path.dirname(entry.fullPath), { recursive: true });
      await fs.writeFile(entry.fullPath, contentToRestore, 'utf8');
      await tracker?.recordWrite(entry.fullPath, contentToRestore);
      entry.rolledBack = true;
      return {
        ok: true,
        entry,
        message: `Откат выполнен: восстановлено прежнее содержимое ${entry.relativePath} (${entry.description}).`,
      };
    } catch (err) {
      return {
        ok: false,
        entry,
        message: `Не удалось откатить ${entry.relativePath}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  public async rollbackById(
    id: string,
    tracker?: FileModificationTracker,
  ): Promise<{ ok: boolean; entry?: RollbackEntry; message: string }> {
    const entry = this.byId.get(id);
    if (!entry) {
      return { ok: false, message: 'Запись об этой правке не найдена в текущей сессии.' };
    }
    if (entry.rolledBack) {
      return { ok: false, entry, message: `Правка для ${entry.relativePath} уже была откачена.` };
    }
    return this.applyRollback(entry, tracker);
  }

  public async rollbackLast(
    tracker?: FileModificationTracker,
  ): Promise<{ ok: boolean; entry?: RollbackEntry; message: string }> {
    const entry = this.peek();
    if (!entry) {
      return { ok: false, message: 'Нет применённых AI-правок для отката.' };
    }
    return this.applyRollback(entry, tracker);
  }
}

function globPatternToRegex(pattern: string): RegExp {
  const normalized = pattern.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  let regexStr = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        // Handle `**/` or trailing `**`
        if (normalized[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 2;
        } else {
          regexStr += '.*';
          i += 1;
        }
      } else {
        regexStr += '[^/]*';
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }
  // Allow directory prefix matching (e.g. "src/БСП" matches "src/БСП/Module.bsl")
  regexStr += '(?:/.*)?$';
  return new RegExp(regexStr, 'i');
}

/**
 * Prevents AI write/edit/delete operations on configured read-only paths
 * (modeled after 1C:EDT's `ReadOnlyProjectGuard`).
 */
export class ReadOnlyPathGuard {
  private readonly getPatterns: () => string[];

  constructor(patternsOrGetter: string[] | (() => string[])) {
    this.getPatterns =
      typeof patternsOrGetter === 'function' ? patternsOrGetter : () => patternsOrGetter;
  }

  public matchReadOnlyRule(workspaceRoot: string, fullPath: string): string | undefined {
    const patterns = this.getPatterns();
    if (!patterns || patterns.length === 0) {
      return undefined;
    }
    const rel = path.relative(path.resolve(workspaceRoot), path.resolve(fullPath)).replace(/\\/g, '/');
    for (const rawPattern of patterns) {
      const trimmed = rawPattern.trim();
      if (!trimmed) {
        continue;
      }
      const regex = globPatternToRegex(trimmed);
      if (regex.test(rel)) {
        return trimmed;
      }
    }
    return undefined;
  }

  public assertWritable(workspaceRoot: string, fullPath: string): void {
    if (isContainer(fullPath)) {
      throw new Error('Текстовые правки двоичных контейнеров запрещены. Выгрузите XML через «Кент · Развертка».');
    }
    this.assertPathAllowed(workspaceRoot, fullPath);
  }

  public assertPathAllowed(workspaceRoot: string, fullPath: string): void {
    if (privateFile(path.relative(workspaceRoot,fullPath))) throw new Error('Служебные файлы Кента и информационные базы защищены от прямых правок.');
    const rule = this.matchReadOnlyRule(workspaceRoot, fullPath);
    if (rule) {
      const rel = path.relative(path.resolve(workspaceRoot), path.resolve(fullPath)).replace(/\\/g, '/');
      throw new Error(
        `Запись в файл "${rel}" запрещена правилом read-only "${rule}" (настройка mate1c.readOnlyPaths).`,
      );
    }
  }
}
