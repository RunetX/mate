import * as vscode from 'vscode';

export interface ActiveProcedureInfo {
  name: string;
  kind: 'Процедура' | 'Функция';
  startLine: number;
  endLine: number;
  text: string;
}

const PROC_START_RE = /^\s*(?:Процедура|Функция|Procedure|Function)\s+([А-Яа-яЁёA-Za-z0-9_]+)\s*\(/i;
const PROC_END_RE = /^\s*(?:КонецПроцедуры|КонецФункции|EndProcedure|EndFunction)(?![А-Яа-яЁёA-Za-z0-9_])/i;

/**
 * Finds the BSL/OneScript procedure or function enclosing `cursorLine` (0-based).
 * Pure function suitable for unit testing.
 */
export function findEnclosingBslProcedure(
  lines: string[],
  cursorLine: number,
): ActiveProcedureInfo | undefined {
  let startLine = -1;
  let name = '';
  let kind: 'Процедура' | 'Функция' = 'Процедура';

  for (let i = Math.min(cursorLine, lines.length - 1); i >= 0; i--) {
    const line = lines[i];
    if (i < cursorLine && PROC_END_RE.test(line)) {
      return undefined;
    }
    const match = line.match(PROC_START_RE);
    if (match) {
      startLine = i;
      name = match[1];
      kind = /^\s*(?:Функция|Function)/i.test(line) ? 'Функция' : 'Процедура';
      break;
    }
  }

  if (startLine === -1) {
    return undefined;
  }

  // Include compiler directives (&НаСервере, &НаКлиенте, etc.) directly above procedure
  let directiveStart = startLine;
  while (directiveStart > 0 && /^\s*&/.test(lines[directiveStart - 1])) {
    directiveStart -= 1;
  }

  let endLine = lines.length - 1;
  for (let i = startLine + 1; i < lines.length; i++) {
    if (PROC_END_RE.test(lines[i])) {
      endLine = i;
      break;
    }
  }

  return {
    name,
    kind,
    startLine: directiveStart,
    endLine,
    text: lines.slice(directiveStart, endLine + 1).join('\n'),
  };
}

/**
 * Extracts a contiguous block of `//` comments directly above `cursorLine` (0-based).
 */
export function findCommentBlockAbove(lines: string[], cursorLine: number): string | undefined {
  const commentLines: string[] = [];
  let lineIdx = cursorLine;

  // If current line is empty, look one line above
  if (lineIdx >= 0 && lineIdx < lines.length && lines[lineIdx].trim() === '') {
    lineIdx -= 1;
  }

  while (lineIdx >= 0 && /^\s*\/\//.test(lines[lineIdx])) {
    commentLines.unshift(lines[lineIdx].replace(/^\s*\/\/\s?/, ''));
    lineIdx -= 1;
  }

  const joined = commentLines.join('\n').trim();
  return joined.length > 0 ? joined : undefined;
}

export function getRelativePath(uri: vscode.Uri): string {
  return vscode.workspace.asRelativePath(uri, false);
}

export function formatDiagnostics(
  entries: Array<[vscode.Uri, readonly vscode.Diagnostic[]]>,
  maxItems = 50,
): string {
  const severityName: Record<vscode.DiagnosticSeverity, string> = {
    [vscode.DiagnosticSeverity.Error]: 'Ошибка',
    [vscode.DiagnosticSeverity.Warning]: 'Предупреждение',
    [vscode.DiagnosticSeverity.Information]: 'Инфо',
    [vscode.DiagnosticSeverity.Hint]: 'Подсказка',
  };

  const lines: string[] = [];
  let count = 0;

  for (const [uri, diagnostics] of entries) {
    if (diagnostics.length === 0) {
      continue;
    }
    const relPath = getRelativePath(uri);
    for (const d of diagnostics) {
      if (count >= maxItems) {
        lines.push(`... показаны первые ${maxItems} диагностик.`);
        return lines.join('\n');
      }
      const lineNum = d.range.start.line + 1;
      const colNum = d.range.start.character + 1;
      const source = d.source ? `[${d.source}] ` : '';
      const code =
        typeof d.code === 'object' && d.code !== null
          ? ` (${String(d.code.value)})`
          : d.code !== undefined
            ? ` (${String(d.code)})`
            : '';
      lines.push(
        `${relPath}:${lineNum}:${colNum} [${severityName[d.severity]}] ${source}${d.message}${code}`,
      );
      count += 1;
    }
  }

  return lines.length > 0 ? lines.join('\n') : 'Ошибок и предупреждений не найдено.';
}

export function getActiveEditorContextBlock(): string | undefined {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return undefined;
  }

  const doc = editor.document;
  const relPath = getRelativePath(doc.uri);
  const lang = doc.languageId || 'bsl';

  if (!editor.selection.isEmpty) {
    const startLine = editor.selection.start.line + 1;
    const endLine = editor.selection.end.line + 1;
    const selectedText = doc.getText(editor.selection);
    return `Файл: \`${relPath}\` (строки ${startLine}-${endLine}):\n\`\`\`${lang}\n${selectedText}\n\`\`\``;
  }

  const text = doc.getText();
  const truncated = text.length > 16000 ? `${text.slice(0, 16000)}\n// ... (файл обрезан)` : text;
  return `Файл: \`${relPath}\` (строк: ${doc.lineCount}):\n\`\`\`${lang}\n${truncated}\n\`\`\``;
}

export function getActiveSelectionContextBlock(): string | undefined {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.selection.isEmpty) {
    return undefined;
  }
  const doc = editor.document;
  const relPath = getRelativePath(doc.uri);
  const lang = doc.languageId || 'bsl';
  const startLine = editor.selection.start.line + 1;
  const endLine = editor.selection.end.line + 1;
  const selectedText = doc.getText(editor.selection);
  return `Выделенный фрагмент из \`${relPath}\` (строки ${startLine}-${endLine}):\n\`\`\`${lang}\n${selectedText}\n\`\`\``;
}

export function getActiveDiagnosticsContextBlock(): string | undefined {
  const editor = vscode.window.activeTextEditor;
  if (editor) {
    const fileDiags = vscode.languages.getDiagnostics(editor.document.uri);
    if (fileDiags.length > 0) {
      return `Диагностики файла \`${getRelativePath(editor.document.uri)}\`:\n${formatDiagnostics([[editor.document.uri, fileDiags]])}`;
    }
  }
  const all = vscode.languages.getDiagnostics();
  const nonEmpty = all.filter(([, list]) => list.length > 0);
  if (nonEmpty.length === 0) {
    return undefined;
  }
  return `Диагностики рабочего пространства:\n${formatDiagnostics(nonEmpty, 30)}`;
}
