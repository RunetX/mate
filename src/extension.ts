import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { AiMarkersManager } from './analysis/aiMarkersManager';
import { BackgroundReviewService } from './analysis/backgroundReview';
import { ThreadStore, historyPath } from './api/history';
import { ModelRouter } from './api/modelRouter';
import type { Connection } from './api/provider';
import { initialProfile, providerFor, registerConnections } from './auth/connections';
import { selectedWorkspace } from './project/active';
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
import { TalksIds } from './api/talksIds';

export function activate(context: vscode.ExtensionContext): void {
  const diffPreview = new DiffPreviewManager();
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

  let projectChanged: (() => void) | undefined;
  const { current, infobases } = registerProjects(context, unwrapper, readOnlyGuard, toolRegistry, () => projectChanged?.());
  for (const tool of createGitTools(current)) toolRegistry.register(tool);

  const root = () => selectedWorkspace(vscode.workspace.workspaceFolders);
  let historyRoot = root();
  const historyFor = (folder?: string) => new ThreadStore(historyPath(context.globalStorageUri.fsPath, folder));
  const tokenManager = new TokenManager(context.secrets, initialProfile(context));
  const talksIds = new TalksIds(context.globalState);
  const client = new ModelRouter(providerFor(tokenManager.profile, tokenManager, undefined, talksIds), historyFor(historyRoot), async canBranch => {
    const choice = await vscode.window.showWarningMessage(
      canBranch ? 'Ветка Напарника изменилась за время работы в Кенте. Откуда продолжить?'
        : 'Прежняя ветка Напарника изменилась или недоступна. Создать новый диалог с историей Кента?',
      { modal: true }, ...(canBranch ? ['От прежнего сообщения'] : []), 'Новый диалог',
    );
    return choice === 'Новый диалог' ? 'new' : choice === 'От прежнего сообщения' ? 'original' : 'cancel';
  });
  const budgetStatusBar = new BudgetStatusBar(client, tokenManager);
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
      readOnlyGuard,
      fileTracker,
      navTracker,
      aiMarkers,
      skillRegistry,
      infobases,
      historyFilters: context.globalState,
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

  let switching = Promise.resolve();
  function activateModel(profile?: Connection) {
    const next = switching.then(async () => {
      const folder = root();
      const nextStore = folder !== historyRoot ? historyFor(folder) : undefined;
      inlineProvider.reset();
      backgroundReview.cancelPending();
      if (!profile && !nextStore) {
        chatController.cancelGeneration();
        await chatController.refreshWorkspaceMeta();
        return;
      }
      await chatController.changeModel(providerFor(profile ?? tokenManager.profile, tokenManager, undefined, talksIds), nextStore);
      historyRoot = folder;
      if (nextStore) await chatController.refreshWorkspaceMeta();
      refreshBudgetSoon();
    });
    switching = next.catch(() => {});
    return next;
  }
  const reportError = (err: unknown) => void vscode.window.showErrorMessage('Кент · ' + String(err));
  projectChanged = () => void activateModel().catch(reportError);
  registerConnections(context, tokenManager, activateModel);

  const bslSelector: vscode.DocumentSelector = [
    { language: 'bsl' },
    { language: 'os' },
    { pattern: '**/*.bsl' },
    { pattern: '**/*.os' },
  ];

  context.subscriptions.push(
    tokenManager,
    { dispose: () => client.stop() },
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
      if (e.affectsConfiguration('mate1c.inlineCompletion')) inlineProvider.reset();
      if (e.affectsConfiguration('mate1c.backgroundReview') || e.affectsConfiguration('mate1c.enableTools')) {
        backgroundReview.cancelPending();
      }
      if (e.affectsConfiguration('mate1c.budgetRefreshMinutes')) {
        budgetStatusBar.restartTimer();
      }
      if (client.native && e.affectsConfiguration('mate1c.apiBaseUrl')) {
        const profile = initialProfile(context);
        if (profile.baseUrl !== client.profile.baseUrl) void activateModel(profile).catch(reportError);
      } else if (client.native && e.affectsConfiguration('mate1c.apiMode')) {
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
    vscode.commands.registerCommand('mate1c.clearApiKey', async () => {
      const profile = tokenManager.profile;
      await tokenManager.clearToken(profile);
      await activateModel(profile);
      vscode.window.showInformationMessage('Удалён API-ключ подключения «' + profile.name + '».');
    }),
    vscode.commands.registerCommand('mate1c.openChat', async () => {
      await chatViewProvider.reveal();
    }),
    vscode.commands.registerCommand('mate1c.newConversation', async () => {
      await chatViewProvider.reveal();
      chatController.startNewConversation();
    }),
    vscode.commands.registerCommand('mate1c.refreshBudget', async () => {
      if (!client.native) {
        void vscode.window.showInformationMessage('Лимиты доступны только для Напарника.');
        return;
      }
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
    vscode.commands.registerCommand('mate1c.configureBackgroundAnalysis',
      (uri?: vscode.Uri, diagnostic?: vscode.Diagnostic) =>
        skillCommands.configureBackgroundAnalysis(uri, diagnostic),
    ),
    vscode.commands.registerCommand('mate1c.clearAiMarkers', () => {
      backgroundReview.cancelPending();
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
