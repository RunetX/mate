import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { resolveWorkspacePath } from '../tools/pathSafety';
import { RegisteredTool } from '../tools/registry';

export const AI_MARKER_SOURCE = '1С:Напарник AI';
const MAX_MARKERS_PER_FILE = 32;

export type AiMarkerSeverity = 'error' | 'warning' | 'info';

export interface AiMarkerRecord {
  id: string;
  fullPath: string;
  relativePath: string;
  line: number; // 1-based
  severity: AiMarkerSeverity;
  message: string;
  details?: string;
  actionPrompt?: string;
}

function normKey(fullPath: string): string {
  const resolved = path.resolve(fullPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function toVsSeverity(sev: AiMarkerSeverity): vscode.DiagnosticSeverity {
  switch (sev) {
    case 'error':
      return vscode.DiagnosticSeverity.Error;
    case 'warning':
      return vscode.DiagnosticSeverity.Warning;
    default:
      return vscode.DiagnosticSeverity.Information;
  }
}

function parseSeverity(raw: unknown): AiMarkerSeverity {
  const s = String(raw ?? 'warning').toLowerCase();
  if (s === 'error' || s === 'critical' || s === 'blocker') {
    return 'error';
  }
  if (s === 'info' || s === 'information' || s === 'hint') {
    return 'info';
  }
  return 'warning';
}

/**
 * Manages AI code review markers rendered in VS Code Problems view via a dedicated DiagnosticCollection
 * (analog of 1C:EDT's `SetMarkersMcpTool` / `GetMarkersMcpTool` / `DeleteMarkersMcpTool`).
 */
export class AiMarkersManager implements vscode.Disposable {
  private readonly collection: vscode.DiagnosticCollection;
  private readonly byFile = new Map<string, AiMarkerRecord[]>();

  constructor() {
    this.collection = vscode.languages.createDiagnosticCollection('1c-naparnik-ai');
  }

  public dispose(): void {
    this.collection.dispose();
    this.byFile.clear();
  }

  public getMarkers(fullPath?: string): AiMarkerRecord[] {
    if (fullPath) {
      return [...(this.byFile.get(normKey(fullPath)) ?? [])];
    }
    const all: AiMarkerRecord[] = [];
    for (const list of this.byFile.values()) {
      all.push(...list);
    }
    return all;
  }

  public findMarkerForDiagnostic(
    uri: vscode.Uri,
    diagnostic: vscode.Diagnostic,
  ): AiMarkerRecord | undefined {
    if (diagnostic.source !== AI_MARKER_SOURCE) {
      return undefined;
    }
    const code = typeof diagnostic.code === 'string' ? diagnostic.code : undefined;
    const list = this.byFile.get(normKey(uri.fsPath)) ?? [];
    if (code) {
      const byId = list.find((m) => m.id === code);
      if (byId) {
        return byId;
      }
    }
    const line1 = diagnostic.range.start.line + 1;
    return list.find((m) => m.line === line1 && m.message === diagnostic.message);
  }

  public addMarkers(
    fullPath: string,
    relativePath: string,
    incoming: Array<{
      line: number;
      severity: AiMarkerSeverity;
      message: string;
      details?: string;
      actionPrompt?: string;
    }>,
  ): AiMarkerRecord[] {
    const key = normKey(fullPath);
    const existing = this.byFile.get(key) ?? [];
    const added: AiMarkerRecord[] = [];

    for (const item of incoming) {
      if (existing.length >= MAX_MARKERS_PER_FILE) {
        break;
      }
      const line = Math.max(1, Math.floor(item.line || 1));
      const msg = item.message.trim();
      if (!msg) {
        continue;
      }
      // Deduplicate same line + same message
      const dupIdx = existing.findIndex((m) => m.line === line && m.message === msg);
      const record: AiMarkerRecord = {
        id: dupIdx >= 0 ? existing[dupIdx].id : `ai-${crypto.randomUUID().slice(0, 8)}`,
        fullPath,
        relativePath,
        line,
        severity: item.severity,
        message: msg,
        details: item.details?.trim() || undefined,
        actionPrompt: item.actionPrompt?.trim() || undefined,
      };
      if (dupIdx >= 0) {
        existing[dupIdx] = record;
      } else {
        existing.push(record);
      }
      added.push(record);
    }

    this.byFile.set(key, existing);
    this.syncFileDiagnostics(fullPath, existing);
    return added;
  }

  public deleteMarkers(
    fullPath: string,
    filter: { ids?: string[]; lines?: number[]; clearAll?: boolean },
  ): number {
    const key = normKey(fullPath);
    const existing = this.byFile.get(key) ?? [];
    if (existing.length === 0) {
      return 0;
    }

    if (filter.clearAll) {
      const removed = existing.length;
      this.byFile.delete(key);
      this.collection.delete(vscode.Uri.file(fullPath));
      return removed;
    }

    const idSet = new Set(filter.ids ?? []);
    const lineSet = new Set(filter.lines ?? []);
    const remaining = existing.filter((m) => !idSet.has(m.id) && !lineSet.has(m.line));
    const removed = existing.length - remaining.length;

    if (remaining.length === 0) {
      this.byFile.delete(key);
      this.collection.delete(vscode.Uri.file(fullPath));
    } else {
      this.byFile.set(key, remaining);
      this.syncFileDiagnostics(fullPath, remaining);
    }
    return removed;
  }

  public clearAll(): void {
    this.byFile.clear();
    this.collection.clear();
  }

  private syncFileDiagnostics(fullPath: string, markers: AiMarkerRecord[]): void {
    const uri = vscode.Uri.file(fullPath);
    const openDoc = vscode.workspace.textDocuments.find(
      (d) => normKey(d.uri.fsPath) === normKey(fullPath),
    );

    const diagnostics = markers.map((m) => {
      const lineIdx = Math.max(0, m.line - 1);
      let range: vscode.Range;
      if (openDoc && lineIdx < openDoc.lineCount) {
        const textLine = openDoc.lineAt(lineIdx);
        range = new vscode.Range(
          lineIdx,
          textLine.firstNonWhitespaceCharacterIndex,
          lineIdx,
          Math.max(textLine.firstNonWhitespaceCharacterIndex + 1, textLine.text.length),
        );
      } else {
        range = new vscode.Range(lineIdx, 0, lineIdx, 200);
      }

      const diag = new vscode.Diagnostic(range, m.message, toVsSeverity(m.severity));
      diag.source = AI_MARKER_SOURCE;
      diag.code = m.id;
      return diag;
    });

    this.collection.set(uri, diagnostics);
  }

  /**
   * Creates client MCP tools (`get_markers`, `set_markers`, `delete_markers`) for AI code review skills.
   */
  public createTools(): RegisteredTool[] {
    const getMarkersTool: RegisteredTool = {
      readOnly: true,
      definition: {
        name: 'get_markers',
        description:
          'Возвращает текущие AI-маркеры 1С:Напарника (и при необходимости диагностики редактора) для файла или проекта.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Относительный путь к файлу (опционально; если не указан — по всем файлам)',
            },
          },
        },
      },
      execute: async (args, ctx) => {
        if (!ctx.workspaceRoot) {
          return { status: 'error', content: 'Рабочее пространство не открыто.' };
        }
        const relPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined;
        const fullPath = relPath ? resolveWorkspacePath(ctx.workspaceRoot, relPath) : undefined;
        const markers = this.getMarkers(fullPath);
        if (markers.length === 0) {
          return {
            status: 'ok',
            content: relPath ? `AI-маркеры в ${relPath} отсутствуют.` : 'AI-маркеры отсутствуют.',
          };
        }
        const lines = markers.map(
          (m) =>
            `[${m.id}] ${m.relativePath}:${m.line} (${m.severity}): ${m.message}${m.details ? ` — ${m.details}` : ''}`,
        );
        return { status: 'ok', content: lines.join('\n') };
      },
    };

    const setMarkersTool: RegisteredTool = {
      // Only updates VS Code Problems panel markers; never modifies source files
      readOnly: true,
      definition: {
        name: 'set_markers',
        description:
          'Добавляет или обновляет AI-маркеры замечаний код-ревью в панели Problems VS Code для указанного файла (не изменяет сам файл).',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Относительный путь к файлу',
            },
            markers: {
              type: 'array',
              description: 'Список маркеров (до 32 на файл)',
              items: {
                type: 'object',
                properties: {
                  line: { type: 'integer', description: 'Номер строки (1-based)' },
                  severity: {
                    type: 'string',
                    enum: ['error', 'warning', 'info'],
                    description: 'Уровень критичности',
                  },
                  message: { type: 'string', description: 'Краткое описание проблемы' },
                  details: { type: 'string', description: 'Подробное пояснение (опционально)' },
                  action_prompt: {
                    type: 'string',
                    description: 'Инструкция для быстрого исправления (Quick Fix, опционально)',
                  },
                },
                required: ['line', 'message'],
              },
            },
          },
          required: ['path', 'markers'],
        },
      },
      execute: async (args, ctx) => {
        if (!ctx.workspaceRoot) {
          return { status: 'error', content: 'Рабочее пространство не открыто.' };
        }
        const relPath = String(args.path ?? '').trim();
        const rawMarkers = Array.isArray(args.markers) ? args.markers : [];
        if (!relPath) {
          return { status: 'error', content: 'Не указан path.' };
        }
        const fullPath = resolveWorkspacePath(ctx.workspaceRoot, relPath);
        const parsed = rawMarkers
          .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
          .map((item) => ({
            line: Number(item.line) || 1,
            severity: parseSeverity(item.severity),
            message: String(item.message ?? ''),
            details: typeof item.details === 'string' ? item.details : undefined,
            actionPrompt: typeof item.action_prompt === 'string' ? item.action_prompt : undefined,
          }));

        const added = this.addMarkers(fullPath, relPath, parsed);
        return {
          status: 'ok',
          content: `Установлено AI-маркеров в ${relPath}: ${added.length}.`,
        };
      },
    };

    const deleteMarkersTool: RegisteredTool = {
      readOnly: true,
      definition: {
        name: 'delete_markers',
        description:
          'Удаляет устаревшие или исправленные AI-маркеры в указанном файле по ID, номерам строк или полностью.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Относительный путь к файлу',
            },
            marker_ids: {
              type: 'array',
              items: { type: 'string' },
              description: 'Список ID маркеров для удаления',
            },
            lines: {
              type: 'array',
              items: { type: 'integer' },
              description: 'Номера строк (1-based), на которых нужно снять маркеры',
            },
            clear_all: {
              type: 'boolean',
              description: 'Удалить все AI-маркеры в файле',
            },
          },
          required: ['path'],
        },
      },
      execute: async (args, ctx) => {
        if (!ctx.workspaceRoot) {
          return { status: 'error', content: 'Рабочее пространство не открыто.' };
        }
        const relPath = String(args.path ?? '').trim();
        const fullPath = resolveWorkspacePath(ctx.workspaceRoot, relPath);
        const ids = Array.isArray(args.marker_ids) ? args.marker_ids.map(String) : undefined;
        const lines = Array.isArray(args.lines)
          ? args.lines.map((n) => Number(n)).filter((n) => Number.isFinite(n))
          : undefined;
        const clearAll = Boolean(args.clear_all);

        const removed = this.deleteMarkers(fullPath, { ids, lines, clearAll });
        return {
          status: 'ok',
          content: `Удалено AI-маркеров в ${relPath}: ${removed}.`,
        };
      },
    };

    return [getMarkersTool, setMarkersTool, deleteMarkersTool];
  }
}
