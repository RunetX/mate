import * as vscode from 'vscode';
import { ModelRouter } from '../api/modelRouter';
import { BudgetResponse, NaparnikApiError } from '../api/types';
import { TokenManager } from '../auth/tokenManager';
import { getConfig } from '../config';

function formatResetTime(iso: string | null): string {
  if (!iso) {
    return 'окно не активно';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export class BudgetStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly client: ModelRouter,
    private readonly tokenManager: TokenManager,
  ) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.item.show();

    this.tokenManager.onDidChangeToken(() => {
      void this.refresh();
    });

    this.restartTimer();
    void this.refresh();
  }

  public restartTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
    const minutes = getConfig().budgetRefreshMinutes;
    this.timer = setInterval(() => {
      void this.refresh();
    }, minutes * 60 * 1000);
  }

  public async refresh(): Promise<BudgetResponse | undefined> {
    const selection = this.client.signal;
    const ready = await this.tokenManager.hasToken();
    if (selection.aborted) return;
    if (!this.client.native) {
      this.item.text = '$(hubot) Кент · ' + this.client.profile.name.replaceAll('$', '') + (ready ? '' : ' · нет ключа');
      this.item.tooltip = this.client.label + (this.client.profile.tools ? ' · Инструменты' : ' · Только текст') +
        '\nВыбрать модель для чата, команд и фоновых запросов';
      this.item.command = 'mate1c.selectModel';
      this.item.backgroundColor = undefined;
      return;
    }
    if (!ready) {
      this.item.text = '$(sparkle) Кент: нет ключа';
      this.item.tooltip = 'Нажмите, чтобы задать API-ключ code.1c.ai';
      this.item.command = 'mate1c.setApiKey';
      this.item.backgroundColor = undefined;
      return undefined;
    }

    this.item.command = 'mate1c.refreshBudget';
    try {
      const budget = await this.client.getBudget();
      if (selection.aborted) return;
      const p5h = Math.round(budget.limits.sliding_5h.used_percent);
      const pWeek = Math.round(budget.limits.weekly.used_percent);

      this.item.text = `$(sparkle) Кент: 5ч ${p5h}% | нед ${pWeek}%`;
      this.item.tooltip = new vscode.MarkdownString(
        [
          '**Кент — Лимиты использования**',
          '',
          `- **5-часовое окно:** ${budget.limits.sliding_5h.used_percent.toFixed(1)}% (сброс: ${formatResetTime(budget.limits.sliding_5h.resets_at)})`,
          `- **Недельный лимит:** ${budget.limits.weekly.used_percent.toFixed(1)}% (сброс: ${formatResetTime(budget.limits.weekly.resets_at)})`,
          '',
          '_Нажмите для обновления_',
        ].join('\n'),
      );

      if (p5h >= 90 || pWeek >= 90) {
        this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
      } else {
        this.item.backgroundColor = undefined;
      }

      return budget;
    } catch (err) {
      if (selection.aborted) return;
      if (err instanceof NaparnikApiError && err.statusCode === 401) {
        this.item.text = '$(warning) Кент: неверный ключ';
        this.item.tooltip = err.message;
        this.item.command = 'mate1c.setApiKey';
        this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
      } else {
        this.item.text = '$(sparkle) Кент: ошибка сети';
        this.item.tooltip = err instanceof Error ? err.message : String(err);
        this.item.backgroundColor = undefined;
      }
      return undefined;
    }
  }

  public dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
    this.item.dispose();
  }
}
