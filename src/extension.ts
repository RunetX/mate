import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { AiMarkersManager } from './analysis/aiMarkersManager';
import { BackgroundReviewService } from './analysis/backgroundReview';
import { NaparnikClient } from './api/client';
import { TokenManager } from './auth/tokenManager';
import { ChatController } from './chat/chatController';
import { ChatViewProvider } from './chat/chatViewProvider';
import { getConfig } from './config';
import { NaparnikCodeActionProvider } from './editor/codeActionProvider';
import { CodeCommands } from './editor/codeCommands';
import { DiffPreviewManager } from './editor/diffPreview';
import { NaparnikInlineCompletionProvider } from './editor/inlineCompletion';
import { SkillCommands } from './skills/skillCommands';
import { SkillRegistry } from './skills/skillRegistry';
import { SkillRunner } from './skills/skillRunner';
import { BudgetStatusBar } from './status/budgetStatusBar';
import { createEditTools } from './tools/editTools';
import { EditRollbackStack, FileModificationTracker, ReadOnlyPathGuard } from './tools/fileTracker';
import { createGitTools } from './tools/gitTools';
import { createIdeTools, NavigationHistoryTracker } from './tools/ideTools';
import { createLocalHistoryTools, LocalHistoryStore } from './tools/localHistoryTools';
import { createMetadataEditTools } from './tools/metadataEditTools';
import { createOneCTools } from './tools/oneCTools';
import { ToolRegistry } from './tools/registry';
import { createWorkspaceTools } from './tools/workspaceTools';

