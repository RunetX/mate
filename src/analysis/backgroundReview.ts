import * as path from 'node:path';
import * as vscode from 'vscode';
import { TokenManager } from '../auth/tokenManager';
import { getConfig } from '../config';
import { selectedWorkspace } from '../project/active';
import { SkillRegistry } from '../skills/skillRegistry';
import { SkillRunner } from '../skills/skillRunner';
import { LocalHistoryStore } from '../tools/localHistoryTools';
import { AiMarkersManager } from './aiMarkersManager';
import { loadReviewRules } from './reviewRules';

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

const MAX_TRACKED_FILES = 64;
const EXPIRY_MS = 30 * 60_000;
const DEBOUNCE_MS = 1000;

interface Review {
  root: string;
  base: string;
  automatic: boolean;
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  expiry: ReturnType<typeof setTimeout>;
}

function reviewRoot(doc: vscode.TextDocument): string | undefined {
  if (doc.isClosed || doc.uri.scheme !== 'file' || !vscode.workspace.isTrusted) return;
  const root = selectedWorkspace(vscode.workspace.workspaceFolders);
  if (root && vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath === root) return root;
}

export class BackgroundReviewService implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly reviews = new Map<string, Review>();
  private readonly queued = new Map<string, vscode.TextDocument>();
  private draining = false;

  constructor(private readonly deps: BackgroundReviewDeps) {
    const opened = (doc: vscode.TextDocument) => {
      if (isBslDocument(doc)) this.deps.localHistory.recordSnapshot(doc.uri.fsPath, doc.getText());
    };
    for (const doc of vscode.workspace.textDocuments) opened(doc);

    const deleted = vscode.workspace.createFileSystemWatcher('**/*.{bsl,os,BSL,OS}', true, true, false);
    this.disposables.push(
      deleted,
      deleted.onDidDelete(uri => this.forget(uri.fsPath)),
      vscode.workspace.onDidOpenTextDocument(opened),
      vscode.workspace.onDidSaveTextDocument(doc => this.saved(doc)),
      vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
        const job = this.reviews.get(document.uri.fsPath);
        if (!job || !contentChanges.length) return;
        if (job.automatic && document.isDirty) {
          // Keep only the last unchecked base until the next save or expiry.
          this.queued.delete(document.uri.fsPath);
          clearTimeout(job.timer);
          job.controller.abort();
        } else {
          this.forget(document.uri.fsPath);
        }
      }),
      vscode.workspace.onDidCloseTextDocument(doc => this.forget(doc.uri.fsPath)),
      vscode.workspace.onDidDeleteFiles(e => e.files.forEach(uri => this.forgetTree(uri.fsPath))),
      vscode.workspace.onDidRenameFiles(e => e.files.forEach(file => this.forgetTree(file.oldUri.fsPath))),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.cancelPending()),
    );
  }

  private forgetTree(dir: string): void {
    for (const file of this.reviews.keys()) {
      const rel = path.relative(dir, file);
      if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) this.forget(file);
    }
  }

  private forget(file: string): void {
    const job = this.reviews.get(file);
    if (!job) return;
    this.reviews.delete(file);
    this.queued.delete(file);
    clearTimeout(job.timer);
    clearTimeout(job.expiry);
    job.controller.abort();
  }

  public cancelPending(): void {
    for (const file of this.reviews.keys()) this.forget(file);
  }

  public dispose(): void {
    this.cancelPending();
    for (const d of this.disposables) d.dispose();
  }

  private track(file: string, root: string, base: string, automatic: boolean): Review {
    this.forget(file);
    if (this.reviews.size >= MAX_TRACKED_FILES) this.forget(this.reviews.keys().next().value!);
    const job = {
      root, base, automatic, controller: new AbortController(),
      expiry: setTimeout(() => this.forget(file), EXPIRY_MS),
    };
    this.reviews.set(file, job);
    return job;
  }

  private saved(doc: vscode.TextDocument): void {
    if (!isBslDocument(doc)) return;
    const file = doc.uri.fsPath;
    const history = this.deps.localHistory;
    const previous = history.getRevision(file);
    const job = this.reviews.get(file);
    const base = job?.automatic ? history.getRevision(file, job.base) : previous;
    const saved = history.recordSnapshot(file, doc.getText(), base?.id);
    const root = reviewRoot(doc);
    const cfg = getConfig();
    if (!root || cfg.backgroundReviewMode !== 'onSave' || !cfg.enableTools) return;
    if (saved === previous && !job?.controller.signal.aborted) return;
    if (!base || saved.sha256 === base.sha256) {
      this.forget(file);
      return;
    }
    const next = this.track(file, root, base.id, true);
    next.timer = setTimeout(() => {
      this.queued.set(file, doc);
      void this.drain();
    }, DEBOUNCE_MS);
  }

  // Serialize Save All requests. A manual review goes straight to run().
  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      for (const [file, doc] of this.queued) {
        this.queued.delete(file);
        const job = this.reviews.get(file);
        if (!job || job.controller.signal.aborted) continue;
        // A provider waiting for credentials must not hold the queue after cancellation.
        const cancelled = new Promise<void>(resolve => {
          job.controller.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        await Promise.race([this.run(doc, job), cancelled]);
      }
    } finally {
      this.draining = false;
    }
  }

  public async reviewDocument(doc: vscode.TextDocument): Promise<void> {
    const root = reviewRoot(doc);
    if (!root) {
      void vscode.window.showInformationMessage('Откройте файл выбранного проекта для анализа изменений.');
      return;
    }
    const file = doc.uri.fsPath;
    const history = this.deps.localHistory;
    if (!history.getRevision(file)) history.recordSnapshot(file, doc.getText());
    const pending = this.reviews.get(file);
    const base = pending?.automatic ? pending.base : (doc.isDirty ? 'latest' : 'previous');
    await this.run(doc, this.track(file, root, base, false));
  }

  private async run(doc: vscode.TextDocument, job: Review): Promise<void> {
    const { root, controller, automatic } = job;
    const file = doc.uri.fsPath;
    const relPath = path.relative(root, file).split(path.sep).join('/');
    const profile = this.deps.tokenManager.profile;
    const valid = () => !controller.signal.aborted && reviewRoot(doc) === root &&
      this.deps.tokenManager.profile === profile && (!automatic || !doc.isDirty);
    try {
      if (!valid()) return;
      const cfg = getConfig();
      if (automatic && cfg.backgroundReviewMode !== 'onSave') return;
      if (cfg.backgroundReviewMode === 'disabled' || !cfg.enableTools || !profile.tools) {
        if (!automatic) void vscode.window.showWarningMessage('Для AI-маркеров включите ревью и инструменты модели.');
        return;
      }
      if (!(await this.deps.tokenManager.hasToken())) {
        if (valid() && !automatic) void vscode.window.showWarningMessage('Для AI-анализа нужен API-ключ выбранной модели.');
        return;
      }
      if (!valid()) return;
      const [skill, rules] = await Promise.all([
        this.deps.skillRegistry.getSkill('background-code-analysis', root),
        loadReviewRules(root),
      ]);
      if (!valid()) return;
      if (!skill) throw new Error('Навык background-code-analysis не найден.');

      const analyze = async () => {
        if (!valid()) return;
        const summary = await this.deps.skillRunner.runHeadless(skill, {
          project_name: path.basename(root),
          relative_file_path: relPath,
          absolute_file_path: file,
          from_revision_id: job.base,
          allowed_severities: 'error, warning, info',
          user_rules: rules,
        }, controller.signal, 12);
        if (!valid() || automatic) return;
        const count = this.deps.aiMarkers.getMarkers(file).length;
        void vscode.window.showInformationMessage(count
          ? `AI-ревью ${relPath}. Замечаний в панели «Проблемы» — ${count}.`
          : `AI-ревью ${relPath}. Замечаний нет.${summary ? ' ' + summary.slice(0, 120) : ''}`);
      };
      if (automatic) {
        await analyze();
      } else {
        await vscode.window.withProgress({
          location: vscode.ProgressLocation.Notification,
          title: `Кент · AI-анализ изменений ${relPath}…`,
          cancellable: true,
        }, async (_, token) => {
          const sub = token.onCancellationRequested(() => controller.abort());
          try {
            await analyze();
          } finally {
            sub.dispose();
          }
        });
      }
    } catch (err) {
      if (valid() && !automatic) {
        void vscode.window.showErrorMessage(`Ошибка AI-анализа ${relPath}. ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      // A late completion must not remove a new job or a base kept across unsaved edits.
      if (this.reviews.get(file) === job && !(automatic && controller.signal.aborted && doc.isDirty)) {
        this.forget(file);
      }
    }
  }
}
