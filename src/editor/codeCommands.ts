import * as vscode from 'vscode';
import { ModelRouter } from '../api/modelRouter';
import { TokenManager } from '../auth/tokenManager';
import { ChatController } from '../chat/chatController';
import { ChatViewProvider } from '../chat/chatViewProvider';
import { getConfig } from '../config';
import { enclosingRegions } from '../context/bslAnalyzer';
import {
  findCommentBlockAbove,
  findEnclosingBslProcedure,
  getRelativePath,
} from '../context/editorContext';
import { DiffPreviewManager } from './diffPreview';

export interface CodeCommandsDeps {
  client: ModelRouter;
  tokenManager: TokenManager;
  chatController: ChatController;
  chatViewProvider: ChatViewProvider;
  diffPreview: DiffPreviewManager;
  onApiActivity?: () => void;
}

/**
 * Extracts the first fenced code block from an LLM markdown response, or returns the trimmed text.
 */
export function extractCodeFromMarkdown(response: string): string {
  const match = response.match(/```(?:[a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/);
  if (match) {
    return match[1].replace(/\r?\n$/, '');
  }
  return response.trim();
}

export class CodeCommands {
  constructor(private readonly deps: CodeCommandsDeps) {}

  private async ensureAuth(): Promise<boolean> {
    if (await this.deps.tokenManager.hasToken()) {
      return true;
    }
    const action = await vscode.window.showWarningMessage(
      'Для этой команды нужен API-ключ выбранной модели.',
      'Задать API-ключ',
    );
    if (action === 'Задать API-ключ') {
      return !!(await vscode.commands.executeCommand('mate1c.setApiKey'));
    }
    return false;
  }

  private getConversationOptions() {
    const cfg = getConfig();
    return {
      ui_language: cfg.uiLanguage,
      programming_language: cfg.programmingLanguage,
      script_language: cfg.scriptLanguage,
      title: null,
    };
  }

  /**
   * 1. Generate code from comment above cursor or from InputBox prompt.
   */
  public async generateCode(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage('Откройте файл для генерации кода.');
      return;
    }
    if (!(await this.ensureAuth())) {
      return;
    }

    const doc = editor.document;
    const lines = doc.getText().split(/\r?\n/);
    const cursorLine = editor.selection.active.line;
    const commentAbove = findCommentBlockAbove(lines, cursorLine);

    const description = await vscode.window.showInputBox({
      title: 'Кент — Сгенерировать код по описанию',
      prompt: 'Опишите, какой код 1С (BSL) нужно сгенерировать',
      value: commentAbove ?? '',
      ignoreFocusOut: true,
    });
    if (!description?.trim()) {
      return;
    }

    const prefix = doc.getText(
      new vscode.Range(new vscode.Position(Math.max(0, cursorLine - 40), 0), editor.selection.active),
    );
    const suffix = doc.getText(
      new vscode.Range(
        editor.selection.active,
        new vscode.Position(Math.min(doc.lineCount - 1, cursorLine + 25), 1000),
      ),
    );

    const regions = enclosingRegions(lines, cursorLine);
    const prompt = [
      `Сгенерируй код на языке 1С (${doc.languageId || 'bsl'}) по описанию ниже.`,
      'Верни ТОЛЬКО готовый код внутри одного блока ```bsl ... ``` без лишних пояснений.',
      '',
      `Описание задачи:\n${description.trim()}`,
      regions.length ? `Области BSL: ${regions.join(' → ')}` : '',
      '',
      `Контекст перед курсором (${getRelativePath(doc.uri)}):\n\`\`\`bsl\n${prefix}\n\`\`\``,
      suffix.trim() ? `Контекст после курсора:\n\`\`\`bsl\n${suffix}\n\`\`\`` : '',
    ]
      .filter(Boolean)
      .join('\n');

    await this.runWithProgress('Генерация кода...', async (signal) => {
      const res = await this.deps.client.completeOnce(prompt, {
        conversationOptions: this.getConversationOptions(),
        signal,
        deleteAfter: true,
      });
      this.deps.onApiActivity?.();

      const generated = extractCodeFromMarkdown(res.text);
      if (!generated) {
        vscode.window.showWarningMessage('Кент не вернул код.');
        return;
      }

      const originalFull = doc.getText();
      const offset = doc.offsetAt(editor.selection.active);
      const insertion = (originalFull[offset - 1] === '\n' || offset === 0 ? '' : '\n') + generated + '\n';
      const proposedFull = originalFull.slice(0, offset) + insertion + originalFull.slice(offset);

      const approved = await this.deps.diffPreview.previewAndConfirm({
        targetUri: doc.uri,
        originalContent: originalFull,
        proposedContent: proposedFull,
        title: `Кент — Вставить сгенерированный код (${getRelativePath(doc.uri)})`,
        applyLabel: 'Вставить код',
      });

      if (approved) {
        await editor.edit((eb) => {
          eb.insert(editor.selection.active, insertion);
        });
      }
    });
  }

  /**
   * 2. Generate 1C documenting comment for the procedure/function under cursor.
   */
  public async generateDocComment(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage('Откройте модуль 1С.');
      return;
    }
    if (!(await this.ensureAuth())) {
      return;
    }

    const doc = editor.document;
    const lines = doc.getText().split(/\r?\n/);
    const proc = findEnclosingBslProcedure(lines, editor.selection.active.line);

    const targetCode = !editor.selection.isEmpty
      ? doc.getText(editor.selection)
      : proc?.text;

    if (!targetCode) {
      vscode.window.showInformationMessage(
        'Поместите курсор внутрь процедуры/функции 1С или выделите её код.',
      );
      return;
    }

    const insertLine = proc ? proc.startLine : editor.selection.start.line;
    const prompt = [
      'Создай документирующий комментарий по стандартам разработки 1С (БСП / EDT) для следующей процедуры/функции.',
      'Включи краткое описание, раздел «Параметры:» (с типами) и «Возвращаемое значение:» (если это функция).',
      'Верни ТОЛЬКО строки комментария (начинающиеся с //) в блоке ```bsl ... ``` без самой процедуры и без лишних пояснений.',
      '',
      `\`\`\`bsl\n${targetCode}\n\`\`\``,
    ].join('\n');

    await this.runWithProgress('Создание документирующего комментария...', async (signal) => {
      const res = await this.deps.client.completeOnce(prompt, {
        conversationOptions: this.getConversationOptions(),
        signal,
        deleteAfter: true,
      });
      this.deps.onApiActivity?.();

      const commentBlock = extractCodeFromMarkdown(res.text);
      if (!commentBlock) {
        vscode.window.showWarningMessage('Не удалось сгенерировать комментарий.');
        return;
      }

      const originalFull = doc.getText();
      const insertPos = new vscode.Position(insertLine, 0);
      const offset = doc.offsetAt(insertPos);
      const insertion = `${commentBlock}\n`;
      const proposedFull = originalFull.slice(0, offset) + insertion + originalFull.slice(offset);

      const approved = await this.deps.diffPreview.previewAndConfirm({
        targetUri: doc.uri,
        originalContent: originalFull,
        proposedContent: proposedFull,
        title: `Кент — Документирующий комментарий (${proc?.name ?? getRelativePath(doc.uri)})`,
        applyLabel: 'Вставить комментарий',
      });

      if (approved) {
        await editor.edit((eb) => {
          eb.insert(insertPos, insertion);
        });
      }
    });
  }

  /**
   * 3. Code review against 1C development standards (sent to chat sidebar).
   */
  public async codeReview(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage('Откройте файл для код-ревью.');
      return;
    }
    if (!(await this.ensureAuth())) {
      return;
    }

    const doc = editor.document;
    const relPath = getRelativePath(doc.uri);
    const hasSelection = !editor.selection.isEmpty;
    const code = hasSelection ? doc.getText(editor.selection) : doc.getText();
    const truncated = code.length > 20000 ? `${code.slice(0, 20000)}\n// ... (код обрезан)` : code;

    const prompt = [
      `Проведи подробное код-ревью ${hasSelection ? 'выделенного фрагмента' : 'модуля'} \`${relPath}\` на соответствие стандартам разработки 1С:`,
      '- потенциальные ошибки и исключения;',
      '- производительность (запросы в цикле, лишние обращения к серверу, транзакции);',
      '- корректность директив компиляции (&НаКлиенте / &НаСервере / &НаСервереБезКонтекста);',
      '- читаемость, именование, обработка ошибок и безопасность.',
      'Для каждого замечания предложи конкретный вариант исправления.',
      '',
      `\`\`\`${doc.languageId || 'bsl'}\n${truncated}\n\`\`\``,
    ].join('\n');

    await this.deps.chatViewProvider.reveal();
    await this.deps.chatController.sendPromptFromCommand(prompt, false);
  }

  /**
   * 4. Explain code (sent to chat sidebar).
   */
  public async explainCode(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage('Откройте файл для объяснения кода.');
      return;
    }
    if (!(await this.ensureAuth())) {
      return;
    }

    const doc = editor.document;
    const relPath = getRelativePath(doc.uri);
    const lines = doc.getText().split(/\r?\n/);
    const proc = findEnclosingBslProcedure(lines, editor.selection.active.line);

    const code = !editor.selection.isEmpty
      ? doc.getText(editor.selection)
      : proc
        ? proc.text
        : doc.getText();

    const truncated = code.length > 16000 ? `${code.slice(0, 16000)}\n// ... (код обрезан)` : code;
    const scopeLabel = !editor.selection.isEmpty
      ? 'выделенный фрагмент'
      : proc
        ? `${proc.kind.toLowerCase()} ${proc.name}`
        : `модуль ${relPath}`;

    const prompt = [
      `Объясни понятно и по шагам, что делает ${scopeLabel} из файла \`${relPath}\`, какие есть входные/выходные данные и возможные побочные эффекты:`,
      '',
      `\`\`\`${doc.languageId || 'bsl'}\n${truncated}\n\`\`\``,
    ].join('\n');

    await this.deps.chatViewProvider.reveal();
    await this.deps.chatController.sendPromptFromCommand(prompt, false);
  }

  /**
   * 5. Refactor / fix code by instruction with vscode.diff preview.
   */
  public async refactorCode(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showInformationMessage('Откройте файл для изменения кода.');
      return;
    }
    if (!(await this.ensureAuth())) {
      return;
    }

    const doc = editor.document;
    const lines = doc.getText().split(/\r?\n/);
    const hasSelection = !editor.selection.isEmpty;
    const proc = !hasSelection ? findEnclosingBslProcedure(lines, editor.selection.active.line) : undefined;

    const targetRange = hasSelection
      ? new vscode.Range(editor.selection.start, editor.selection.end)
      : proc
        ? new vscode.Range(
            new vscode.Position(proc.startLine, 0),
            new vscode.Position(proc.endLine, lines[proc.endLine].length),
          )
        : new vscode.Range(
            new vscode.Position(0, 0),
            new vscode.Position(doc.lineCount - 1, doc.lineAt(doc.lineCount - 1).text.length),
          );

    const targetCode = doc.getText(targetRange);
    const instruction = await vscode.window.showInputBox({
      title: 'Кент — Изменить / исправить код',
      prompt: 'Укажите инструкцию, что нужно изменить или исправить в коде',
      placeHolder: 'Например: оптимизируй запрос, добавь проверку параметров, исправь ошибки BSL LS...',
      ignoreFocusOut: true,
    });

    if (!instruction?.trim()) {
      return;
    }

    const prompt = [
      `Измени следующий код 1С (${doc.languageId || 'bsl'}) из файла \`${getRelativePath(doc.uri)}\` согласно инструкции.`,
      'Верни ТОЛЬКО обновлённый код внутри одного блока ```bsl ... ``` без пояснений, сохраняя стиль и отступы.',
      '',
      `Инструкция: ${instruction.trim()}`,
      '',
      `Исходный код:\n\`\`\`${doc.languageId || 'bsl'}\n${targetCode}\n\`\`\``,
    ].join('\n');

    await this.runWithProgress('Рефакторинг кода...', async (signal) => {
      const res = await this.deps.client.completeOnce(prompt, {
        conversationOptions: this.getConversationOptions(),
        signal,
        deleteAfter: true,
      });
      this.deps.onApiActivity?.();

      const updatedSnippet = extractCodeFromMarkdown(res.text);
      if (!updatedSnippet) {
        vscode.window.showWarningMessage('Кент не вернул обновлённый код.');
        return;
      }

      const originalFull = doc.getText();
      const startOffset = doc.offsetAt(targetRange.start);
      const endOffset = doc.offsetAt(targetRange.end);
      const proposedFull =
        originalFull.slice(0, startOffset) + updatedSnippet + originalFull.slice(endOffset);

      const approved = await this.deps.diffPreview.previewAndConfirm({
        targetUri: doc.uri,
        originalContent: originalFull,
        proposedContent: proposedFull,
        title: `Кент — Изменить код (${getRelativePath(doc.uri)})`,
        applyLabel: 'Применить изменения',
      });

      if (approved) {
        await editor.edit((eb) => {
          eb.replace(targetRange, updatedSnippet);
        });
      }
    });
  }

  private async runWithProgress(
    title: string,
    task: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    const abortController = new AbortController();
    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Кент: ${title}`,
          cancellable: true,
        },
        async (_progress, token) => {
          token.onCancellationRequested(() => abortController.abort());
          await task(abortController.signal);
        },
      );
    } catch (err) {
      if (abortController.signal.aborted) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`Кент: ${message}`);
    }
  }
}
