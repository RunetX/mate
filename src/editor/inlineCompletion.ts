import { selectedWorkspace } from '../project/active';
import * as vscode from 'vscode';
import { ModelRouter } from '../api/modelRouter';
import { TokenManager } from '../auth/tokenManager';
import { getConfig } from '../config';
import { analyzeBslModule } from '../context/bslAnalyzer';
import { inspect1CObject } from '../context/metadataParser';
import { extractCodeFromMarkdown } from './codeCommands';

class LruCache<K, V> {
  private readonly map = new Map<K, V>();

  constructor(private readonly maxSize: number) {}

  public clear() { this.map.clear(); }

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
  private manualTrigger?: { document: vscode.TextDocument; version: number; position: vscode.Position };
  private session = new AbortController();

  constructor(
    private readonly client: ModelRouter,
    private readonly tokenManager: TokenManager,
    private readonly onApiActivity?: () => void,
  ) {}

  public reset(): void {
    this.session.abort();
    this.session = new AbortController();
    this.cache.clear();
    this.manualTrigger = undefined;
  }

  /**
   * Explicitly requests an inline completion at the current cursor position (Alt+\).
   */
  public async triggerManual(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || getConfig().inlineCompletionMode === 'disabled') return;
    const trigger = {
      document: editor.document, version: editor.document.version, position: editor.selection.active,
    };
    this.manualTrigger = trigger;
    try {
      await vscode.commands.executeCommand('editor.action.inlineSuggest.trigger');
    } finally {
      if (this.manualTrigger === trigger) this.manualTrigger = undefined;
    }
  }

  public async provideInlineCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.InlineCompletionContext,
    token: vscode.CancellationToken,
  ): Promise<vscode.InlineCompletionList | undefined> {
    const selection = AbortSignal.any([this.client.signal, this.session.signal]);
    const version = document.version;
    const stale = () => selection.aborted || token.isCancellationRequested ||
      document.isClosed || document.version !== version;
    const cfg = getConfig();
    if (cfg.inlineCompletionMode === 'disabled') {
      return undefined;
    }

    // A near-immediate automatic trigger after acceptance must not inherit Alt+\.
    const pending = this.manualTrigger;
    const manual = pending?.document === document && pending.version === version && pending.position.isEqual(position);
    if (manual) this.manualTrigger = undefined;
    const isExplicit = manual || context.triggerKind === vscode.InlineCompletionTriggerKind.Invoke;

    if (cfg.inlineCompletionMode === 'manual' && !isExplicit) {
      return undefined;
    }

    if (stale() || !(await this.tokenManager.hasToken())) {
      return undefined;
    }

    // Debounce automatic triggers to avoid burning 5h budget while typing
    if (!isExplicit) {
      const cancelled = await this.waitWithCancellation(cfg.inlineCompletionDebounceMs, token);
      if (cancelled) {
        return undefined;
      }
    }

    if (stale()) return undefined;
    const startLine = Math.max(0, position.line - 40);
    const endLine = Math.min(document.lineCount - 1, position.line + 15);
    const prefix = document.getText(new vscode.Range(new vscode.Position(startLine, 0), position));
    const suffix = document.getText(
      new vscode.Range(position, new vscode.Position(endLine, document.lineAt(endLine).text.length)),
    );

    if (prefix.trim().length < 3) {
      return undefined;
    }

    const analysis = analyzeBslModule(document.getText(), position.line);
    const cacheKey = JSON.stringify([this.client.profile.id, document.uri.toString(), document.languageId,
      analysis.regions, analysis.enclosingMethod?.signature, analysis.enclosingMethod?.directive,
      prefix.slice(-500), suffix.slice(0, 200)]);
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

    const bslContextLines: string[] = [];
    try {
      if (analysis.regions.length) bslContextLines.push(`Области BSL: ${analysis.regions.join(' → ')}`);
      if (analysis.enclosingMethod) {
        const m = analysis.enclosingMethod;
        bslContextLines.push(
          `Текущий метод: ${m.directive ? `${m.directive} ` : ''}${m.signature}`,
        );
      }
      const workspaceRoot = selectedWorkspace(vscode.workspace.workspaceFolders);
      if (workspaceRoot && analysis.referencedObjects.length > 0) {
        for (const ref of analysis.referencedObjects.slice(0, 2)) {
          if (stale()) break;
          const obj = await inspect1CObject(workspaceRoot, `${ref.kind}.${ref.name}`);
          if (!obj) {
            continue;
          }
          const parts: string[] = [];
          if (obj.attributes.length > 0) {
            parts.push(
              `реквизиты: ${obj.attributes
                .slice(0, 12)
                .map((a) => a.name)
                .join(', ')}`,
            );
          }
          if (obj.tabularSections.length > 0) {
            parts.push(
              `ТЧ: ${obj.tabularSections
                .slice(0, 5)
                .map((ts) => ts.name)
                .join(', ')}`,
            );
          }
          if (obj.dimensions.length > 0 || obj.resources.length > 0) {
            parts.push(
              `измерения: ${obj.dimensions.map((d) => d.name).join(', ')}; ресурсы: ${obj.resources.map((r) => r.name).join(', ')}`,
            );
          }
          if (parts.length > 0) {
            bslContextLines.push(`${obj.kind}.${obj.name} (${parts.join('; ')})`);
          }
        }
      }
    } catch {
      // Context enrichment is best-effort
    }

    const prompt = [
      `Ты — движок автодополнения кода 1С (${document.languageId || 'bsl'}).`,
      'Продолжи код точно в позиции маркера <CURSOR>.',
      'Верни ТОЛЬКО фрагмент кода для вставки на место <CURSOR> (обычно 1–5 строк) без повторения префикса, без пояснений и без markdown-обёртки.',
      bslContextLines.length > 0 ? `\nКонтекст 1С:\n${bslContextLines.join('\n')}` : '',
      '',
      `${prefix}<CURSOR>${suffix}`,
    ]
      .filter((part, idx) => part !== '' || idx === 4)
      .join('\n');

    try {
      if (stale()) return undefined;
      const res = await this.client.completeOnce(prompt, {
        conversationOptions: {
          ui_language: cfg.uiLanguage,
          programming_language: cfg.programmingLanguage,
          script_language: cfg.scriptLanguage,
          title: null,
        },
        signal: AbortSignal.any([selection, abortController.signal]),
        deleteAfter: true,
      });

      if (stale()) {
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
