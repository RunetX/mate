import * as vscode from 'vscode';
import { NaparnikClient } from '../api/client';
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
    private readonly client: NaparnikClient,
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
    if (!(await this.tokenManager.hasToken())) {
      this.item.text = '$(sparkle) 1С:Напарник: нет ключа';
      this.item.tooltip = 'Нажмите, чтобы задать API-ключ 1С:Напарник';
      this.item.command = 'naparnik.setApiKey';
      this.item.backgroundColor = undefined;
      return undefined;
    }

    this.item.command = 'naparnik.refreshBudget';
    try {
      const budget = await this.client.getBudget();
      const p5h = Math.round(budget.limits.sliding_5h.used_percent);
      const pWeek = Math.round(budget.limits.weekly.used_percent);

      this.item.text = `$(sparkle) Напарник: 5ч ${p5h}% | нед ${pWeek}%`;
      this.item.tooltip = new vscode.MarkdownString(
        [
          '**1С:Напарник — Лимиты использования**',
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
      if (err instanceof NaparnikApiError && err.statusCode === 401) {
        this.item.text = '$(warning) 1С:Напарник: неверный ключ';
        this.item.tooltip = err.message;
        this.item.command = 'naparnik.setApiKey';
        this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
      } else {
        this.item.text = '$(sparkle) Напарник: ошибка сети';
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
