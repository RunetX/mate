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
import { createCfReadTool } from './tools/cfRead';
import { createCfWriteTools } from './tools/cfWrite';
import { createEditTools } from './tools/editTools';
import { EditRollbackStack, FileModificationTracker, ReadOnlyPathGuard } from './tools/fileTracker';
import { createGitTools } from './tools/gitTools';
import { createIdeTools, NavigationHistoryTracker } from './tools/ideTools';
import { createLocalHistoryTools, LocalHistoryStore } from './tools/localHistoryTools';
import { createMetadataEditTools } from './tools/metadataEditTools';
import { createOneCTools } from './tools/oneCTools';
import { ToolRegistry } from './tools/registry';
import { createWorkspaceTools } from './tools/workspaceTools';
import { registerUnwrapper } from './unwrapper/commands';
import { registerProjects } from './project/ui';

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
  const unwrapper = registerUnwrapper(context);
  toolRegistry.register(createCfReadTool(unwrapper));
  for (const tool of createCfWriteTools(unwrapper, readOnlyGuard)) {
    toolRegistry.register(tool);
  }
  for (const tool of createWorkspaceTools(fileTracker)) {
    toolRegistry.register(tool);
  }
  for (const tool of createEditTools(editToolsDeps)) {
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
  const currentProject = registerProjects(context, unwrapper, readOnlyGuard, toolRegistry, () => {
    chatController.cancelGeneration();
    void chatController.refreshWorkspaceMeta();
  });
  for (const tool of createGitTools(currentProject)) toolRegistry.register(tool);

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
      if (e.affectsConfiguration('mate1c.budgetRefreshMinutes')) {
        budgetStatusBar.restartTimer();
      }
      if (e.affectsConfiguration('mate1c.apiBaseUrl')) {
        void budgetStatusBar.refresh();
      }
      if (
        e.affectsConfiguration('mate1c.apiMode') ||
        e.affectsConfiguration('mate1c.apiBaseUrl')
      ) {
        void chatController.refreshConversations();
      }
      if (
        e.affectsConfiguration('mate1c.toolApprovalMode') ||
        e.affectsConfiguration('mate1c.autoApproveAllTools') ||
        e.affectsConfiguration('mate1c.autoApproveReadOnlyTools')
      ) {
        chatController.syncConfig();
      }
    }),
    vscode.commands.registerCommand('mate1c.setApiKey', async () => {
      const ok = await tokenManager.promptForToken(async () => {
        await client.getBudget();
      });
      if (ok) {
        await budgetStatusBar.refresh();
      }
    }),
    vscode.commands.registerCommand('mate1c.clearApiKey', async () => {
      await tokenManager.clearToken();
      vscode.window.showInformationMessage('API-ключ code.1c.ai удалён.');
    }),
    vscode.commands.registerCommand('mate1c.openChat', async () => {
      await chatViewProvider.reveal();
    }),
    vscode.commands.registerCommand('mate1c.newConversation', async () => {
      await chatViewProvider.reveal();
      chatController.startNewConversation();
    }),
    vscode.commands.registerCommand('mate1c.refreshBudget', async () => {
      const budget = await budgetStatusBar.refresh();
      if (budget) {
        vscode.window.showInformationMessage(
          `Кент — 5ч: ${budget.limits.sliding_5h.used_percent.toFixed(1)}%, неделя: ${budget.limits.weekly.used_percent.toFixed(1)}%`,
        );
      }
    }),
    vscode.commands.registerCommand('mate1c.generateCode', () => codeCommands.generateCode()),
    vscode.commands.registerCommand('mate1c.generateDocComment', () =>
      codeCommands.generateDocComment(),
    ),
    vscode.commands.registerCommand('mate1c.codeReview', () => codeCommands.codeReview()),
    vscode.commands.registerCommand('mate1c.explainCode', () => codeCommands.explainCode()),
    vscode.commands.registerCommand('mate1c.refactorCode', () => codeCommands.refactorCode()),
    vscode.commands.registerCommand('mate1c.triggerInlineCompletion', () =>
      inlineProvider.triggerManual(),
    ),
    vscode.commands.registerCommand('mate1c.runSkill', () => skillCommands.runSkillPicker()),
    vscode.commands.registerCommand(
      'mate1c.gitGenerateCommitMessage',
      (scm?: vscode.SourceControl) => skillCommands.generateCommitMessage(scm),
    ),
    vscode.commands.registerCommand('mate1c.gitReviewChanges', () =>
      skillCommands.reviewGitChanges(),
    ),
    vscode.commands.registerCommand('mate1c.gitSecretsScan', () =>
      skillCommands.scanGitSecrets(),
    ),
    vscode.commands.registerCommand('mate1c.gitImpactAnalysis', () =>
      skillCommands.analyzeGitImpact(),
    ),
    vscode.commands.registerCommand('mate1c.gitBlameExplain', () =>
      skillCommands.explainGitBlame(),
    ),
    vscode.commands.registerCommand(
      'mate1c.gitCheckCommitMessage',
      (scm?: vscode.SourceControl) => skillCommands.checkCommitMessage(scm),
    ),
    vscode.commands.registerCommand('mate1c.reviewRecentChanges', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showInformationMessage('Откройте файл для AI-анализа последних изменений.');
        return;
      }
      await backgroundReview.reviewDocument(editor.document);
    }),
    vscode.commands.registerCommand('mate1c.clearAiMarkers', () => {
      aiMarkers.clearAll();
      vscode.window.showInformationMessage('Все AI-маркеры Кента очищены.');
    }),
    vscode.commands.registerCommand('mate1c.triageProblems', () =>
      skillCommands.triageProblems(),
    ),
    vscode.commands.registerCommand('mate1c.explain1CObject', () =>
      skillCommands.explain1CObject(),
    ),
    vscode.commands.registerCommand(
      'mate1c.explainDiagnostic',
      (uri?: vscode.Uri, diagnostic?: vscode.Diagnostic) =>
        skillCommands.explainDiagnostic(uri, diagnostic),
    ),
    vscode.commands.registerCommand(
      'mate1c.quickFixDiagnostic',
      (uri?: vscode.Uri, diagnostic?: vscode.Diagnostic) =>
        skillCommands.quickFixDiagnostic(uri, diagnostic),
    ),
    vscode.commands.registerCommand(
      'mate1c.dismissAiMarker',
      (uri?: vscode.Uri, diagnostic?: vscode.Diagnostic) =>
        skillCommands.dismissAiMarker(uri, diagnostic),
    ),
    vscode.commands.registerCommand('mate1c.explainConsoleOutput', () =>
      skillCommands.explainConsoleOutput(),
    ),
    vscode.commands.registerCommand('mate1c.explainDebugStackFrame', () =>
      skillCommands.explainDebugStackFrame(),
    ),
    vscode.commands.registerCommand('mate1c.textRefine', () =>
      skillCommands.refineSelectedText(),
    ),
    vscode.commands.registerCommand('mate1c.openWorkmateRules', () =>
      chatController.openWorkmateRules(),
    ),
    vscode.commands.registerCommand('mate1c.addSelectionToChat', async () => {
      await chatViewProvider.reveal();
      await chatController.addSelectionToChat();
    }),
    vscode.commands.registerCommand(
      'mate1c.addFilesToChat',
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
    vscode.commands.registerCommand('mate1c.rollbackLastEdit', async () => {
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
