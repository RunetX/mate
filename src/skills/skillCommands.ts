import * as vscode from 'vscode';
import { NaparnikClient } from '../api/client';
import { TokenManager } from '../auth/tokenManager';
import { getRelativePath } from '../context/editorContext';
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
