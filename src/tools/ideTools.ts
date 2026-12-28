import * as vscode from 'vscode';
import { getRelativePath } from '../context/editorContext';
import { RegisteredTool } from './registry';

const MAX_NAV_ENTRIES = 20;
const DEFAULT_MAX_FIELD_LENGTH = 2000;

export interface NavigationEntry {
  path: string;
  absolutePath?: string;
  line: number; // 1-based
  column: number; // 1-based
  timestamp: number;
}

/**
 * Tracks the developer's recent navigation trail across editors and lines
 * (analog of 1C:EDT's `NavigationHistoryMcpTool`).
 */
export class NavigationHistoryTracker implements vscode.Disposable {
  private readonly entries: NavigationEntry[] = [];
  private readonly disposables: vscode.Disposable[] = [];

  constructor() {
    if (vscode.window.activeTextEditor) {
      this.recordEditor(vscode.window.activeTextEditor);
    }

    this.disposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor) {
          this.recordEditor(editor);
        }
      }),
      vscode.window.onDidChangeTextEditorSelection((event) => {
        this.recordEditor(event.textEditor);
      }),
    );
  }

  public dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }

  private recordEditor(editor: vscode.TextEditor): void {
    if (editor.document.uri.scheme !== 'file') {
      return;
    }
    const relPath = getRelativePath(editor.document.uri);
    const line = editor.selection.active.line + 1;
    const column = editor.selection.active.character + 1;
    const last = this.entries[this.entries.length - 1];

    // Deduplicate minor cursor movements within 5 lines in the same file
    if (last && last.absolutePath === editor.document.uri.fsPath && Math.abs(last.line - line) <= 5) {
      last.line = line;
      last.column = column;
      last.timestamp = Date.now();
      return;
    }

    this.entries.push({ path: relPath, absolutePath: editor.document.uri.fsPath, line, column, timestamp: Date.now() });
    if (this.entries.length > MAX_NAV_ENTRIES) {
      this.entries.shift();
    }
  }

  public getEntries(): NavigationEntry[] {
    return [...this.entries].reverse();
  }
}

function clip(text: string, maxLen: number): string {
  if (text.length <= maxLen) {
    return text;
  }
  return `${text.slice(0, maxLen)}\n... [усечено до ${maxLen} символов]`;
}

export function createIdeTools(navTracker: NavigationHistoryTracker): RegisteredTool[] {
  const getVisualContextTool: RegisteredTool = {
    readOnly: true,
    definition: {
      name: 'get_visual_context',
      description:
        'Возвращает снимок текущего состояния VS Code: открытые вкладки, видимую область и выделение активного редактора, активную сессию отладки и содержимое буфера обмена.',
      parameters: {
        type: 'object',
        properties: {
          max_field_length: {
            type: 'integer',
            description: 'Максимальная длина текстовых полей (по умолчанию 2000)',
          },
          include_clipboard: {
            type: 'boolean',
            description: 'Включить содержимое буфера обмена (по умолчанию true)',
          },
        },
      },
    },
    execute: async (args) => {
      const maxLen = Math.max(200, Math.min(10_000, Number(args.max_field_length) || DEFAULT_MAX_FIELD_LENGTH));
      const includeClipboard = args.include_clipboard !== false;

      const tabs: Array<{ label: string; is_active: boolean; is_dirty: boolean; path?: string }> = [];
      for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
          const input = tab.input as { uri?: vscode.Uri } | undefined;
          tabs.push({
            label: tab.label,
            is_active: tab.isActive,
            is_dirty: tab.isDirty,
            path: input?.uri?.scheme === 'file' ? getRelativePath(input.uri) : undefined,
          });
        }
      }

      const editor = vscode.window.activeTextEditor;
      let activeEditor: Record<string, unknown> | null = null;
      if (editor) {
        const visible = editor.visibleRanges[0];
        const visibleText = visible ? editor.document.getText(visible) : '';
        const selectedText = editor.selection.isEmpty
          ? ''
          : editor.document.getText(editor.selection);
        activeEditor = {
          path: getRelativePath(editor.document.uri),
          language: editor.document.languageId,
          is_dirty: editor.document.isDirty,
          cursor_line: editor.selection.active.line + 1,
          cursor_column: editor.selection.active.character + 1,
          visible_start_line: visible ? visible.start.line + 1 : 1,
          visible_end_line: visible ? visible.end.line + 1 : editor.document.lineCount,
          selected_text: selectedText ? clip(selectedText, maxLen) : '',
          visible_text: clip(visibleText, maxLen),
        };
      }

      const debugSession = vscode.debug.activeDebugSession;
      let clipboardText: string | undefined;
      if (includeClipboard) {
        try {
          const rawClip = await vscode.env.clipboard.readText();
          if (rawClip) {
            clipboardText = clip(rawClip, maxLen);
          }
        } catch {
          // ignore clipboard errors
        }
      }

      const snapshot = {
        open_tabs: tabs.slice(0, 30),
        active_editor: activeEditor,
        active_debug_session: debugSession
          ? { name: debugSession.name, type: debugSession.type }
          : null,
        clipboard: clipboardText !== undefined ? { text: clipboardText } : undefined,
      };

      return {
        status: 'ok',
        content: JSON.stringify(snapshot, null, 2),
      };
    },
  };

  const navigationHistoryTool: RegisteredTool = {
    readOnly: true,
    definition: {
      name: 'navigation_history',
      description:
        'Возвращает список последних файлов и строк (до 20), которые пользователь посещал в редакторе VS Code в текущей сессии.',
      parameters: {
        type: 'object',
        properties: {
          limit: {
            type: 'integer',
            description: 'Сколько последних записей вернуть (по умолчанию 20)',
          },
        },
      },
    },
    execute: async (args) => {
      const limit = Math.max(1, Math.min(MAX_NAV_ENTRIES, Number(args.limit) || MAX_NAV_ENTRIES));
      const items = navTracker.getEntries().slice(0, limit);
      if (items.length === 0) {
        return { status: 'ok', content: 'История навигации редактора пока пуста.' };
      }
      const lines = items.map(
        (e) => `${new Date(e.timestamp).toLocaleTimeString('ru-RU')} | ${e.path}:${e.line}:${e.column}`,
      );
      return {
        status: 'ok',
        content: `Последние переходы в редакторе:\n${lines.join('\n')}`,
      };
    },
  };

  return [getVisualContextTool, navigationHistoryTool];
}
