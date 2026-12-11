import * as vscode from 'vscode';
import { NaparnikClient } from '../api/client';
import { TokenManager } from '../auth/tokenManager';
import { getConfig } from '../config';
import { extractCodeFromMarkdown } from './codeCommands';

class LruCache<K, V> {
  private readonly map = new Map<K, V>();

  constructor(private readonly maxSize: number) {}

  public get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value !== undefined) {
      this.map.delete(key);
      this.map.set(key, value);
    }
    return value;
  }

  public set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxSize) {
      const firstKey = this.map.keys().next().value;
      if (firstKey !== undefined) {
        this.map.delete(firstKey);
      }
    }
    this.map.set(key, value);
  }
}

export class NaparnikInlineCompletionProvider implements vscode.InlineCompletionItemProvider {
  private readonly cache = new LruCache<string, string>(40);
  private manualTriggerPending = false;

  constructor(
    private readonly client: NaparnikClient,
    private readonly tokenManager: TokenManager,
    private readonly onApiActivity?: () => void,
  ) {}

  /**
   * Explicitly requests an inline completion at the current cursor position (Alt+\).
   */
  public async triggerManual(): Promise<void> {
    this.manualTriggerPending = true;
    try {
      await vscode.commands.executeCommand('editor.action.inlineSuggest.trigger');
    } finally {
      setTimeout(() => {
        this.manualTriggerPending = false;
      }, 250);
    }
  }

  public async provideInlineCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.InlineCompletionContext,
    token: vscode.CancellationToken,
  ): Promise<vscode.InlineCompletionList | undefined> {
    const cfg = getConfig();
    if (cfg.inlineCompletionMode === 'disabled') {
      return undefined;
    }

    const isExplicit =
      this.manualTriggerPending ||
      context.triggerKind === vscode.InlineCompletionTriggerKind.Invoke;

    if (cfg.inlineCompletionMode === 'manual' && !isExplicit) {
      return undefined;
    }

    if (!(await this.tokenManager.hasToken())) {
      return undefined;
    }

    // Debounce automatic triggers to avoid burning 5h budget while typing
    if (!isExplicit) {
      const cancelled = await this.waitWithCancellation(cfg.inlineCompletionDebounceMs, token);
      if (cancelled) {
        return undefined;
      }
    }

    const startLine = Math.max(0, position.line - 40);
    const endLine = Math.min(document.lineCount - 1, position.line + 15);
    const prefix = document.getText(new vscode.Range(new vscode.Position(startLine, 0), position));
    const suffix = document.getText(
      new vscode.Range(position, new vscode.Position(endLine, document.lineAt(endLine).text.length)),
    );

    if (prefix.trim().length < 3) {
      return undefined;
    }

    const cacheKey = `${document.languageId}:${prefix.slice(-500)}||${suffix.slice(0, 200)}`;
    const cached = this.cache.get(cacheKey);
    if (cached !== undefined) {
      return cached
        ? new vscode.InlineCompletionList([
            new vscode.InlineCompletionItem(cached, new vscode.Range(position, position)),
          ])
        : undefined;
    }

    const abortController = new AbortController();
    const cancelDisposable = token.onCancellationRequested(() => abortController.abort());

    const prompt = [
      `Ты — движок автодополнения кода 1С (${document.languageId || 'bsl'}).`,
      'Продолжи код точно в позиции маркера <CURSOR>.',
      'Верни ТОЛЬКО фрагмент кода для вставки на место <CURSOR> (обычно 1–5 строк) без повторения префикса, без пояснений и без markdown-обёртки.',
      '',
      `${prefix}<CURSOR>${suffix}`,
    ].join('\n');

    try {
      const res = await this.client.completeOnce(prompt, {
        conversationOptions: {
          ui_language: cfg.uiLanguage,
          programming_language: cfg.programmingLanguage,
          script_language: cfg.scriptLanguage,
          title: null,
        },
        signal: abortController.signal,
        deleteAfter: true,
      });

      if (token.isCancellationRequested) {
        return undefined;
      }

      this.onApiActivity?.();
      const suggestion = extractCodeFromMarkdown(res.text).replace(/^<CURSOR>/, '');
      this.cache.set(cacheKey, suggestion);

      if (!suggestion) {
        return undefined;
      }

      return new vscode.InlineCompletionList([
        new vscode.InlineCompletionItem(suggestion, new vscode.Range(position, position)),
      ]);
    } catch {
      return undefined;
    } finally {
      cancelDisposable.dispose();
    }
  }

  private waitWithCancellation(
    ms: number,
    token: vscode.CancellationToken,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      if (token.isCancellationRequested) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => {
        sub.dispose();
        resolve(false);
      }, ms);
      const sub = token.onCancellationRequested(() => {
        clearTimeout(timer);
        sub.dispose();
        resolve(true);
      });
    });
  }
}
