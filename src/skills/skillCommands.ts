import * as vscode from 'vscode';
import { AI_MARKER_SOURCE, AiMarkersManager } from '../analysis/aiMarkersManager';
import { BackgroundReviewService } from '../analysis/backgroundReview';
import { NaparnikClient } from '../api/client';
import { TokenManager } from '../auth/tokenManager';
import { getRelativePath } from '../context/editorContext';
import { inspect1CWorkspace } from '../context/workspaceContext';
import { SkillRegistry } from './skillRegistry';
import { SkillRunner } from './skillRunner';

interface GitRepositoryLike {
  rootUri: vscode.Uri;
  inputBox: { value: string };
}

interface GitExtensionApiLike {
  repositories: GitRepositoryLike[];
}

export interface SkillCommandsDeps {
  client: NaparnikClient;
  tokenManager: TokenManager;
  skillRegistry: SkillRegistry;
  skillRunner: SkillRunner;
  aiMarkers: AiMarkersManager;
  backgroundReview: BackgroundReviewService;
}

export class SkillCommands {
  constructor(private readonly deps: SkillCommandsDeps) {}

  private getWorkspaceRoot(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  private async ensureAuth(): Promise<boolean> {
    if (await this.deps.tokenManager.hasToken()) {
      return true;
    }
    const action = await vscode.window.showWarningMessage(
      'Для работы 1С:Напарник необходимо указать API-ключ.',
      'Задать API-ключ',
    );
    if (action === 'Задать API-ключ') {
      return this.deps.tokenManager.promptForToken(async () => {
        await this.deps.client.getBudget();
      });
    }
    return false;
  }

  private getActiveGitRepository(sourceControl?: vscode.SourceControl): GitRepositoryLike | undefined {
    const gitExt = vscode.extensions.getExtension<{ getAPI(version: 1): GitExtensionApiLike }>(
      'vscode.git',
    );
    if (!gitExt?.isActive) {
      return undefined;
    }
    const api = gitExt.exports?.getAPI?.(1);
    const repos = api?.repositories ?? [];
    if (repos.length === 0) {
      return undefined;
    }
    if (sourceControl?.rootUri) {
      const matched = repos.find(
        (r) => r.rootUri.fsPath.toLowerCase() === sourceControl.rootUri?.fsPath.toLowerCase(),
      );
      if (matched) {
        return matched;
      }
    }
    return repos[0];
  }

  /**
   * Generates a commit message for staged changes via `git-commit` skill and inserts it into VS Code SCM inputBox.
   */
  public async generateCommitMessage(sourceControl?: vscode.SourceControl): Promise<void> {
    const workspaceRoot = this.getWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('Откройте рабочее пространство с Git-репозиторием.');
      return;
    }
    if (!(await this.ensureAuth())) {
      return;
    }

    const skill = await this.deps.skillRegistry.getSkill('git-commit', workspaceRoot);
    if (!skill) {
      vscode.window.showErrorMessage('Встроенный навык git-commit не найден.');
      return;
    }

    const repo = this.getActiveGitRepository(sourceControl);
    const existingDraft = repo?.inputBox.value?.trim() ?? '';

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: '1С:Напарник: генерация сообщения коммита...',
        cancellable: true,
      },
      async (_progress, token) => {
        const ac = new AbortController();
        const sub = token.onCancellationRequested(() => ac.abort());
        try {
          const message = await this.deps.skillRunner.runHeadless(
            skill,
            {
              working_directory: repo?.rootUri.fsPath ?? workspaceRoot,
              user_text: existingDraft || '(не указан)',
            },
            ac.signal,
          );
          if (ac.signal.aborted) {
            return;
          }
          const clean = message.replace(/^```[^\n]*\r?\n|\r?\n```$/g, '').trim();
          if (!clean) {
            vscode.window.showWarningMessage('Ассистент вернул пустое сообщение коммита.');
            return;
          }
          if (repo) {
            repo.inputBox.value = clean;
            vscode.window.showInformationMessage('Сообщение коммита сгенерировано в поле Source Control.');
          } else {
            await vscode.env.clipboard.writeText(clean);
            vscode.window.showInformationMessage(
              `Сообщение коммита скопировано в буфер обмена: ${clean.split(/\r?\n/)[0]}`,
            );
          }
        } catch (err) {
          if (!ac.signal.aborted) {
            vscode.window.showErrorMessage(
              `Ошибка генерации сообщения коммита: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        } finally {
          sub.dispose();
        }
      },
    );
  }

  /**
   * Runs `git-review` skill in the chat panel.
   */
  public async reviewGitChanges(): Promise<void> {
    const workspaceRoot = this.getWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('Откройте рабочее пространство с Git-репозиторием.');
      return;
    }
    if (!(await this.ensureAuth())) {
      return;
    }
    const skill = await this.deps.skillRegistry.getSkill('git-review', workspaceRoot);
    if (!skill) {
      vscode.window.showErrorMessage('Навык git-review не найден.');
      return;
    }
    await this.deps.skillRunner.runInChat(
      skill,
      { working_directory: workspaceRoot },
      'Git: ревью текущих изменений (git-review)',
    );
  }

  /**
   * Runs `git-secrets-scan` skill in the chat panel.
   */
  public async scanGitSecrets(): Promise<void> {
    const workspaceRoot = this.getWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('Откройте рабочее пространство с Git-репозиторием.');
      return;
    }
    if (!(await this.ensureAuth())) {
      return;
    }
    const skill = await this.deps.skillRegistry.getSkill('git-secrets-scan', workspaceRoot);
    if (!skill) {
      vscode.window.showErrorMessage('Навык git-secrets-scan не найден.');
      return;
    }
    await this.deps.skillRunner.runInChat(
      skill,
      { working_directory: workspaceRoot },
      'Git: проверка staged-изменений на секреты (git-secrets-scan)',
    );
  }

  /**
   * Prompts for commit hash/range (default HEAD) and runs `git-impact-analysis`.
   */
  public async analyzeGitImpact(): Promise<void> {
    const workspaceRoot = this.getWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('Откройте рабочее пространство с Git-репозиторием.');
      return;
    }
    if (!(await this.ensureAuth())) {
      return;
    }
    const commits = await vscode.window.showInputBox({
      title: '1С:Напарник — Анализ влияния коммитов',
      prompt: 'Укажите хеш коммита или диапазон (например, HEAD или HEAD~3..HEAD)',
      value: 'HEAD',
      ignoreFocusOut: true,
    });
    if (!commits?.trim()) {
      return;
    }
    const skill = await this.deps.skillRegistry.getSkill('git-impact-analysis', workspaceRoot);
    if (!skill) {
      vscode.window.showErrorMessage('Навык git-impact-analysis не найден.');
      return;
    }
    await this.deps.skillRunner.runInChat(
      skill,
      { working_directory: workspaceRoot, commit_hashes: commits.trim() },
      `Git: анализ влияния ${commits.trim()} (git-impact-analysis)`,
    );
  }

  /**
   * Explains git blame history for the selected lines in the active editor.
   */
  public async explainGitBlame(): Promise<void> {
    const workspaceRoot = this.getWorkspaceRoot();
    const editor = vscode.window.activeTextEditor;
    if (!workspaceRoot || !editor) {
      vscode.window.showInformationMessage('Откройте файл в рабочем пространстве для анализа git blame.');
      return;
    }
    if (!(await this.ensureAuth())) {
      return;
    }
    const skill = await this.deps.skillRegistry.getSkill('git-blame-explain', workspaceRoot);
    if (!skill) {
      vscode.window.showErrorMessage('Навык git-blame-explain не найден.');
      return;
    }
    const relPath = getRelativePath(editor.document.uri);
    const startLine = editor.selection.start.line + 1;
    const endLine = Math.max(startLine, editor.selection.end.line + 1);

    await this.deps.skillRunner.runInChat(
      skill,
      {
        working_directory: workspaceRoot,
        file_path: relPath,
        start_line: String(startLine),
        end_line: String(endLine),
      },
      `Git Blame: ${relPath}:${startLine}-${endLine}`,
    );
  }

  /**
   * Checks a draft commit message against project history via `git-commit-message-check`.
   */
  public async checkCommitMessage(sourceControl?: vscode.SourceControl): Promise<void> {
    const workspaceRoot = this.getWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('Откройте рабочее пространство с Git-репозиторием.');
      return;
    }
    if (!(await this.ensureAuth())) {
      return;
    }
    const repo = this.getActiveGitRepository(sourceControl);
    const draft =
      repo?.inputBox.value?.trim() ||
      (await vscode.window.showInputBox({
        title: '1С:Напарник — Проверка сообщения коммита',
        prompt: 'Введите черновик сообщения коммита для проверки по стилю проекта',
        ignoreFocusOut: true,
      }))?.trim();
    if (!draft) {
      return;
    }
    const skill = await this.deps.skillRegistry.getSkill('git-commit-message-check', workspaceRoot);
    if (!skill) {
      vscode.window.showErrorMessage('Навык git-commit-message-check не найден.');
      return;
    }
    await this.deps.skillRunner.runInChat(
      skill,
      { working_directory: workspaceRoot, draft_message: draft },
      'Git: проверка черновика сообщения коммита',
    );
  }

  /**
   * Runs `triage-problems` skill in chat to prioritize diagnostics and AI markers across the project.
   */
  public async triageProblems(): Promise<void> {
    const workspaceRoot = this.getWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('Откройте рабочее пространство для анализа проблем.');
      return;
    }
    if (!(await this.ensureAuth())) {
      return;
    }
    const skill = await this.deps.skillRegistry.getSkill('triage-problems', workspaceRoot);
    if (!skill) {
      vscode.window.showErrorMessage('Навык triage-problems не найден.');
      return;
    }
    await this.deps.skillRunner.runInChat(
      skill,
      { working_directory: workspaceRoot },
      'Triage: приоритизация проблем проекта 1С',
    );
  }

  /**
   * Lets the user choose a 1C metadata object and runs `explain-object` skill in chat.
   */
  public async explain1CObject(): Promise<void> {
    const workspaceRoot = this.getWorkspaceRoot();
    if (!workspaceRoot) {
      vscode.window.showWarningMessage('Откройте проект 1С для обзора объектов конфигурации.');
      return;
    }
    if (!(await this.ensureAuth())) {
      return;
    }
    const skill = await this.deps.skillRegistry.getSkill('explain-object', workspaceRoot);
    if (!skill) {
      vscode.window.showErrorMessage('Навык explain-object не найден.');
      return;
    }

    let objectName: string | undefined;
    const summary = await inspect1CWorkspace(workspaceRoot, 200);
    const items: Array<{ label: string; description: string }> = [];
    for (const [kind, names] of Object.entries(summary.metadataKinds)) {
      for (const name of names) {
        items.push({ label: `${kind}.${name}`, description: kind });
      }
    }

    if (items.length > 0) {
      const picked = await vscode.window.showQuickPick(items, {
        title: '1С:Напарник — Выберите объект конфигурации 1С',
        placeHolder: 'Например, Catalogs.Номенклатура или CommonModules.ОбщегоНазначения',
      });
      objectName = picked?.label;
    } else {
      objectName = await vscode.window.showInputBox({
        title: '1С:Напарник — Объяснить объект конфигурации 1С',
        prompt: 'Введите имя объекта (например, Справочник.Номенклатура)',
        ignoreFocusOut: true,
      });
    }

    if (!objectName?.trim()) {
      return;
    }

    await this.deps.skillRunner.runInChat(
      skill,
      { working_directory: workspaceRoot, object_name: objectName.trim() },
      `Обзор объекта 1С: ${objectName.trim()}`,
    );
  }

  /**
   * Explains a VS Code diagnostic or AI marker without editing code (`explain-marker`).
   */
  public async explainDiagnostic(
    uri?: vscode.Uri,
    diagnostic?: vscode.Diagnostic,
  ): Promise<void> {
    const target = this.resolveDiagnosticTarget(uri, diagnostic);
    if (!target) {
      vscode.window.showInformationMessage('На текущей строке нет диагностик для объяснения.');
      return;
    }
    if (!(await this.ensureAuth())) {
      return;
    }
    const workspaceRoot = this.getWorkspaceRoot();
    const skill = await this.deps.skillRegistry.getSkill('explain-marker', workspaceRoot);
    if (!skill) {
      vscode.window.showErrorMessage('Навык explain-marker не найден.');
      return;
    }

    const relPath = getRelativePath(target.uri);
    const line = target.diagnostic.range.start.line + 1;
    await this.deps.skillRunner.runInChat(
      skill,
      {
        file_path: relPath,
        line: String(line),
        problem_messages: `[${target.diagnostic.source ?? 'diagnostic'}] ${target.diagnostic.message}`,
      },
      `Объяснить проблему: ${relPath}:${line}`,
    );
  }

  /**
   * Fixes a VS Code diagnostic (`quick-fix-problem`) or an AI marker (`quick-fix-ai-marker`).
   */
  public async quickFixDiagnostic(
    uri?: vscode.Uri,
    diagnostic?: vscode.Diagnostic,
  ): Promise<void> {
    const target = this.resolveDiagnosticTarget(uri, diagnostic);
    if (!target) {
      vscode.window.showInformationMessage('На текущей строке нет диагностик для исправления.');
      return;
    }
    if (!(await this.ensureAuth())) {
      return;
    }
    const workspaceRoot = this.getWorkspaceRoot();
    const relPath = getRelativePath(target.uri);
    const line = target.diagnostic.range.start.line + 1;

    const aiRecord =
      target.diagnostic.source === AI_MARKER_SOURCE
        ? this.deps.aiMarkers.findMarkerForDiagnostic(target.uri, target.diagnostic)
        : undefined;

    if (aiRecord) {
      const skill = await this.deps.skillRegistry.getSkill('quick-fix-ai-marker', workspaceRoot);
      if (!skill) {
        vscode.window.showErrorMessage('Навык quick-fix-ai-marker не найден.');
        return;
      }
      await this.deps.skillRunner.runInChat(
        skill,
        {
          file_path: relPath,
          line: String(line),
          marker_id: aiRecord.id,
          problem_messages: aiRecord.message,
          marker_details: aiRecord.details ?? '(нет)',
          action_prompt: aiRecord.actionPrompt ?? 'Исправь замечание аккуратной правкой.',
        },
        `AI Quick Fix: ${relPath}:${line}`,
      );
      return;
    }

    const skill = await this.deps.skillRegistry.getSkill('quick-fix-problem', workspaceRoot);
    if (!skill) {
      vscode.window.showErrorMessage('Навык quick-fix-problem не найден.');
      return;
    }
    await this.deps.skillRunner.runInChat(
      skill,
      {
        file_path: relPath,
        line: String(line),
        problem_messages: `[${target.diagnostic.source ?? 'diagnostic'}] ${target.diagnostic.message}`,
      },
      `Quick Fix: ${relPath}:${line}`,
    );
  }

  /**
   * Dismisses a specific AI marker from the Problems panel.
   */
  public dismissAiMarker(uri?: vscode.Uri, diagnostic?: vscode.Diagnostic): void {
    const target = this.resolveDiagnosticTarget(uri, diagnostic);
    if (!target) {
      return;
    }
    const rec = this.deps.aiMarkers.findMarkerForDiagnostic(target.uri, target.diagnostic);
    if (rec) {
      this.deps.aiMarkers.deleteMarkers(target.uri.fsPath, { ids: [rec.id] });
    } else {
      this.deps.aiMarkers.deleteMarkers(target.uri.fsPath, {
        lines: [target.diagnostic.range.start.line + 1],
      });
    }
  }

  private resolveDiagnosticTarget(
    uri?: vscode.Uri,
    diagnostic?: vscode.Diagnostic,
  ): { uri: vscode.Uri; diagnostic: vscode.Diagnostic } | undefined {
    if (uri && diagnostic) {
      return { uri, diagnostic };
    }
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      return undefined;
    }
    const targetUri = uri ?? editor.document.uri;
    const diags = vscode.languages.getDiagnostics(targetUri);
    if (diags.length === 0) {
      return undefined;
    }
    const line = editor.selection.active.line;
    const onLine = diags.find((d) => d.range.start.line <= line && d.range.end.line >= line);
    return { uri: targetUri, diagnostic: onLine ?? diags[0] };
  }

  /**
   * Universal QuickPick launcher for all built-in and workspace `.naparnik/skills/<name>/SKILL.md` skills.
   */
  public async runSkillPicker(): Promise<void> {
    const workspaceRoot = this.getWorkspaceRoot();
    const skills = await this.deps.skillRegistry.listSkills(workspaceRoot);
    if (skills.length === 0) {
      vscode.window.showInformationMessage('Навыки SKILL.md не найдены.');
      return;
    }

    const picked = await vscode.window.showQuickPick(
      skills.map((s) => ({
        label: s.name,
        description: s.source === 'workspace' ? '(проект)' : '(встроенный)',
        detail: s.description,
        skill: s,
      })),
      {
        title: '1С:Напарник — Запустить навык (SKILL.md)',
        placeHolder: 'Выберите встроенный или проектный навык (.naparnik/skills/)',
        matchOnDescription: true,
        matchOnDetail: true,
      },
    );
    if (!picked) {
      return;
    }

    // Route specialized Git skills to their dedicated launchers for best UX
    switch (picked.skill.name) {
      case 'git-commit':
        await this.generateCommitMessage();
        return;
      case 'git-review':
        await this.reviewGitChanges();
        return;
      case 'git-secrets-scan':
        await this.scanGitSecrets();
        return;
      case 'git-impact-analysis':
        await this.analyzeGitImpact();
        return;
      case 'git-blame-explain':
        await this.explainGitBlame();
        return;
      case 'git-commit-message-check':
        await this.checkCommitMessage();
        return;
      case 'triage-problems':
        await this.triageProblems();
        return;
      case 'explain-object':
        await this.explain1CObject();
        return;
      case 'explain-marker':
        await this.explainDiagnostic();
        return;
      case 'quick-fix-problem':
      case 'quick-fix-ai-marker':
        await this.quickFixDiagnostic();
        return;
      case 'background-code-analysis': {
        const editor = vscode.window.activeTextEditor;
        if (editor) {
          await this.deps.backgroundReview.reviewDocument(editor.document);
        } else {
          vscode.window.showInformationMessage('Откройте файл для AI-анализа последних изменений.');
        }
        return;
      }
    }

    if (!(await this.ensureAuth())) {
      return;
    }

    const editor = vscode.window.activeTextEditor;
    const vars: Record<string, string> = {
      working_directory: workspaceRoot ?? '',
      file_path: editor ? getRelativePath(editor.document.uri) : '',
      start_line: editor ? String(editor.selection.start.line + 1) : '',
      end_line: editor ? String(editor.selection.end.line + 1) : '',
      selected_text: editor ? editor.document.getText(editor.selection) : '',
    };

    await this.deps.skillRunner.runInChat(picked.skill, vars, `Навык: ${picked.skill.name}`);
  }
}
