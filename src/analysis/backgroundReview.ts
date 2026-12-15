import { selectedWorkspace } from '../project/active';
import * as vscode from 'vscode';
import { TokenManager } from '../auth/tokenManager';
import { getConfig } from '../config';
import { getRelativePath } from '../context/editorContext';
import { SkillRegistry } from '../skills/skillRegistry';
import { SkillRunner } from '../skills/skillRunner';
import { LocalHistoryStore } from '../tools/localHistoryTools';
import { AiMarkersManager } from './aiMarkersManager';

export interface BackgroundReviewDeps {
  tokenManager: TokenManager;
  skillRegistry: SkillRegistry;
  skillRunner: SkillRunner;
  localHistory: LocalHistoryStore;
  aiMarkers: AiMarkersManager;
}

function isBslDocument(doc: vscode.TextDocument): boolean {
  if (doc.uri.scheme !== 'file') {
    return false;
  }
  if (doc.languageId === 'bsl' || doc.languageId === 'os') {
    return true;
  }
  const lower = doc.uri.fsPath.toLowerCase();
  return lower.endsWith('.bsl') || lower.endsWith('.os');
}

/**
 * Tracks local history snapshots of `.bsl`/`.os` files and runs `background-code-analysis`
 * (either manually or optionally on save with debounce) to place AI review markers in Problems.
 */
export class BackgroundReviewService implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Set<string>();

  constructor(private readonly deps: BackgroundReviewDeps) {
    // Capture initial baselines for already-open documents
    for (const doc of vscode.workspace.textDocuments) {
      if (isBslDocument(doc)) {
        this.deps.localHistory.recordSnapshot(doc.uri.fsPath, doc.getText());
      }
    }

    this.disposables.push(
      vscode.workspace.onDidOpenTextDocument((doc) => {
        if (isBslDocument(doc)) {
          this.deps.localHistory.recordSnapshot(doc.uri.fsPath, doc.getText());
        }
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (!isBslDocument(doc)) {
          return;
        }
        const prevRev = this.deps.localHistory.getRevision(doc.uri.fsPath, 'latest');
        this.deps.localHistory.recordSnapshot(doc.uri.fsPath, doc.getText());

        const cfg = getConfig();
        if (cfg.backgroundReviewMode === 'onSave') {
          this.scheduleReview(doc, prevRev?.id ?? 'previous');
        }
      }),
    );
  }

  public cancelPending(): void {
    for (const timer of this.pendingTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
  }

  public dispose(): void {
    this.cancelPending();
    for (const d of this.disposables) {
      d.dispose();
    }
  }

  private scheduleReview(doc: vscode.TextDocument, fromRevisionId: string): void {
    const key = doc.uri.fsPath.toLowerCase();
    const existing = this.pendingTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.pendingTimers.delete(key);
      void this.reviewDocument(doc, fromRevisionId, true);
    }, 1500);
    this.pendingTimers.set(key, timer);
  }

  public async reviewDocument(
    doc: vscode.TextDocument,
    fromRevisionId = 'previous',
    silent = false,
  ): Promise<void> {
    const workspaceRoot = selectedWorkspace(vscode.workspace.workspaceFolders);
    if (!workspaceRoot || doc.uri.scheme !== 'file') {
      if (!silent) {
        vscode.window.showInformationMessage('Откройте файл в рабочем пространстве для анализа изменений.');
      }
      return;
    }

    const profile = this.deps.tokenManager.profile;
    if (!profile.tools) {
      if (!silent) void vscode.window.showWarningMessage('Для AI-маркеров нужна модель с поддержкой инструментов.');
      return;
    }
    if (!(await this.deps.tokenManager.hasToken())) {
      if (!silent) {
        vscode.window.showWarningMessage('Для фонового AI-анализа нужен API-ключ выбранной модели.');
      }
      return;
    }

    const key = doc.uri.fsPath.toLowerCase();
    if (this.inFlight.has(key)) {
      return;
    }

    const skill = await this.deps.skillRegistry.getSkill('background-code-analysis', workspaceRoot);
    if (!skill) {
      if (!silent) {
        vscode.window.showErrorMessage('Навык background-code-analysis не найден.');
      }
      return;
    }

    // Ensure at least current state is known if opened without save
    if (this.deps.localHistory.getRevisions(doc.uri.fsPath).length === 0) {
      this.deps.localHistory.recordSnapshot(doc.uri.fsPath, doc.getText());
    }

    const relPath = getRelativePath(doc.uri);
    this.inFlight.add(key);

    const run = async (signal?: AbortSignal) => {
      if (this.deps.tokenManager.profile !== profile) return;
      const summary = await this.deps.skillRunner.runHeadless(
        skill,
        {
          relative_file_path: relPath,
          absolute_file_path: doc.uri.fsPath,
          from_revision_id: fromRevisionId,
          allowed_severities: 'error, warning, info',
        },
        signal,
        12,
      );
      const count = this.deps.aiMarkers.getMarkers(doc.uri.fsPath).length;
      if (!silent) {
        vscode.window.showInformationMessage(
          count > 0
            ? `AI-ревью ${relPath}: найдено замечаний — ${count} (см. панель «Проблемы»).`
            : `AI-ревью ${relPath}: замечаний не найдено.${summary ? ` ${summary.slice(0, 120)}` : ''}`,
        );
      }
    };

    try {
      if (silent) {
        await run();
      } else {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Кент: AI-анализ изменений ${relPath}...`,
            cancellable: true,
          },
          async (_progress, token) => {
            const ac = new AbortController();
            const sub = token.onCancellationRequested(() => ac.abort());
            try {
              await run(ac.signal);
            } finally {
              sub.dispose();
            }
          },
        );
      }
    } catch (err) {
      if (!silent) {
        vscode.window.showErrorMessage(
          `Ошибка AI-анализа ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      this.inFlight.delete(key);
    }
  }
}
