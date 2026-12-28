import * as vscode from 'vscode';
import { AI_MARKER_SOURCE } from '../analysis/aiMarkersManager';

export class NaparnikCodeActionProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds = [
    vscode.CodeActionKind.QuickFix,
    vscode.CodeActionKind.Refactor,
  ];

  public provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext,
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];

    if (context.diagnostics.length > 0) {
      const primary =
        context.diagnostics.find((d) => d.source === AI_MARKER_SOURCE) ?? context.diagnostics[0];
      const isAiMarker = primary.source === AI_MARKER_SOURCE;

      const quickFix = new vscode.CodeAction(
        isAiMarker
          ? 'Кент: Применить AI-исправление по маркеру'
          : 'Кент: Исправить проблему',
        vscode.CodeActionKind.QuickFix,
      );
      quickFix.isPreferred = isAiMarker;
      quickFix.diagnostics = [primary];
      quickFix.command = {
        command: 'mate1c.quickFixDiagnostic',
        title: quickFix.title,
        arguments: [document.uri, primary],
      };
      actions.push(quickFix);

      const explainDiag = new vscode.CodeAction(
        'Кент: Объяснить проблему',
        vscode.CodeActionKind.QuickFix,
      );
      explainDiag.diagnostics = [primary];
      explainDiag.command = {
        command: 'mate1c.explainDiagnostic',
        title: explainDiag.title,
        arguments: [document.uri, primary],
      };
      actions.push(explainDiag);

      if (isAiMarker) {
        const configure = new vscode.CodeAction('Кент: Настроить правила ревью…', vscode.CodeActionKind.QuickFix);
        configure.diagnostics = [primary];
        configure.command = {
          command: 'mate1c.configureBackgroundAnalysis',
          title: configure.title,
          arguments: [document.uri, primary],
        };
        actions.push(configure);

        const dismiss = new vscode.CodeAction(
          'Кент: Снять AI-маркер',
          vscode.CodeActionKind.QuickFix,
        );
        dismiss.diagnostics = [primary];
        dismiss.command = {
          command: 'mate1c.dismissAiMarker',
          title: dismiss.title,
          arguments: [document.uri, primary],
        };
        actions.push(dismiss);
      }
    }

    const refactorAction = new vscode.CodeAction(
      'Кент: Изменить / исправить код по инструкции',
      context.diagnostics.length > 0
        ? vscode.CodeActionKind.QuickFix
        : vscode.CodeActionKind.Refactor,
    );
    refactorAction.command = {
      command: 'mate1c.refactorCode',
      title: 'Кент: Изменить / исправить код по инструкции',
    };
    actions.push(refactorAction);

    const docAction = new vscode.CodeAction(
      'Кент: Создать документирующий комментарий',
      vscode.CodeActionKind.Refactor,
    );
    docAction.command = {
      command: 'mate1c.generateDocComment',
      title: 'Кент: Создать документирующий комментарий',
    };
    actions.push(docAction);

    if (!range.isEmpty) {
      const explainAction = new vscode.CodeAction(
        'Кент: Объяснить выделенный код',
        vscode.CodeActionKind.Refactor,
      );
      explainAction.command = {
        command: 'mate1c.explainCode',
        title: 'Кент: Объяснить код',
      };
      actions.push(explainAction);

      const reviewAction = new vscode.CodeAction(
        'Кент: Провести код-ревью выделения',
        vscode.CodeActionKind.Refactor,
      );
      reviewAction.command = {
        command: 'mate1c.codeReview',
        title: 'Кент: Провести код-ревью',
      };
      actions.push(reviewAction);
    }

    return actions;
  }
}
