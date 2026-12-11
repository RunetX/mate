import * as vscode from 'vscode';
import { NaparnikClient } from './api/client';
import { TokenManager } from './auth/tokenManager';
import { ChatController } from './chat/chatController';
import { ChatViewProvider } from './chat/chatViewProvider';
import { getConfig } from './config';
import { NaparnikCodeActionProvider } from './editor/codeActionProvider';
import { CodeCommands } from './editor/codeCommands';
import { DiffPreviewManager } from './editor/diffPreview';
import { NaparnikInlineCompletionProvider } from './editor/inlineCompletion';
import { BudgetStatusBar } from './status/budgetStatusBar';
import { createEditTools } from './tools/editTools';
import { ToolRegistry } from './tools/registry';
import { createWorkspaceTools } from './tools/workspaceTools';

export function activate(context: vscode.ExtensionContext): void {
  const tokenManager = new TokenManager(context.secrets);
  const client = new NaparnikClient({
    getBaseUrl: () => getConfig().apiBaseUrl,
    getToken: () => tokenManager.getToken(),
  });

  const diffPreview = new DiffPreviewManager();
  const budgetStatusBar = new BudgetStatusBar(client, tokenManager);

  const toolRegistry = new ToolRegistry();
  for (const tool of createWorkspaceTools()) {
    toolRegistry.register(tool);
  }
  for (const tool of createEditTools(diffPreview)) {
    toolRegistry.register(tool);
  }

  const refreshBudgetSoon = () => {
    void budgetStatusBar.refresh();
  };

  const chatController = new ChatController(
    client,
    tokenManager,
    toolRegistry,
    diffPreview,
    refreshBudgetSoon,
  );
  const chatViewProvider = new ChatViewProvider(context.extensionUri, chatController);

  const codeCommands = new CodeCommands({
    client,
    tokenManager,
    chatController,
    chatViewProvider,
    diffPreview,
    onApiActivity: refreshBudgetSoon,
  });

  const inlineProvider = new NaparnikInlineCompletionProvider(
    client,
    tokenManager,
    refreshBudgetSoon,
  );

  const bslSelector: vscode.DocumentSelector = [
    { language: 'bsl' },
    { language: 'os' },
    { pattern: '**/*.bsl' },
    { pattern: '**/*.os' },
  ];

  context.subscriptions.push(
    tokenManager,
    diffPreview,
    budgetStatusBar,
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chatViewProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.languages.registerCodeActionsProvider(
      bslSelector,
      new NaparnikCodeActionProvider(),
      { providedCodeActionKinds: NaparnikCodeActionProvider.providedCodeActionKinds },
    ),
    vscode.languages.registerInlineCompletionItemProvider(bslSelector, inlineProvider),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('naparnik.budgetRefreshMinutes')) {
        budgetStatusBar.restartTimer();
      }
      if (e.affectsConfiguration('naparnik.apiBaseUrl')) {
        void budgetStatusBar.refresh();
      }
    }),
    vscode.commands.registerCommand('naparnik.setApiKey', async () => {
      const ok = await tokenManager.promptForToken(async () => {
        await client.getBudget();
      });
      if (ok) {
        await budgetStatusBar.refresh();
      }
    }),
    vscode.commands.registerCommand('naparnik.clearApiKey', async () => {
      await tokenManager.clearToken();
      vscode.window.showInformationMessage('API-ключ 1С:Напарник удалён.');
    }),
    vscode.commands.registerCommand('naparnik.openChat', async () => {
      await chatViewProvider.reveal();
    }),
    vscode.commands.registerCommand('naparnik.newConversation', async () => {
      await chatViewProvider.reveal();
      chatController.startNewConversation();
    }),
    vscode.commands.registerCommand('naparnik.refreshBudget', async () => {
      const budget = await budgetStatusBar.refresh();
      if (budget) {
        vscode.window.showInformationMessage(
          `1С:Напарник — 5ч: ${budget.limits.sliding_5h.used_percent.toFixed(1)}%, неделя: ${budget.limits.weekly.used_percent.toFixed(1)}%`,
        );
      }
    }),
    vscode.commands.registerCommand('naparnik.generateCode', () => codeCommands.generateCode()),
    vscode.commands.registerCommand('naparnik.generateDocComment', () =>
      codeCommands.generateDocComment(),
    ),
    vscode.commands.registerCommand('naparnik.codeReview', () => codeCommands.codeReview()),
    vscode.commands.registerCommand('naparnik.explainCode', () => codeCommands.explainCode()),
    vscode.commands.registerCommand('naparnik.refactorCode', () => codeCommands.refactorCode()),
    vscode.commands.registerCommand('naparnik.triggerInlineCompletion', () =>
      inlineProvider.triggerManual(),
    ),
  );
}

export function deactivate(): void {
  // All disposables are cleaned up via context.subscriptions
}