export function activate(context: vscode.ExtensionContext): void {
  const tokenManager = new TokenManager(context.secrets);
  const client = new NaparnikClient({
    getBaseUrl: () => getConfig().apiBaseUrl,
    getToken: () => tokenManager.getToken(),
    getApiMode: () => getConfig().apiMode,
    getUiLanguage: () => getConfig().uiLanguage,
  });

  const diffPreview = new DiffPreviewManager();
  const budgetStatusBar = new BudgetStatusBar(client, tokenManager);
  const fileTracker = new FileModificationTracker();
  const rollbackStack = new EditRollbackStack();
  const readOnlyGuard = new ReadOnlyPathGuard(() => getConfig().readOnlyPaths);
  const localHistory = new LocalHistoryStore();
  const aiMarkers = new AiMarkersManager();
  const navTracker = new NavigationHistoryTracker();

  const editToolsDeps = {
    diffPreview,
    fileTracker,
    rollbackStack,
    readOnlyGuard,
  };

  const readLiveContent = async (fullPath: string): Promise<string> => {
    const norm = path.resolve(fullPath).toLowerCase();
    const openDoc = vscode.workspace.textDocuments.find(
      (d) => d.uri.scheme === 'file' && path.resolve(d.uri.fsPath).toLowerCase() === norm,
    );
    if (openDoc) {
      return openDoc.getText();
    }
    return fs.readFile(fullPath, 'utf8');
  };

  const toolRegistry = new ToolRegistry();
  for (const tool of createWorkspaceTools(fileTracker)) {
    toolRegistry.register(tool);
  }
  for (const tool of createEditTools(editToolsDeps)) {
    toolRegistry.register(tool);
  }
  for (const tool of createGitTools()) {
    toolRegistry.register(tool);
  }
  for (const tool of createOneCTools()) {
    toolRegistry.register(tool);
  }
  for (const tool of createMetadataEditTools(editToolsDeps)) {
    toolRegistry.register(tool);
  }
  for (const tool of createLocalHistoryTools(localHistory, readLiveContent)) {
    toolRegistry.register(tool);
  }
  for (const tool of aiMarkers.createTools()) {
    toolRegistry.register(tool);
  }
  for (const tool of createIdeTools(navTracker)) {
    toolRegistry.register(tool);
  }

  const refreshBudgetSoon = () => {
    void budgetStatusBar.refresh();
  };

  const skillRegistry = new SkillRegistry(path.join(context.extensionPath, 'media', 'skills'));

  const chatController = new ChatController(
    client,
    tokenManager,
    toolRegistry,
    diffPreview,
    refreshBudgetSoon,
    {
      rollbackStack,
      fileTracker,
      skillRegistry,
    },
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

  const skillRunner = new SkillRunner({
    client,
    toolRegistry,
    chatController,
    chatViewProvider,
    onApiActivity: refreshBudgetSoon,
  });
  const backgroundReview = new BackgroundReviewService({
    tokenManager,
    skillRegistry,
    skillRunner,
    localHistory,
    aiMarkers,
  });
  const skillCommands = new SkillCommands({
    client,
    tokenManager,
    skillRegistry,
    skillRunner,
    aiMarkers,
    backgroundReview,
  });
  chatController.setSkillInvoker((name, extraInput) =>
    skillCommands.runSkillByName(name, extraInput),
  );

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
    aiMarkers,
    backgroundReview,
    navTracker,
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
      if (
        e.affectsConfiguration('naparnik.apiMode') ||
        e.affectsConfiguration('naparnik.apiBaseUrl')
      ) {
        void chatController.refreshConversations();
      }
      if (
        e.affectsConfiguration('naparnik.toolApprovalMode') ||
        e.affectsConfiguration('naparnik.autoApproveAllTools') ||
        e.affectsConfiguration('naparnik.autoApproveReadOnlyTools')
      ) {
        chatController.syncConfig();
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
    vscode.commands.registerCommand('naparnik.runSkill', () => skillCommands.runSkillPicker()),
    vscode.commands.registerCommand(
      'naparnik.gitGenerateCommitMessage',
      (scm?: vscode.SourceControl) => skillCommands.generateCommitMessage(scm),
    ),
    vscode.commands.registerCommand('naparnik.gitReviewChanges', () =>
      skillCommands.reviewGitChanges(),
    ),
    vscode.commands.registerCommand('naparnik.gitSecretsScan', () =>
      skillCommands.scanGitSecrets(),
    ),
    vscode.commands.registerCommand('naparnik.gitImpactAnalysis', () =>
      skillCommands.analyzeGitImpact(),
    ),
    vscode.commands.registerCommand('naparnik.gitBlameExplain', () =>
      skillCommands.explainGitBlame(),
    ),
    vscode.commands.registerCommand(
      'naparnik.gitCheckCommitMessage',
      (scm?: vscode.SourceControl) => skillCommands.checkCommitMessage(scm),
    ),
    vscode.commands.registerCommand('naparnik.reviewRecentChanges', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showInformationMessage('Откройте файл для AI-анализа последних изменений.');
        return;
      }
      await backgroundReview.reviewDocument(editor.document);
    }),
    vscode.commands.registerCommand('naparnik.clearAiMarkers', () => {
      aiMarkers.clearAll();
      vscode.window.showInformationMessage('Все AI-маркеры 1С:Напарника очищены.');
    }),
    vscode.commands.registerCommand('naparnik.triageProblems', () =>
      skillCommands.triageProblems(),
    ),
    vscode.commands.registerCommand('naparnik.explain1CObject', () =>
      skillCommands.explain1CObject(),
    ),
    vscode.commands.registerCommand(
      'naparnik.explainDiagnostic',
      (uri?: vscode.Uri, diagnostic?: vscode.Diagnostic) =>
        skillCommands.explainDiagnostic(uri, diagnostic),
    ),
    vscode.commands.registerCommand(
      'naparnik.quickFixDiagnostic',
      (uri?: vscode.Uri, diagnostic?: vscode.Diagnostic) =>
        skillCommands.quickFixDiagnostic(uri, diagnostic),
    ),
    vscode.commands.registerCommand(
      'naparnik.dismissAiMarker',
      (uri?: vscode.Uri, diagnostic?: vscode.Diagnostic) =>
        skillCommands.dismissAiMarker(uri, diagnostic),
    ),
    vscode.commands.registerCommand('naparnik.explainConsoleOutput', () =>
      skillCommands.explainConsoleOutput(),
    ),
    vscode.commands.registerCommand('naparnik.explainDebugStackFrame', () =>
      skillCommands.explainDebugStackFrame(),
    ),
    vscode.commands.registerCommand('naparnik.textRefine', () =>
      skillCommands.refineSelectedText(),
    ),
    vscode.commands.registerCommand('naparnik.openWorkmateRules', () =>
      chatController.openWorkmateRules(),
    ),
    vscode.commands.registerCommand('naparnik.addSelectionToChat', async () => {
      await chatViewProvider.reveal();
      await chatController.addSelectionToChat();
    }),
    vscode.commands.registerCommand(
      'naparnik.addFilesToChat',
      async (uri?: vscode.Uri, selectedUris?: vscode.Uri[]) => {
        const list =
          selectedUris && selectedUris.length > 0 ? selectedUris : uri ? [uri] : [];
        if (list.length === 0) {
          return;
        }
        await chatViewProvider.reveal();
        await chatController.addFilesToChat(list);
      },
    ),
    vscode.commands.registerCommand('naparnik.rollbackLastEdit', async () => {
      const pending = rollbackStack.peek();
      if (!pending) {
        vscode.window.showInformationMessage('Нет применённых AI-правок для отката.');
        return;
      }
      const confirm = await vscode.window.showWarningMessage(
        `Откатить последнюю AI-правку для "${pending.relativePath}" (${pending.description})?`,
        { modal: true },
        'Откатить',
      );
      if (confirm !== 'Откатить') {
        return;
      }
      const result = await rollbackStack.rollbackLast(fileTracker);
      if (result.ok) {
        vscode.window.showInformationMessage(result.message);
        if (result.entry?.existedBefore) {
          try {
            const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(result.entry.fullPath));
            await vscode.window.showTextDocument(doc, { preview: false });
          } catch {
            // File restored on disk; ignore editor reveal failure
          }
        }
      } else {
        vscode.window.showErrorMessage(result.message);
      }
    }),
  );
}

export function deactivate(): void {
  // All disposables are cleaned up via context.subscriptions
}
