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
          ? '1С:Напарник: Применить AI-исправление по маркеру'
          : '1С:Напарник: Исправить проблему',
        vscode.CodeActionKind.QuickFix,
      );
      quickFix.isPreferred = isAiMarker;
      quickFix.diagnostics = [primary];
      quickFix.command = {
        command: 'naparnik.quickFixDiagnostic',
        title: quickFix.title,
        arguments: [document.uri, primary],
      };
      actions.push(quickFix);

      const explainDiag = new vscode.CodeAction(
        '1С:Напарник: Объяснить проблему',
        vscode.CodeActionKind.QuickFix,
      );
      explainDiag.diagnostics = [primary];
      explainDiag.command = {
        command: 'naparnik.explainDiagnostic',
        title: explainDiag.title,
        arguments: [document.uri, primary],
      };
      actions.push(explainDiag);

      if (isAiMarker) {
        const dismiss = new vscode.CodeAction(
          '1С:Напарник: Снять AI-маркер',
          vscode.CodeActionKind.QuickFix,
        );
        dismiss.diagnostics = [primary];
        dismiss.command = {
          command: 'naparnik.dismissAiMarker',
          title: dismiss.title,
          arguments: [document.uri, primary],
        };
        actions.push(dismiss);
      }
    }

    const refactorAction = new vscode.CodeAction(
      '1С:Напарник: Изменить / исправить код по инструкции',
      context.diagnostics.length > 0
        ? vscode.CodeActionKind.QuickFix
        : vscode.CodeActionKind.Refactor,
    );
    refactorAction.command = {
      command: 'naparnik.refactorCode',
      title: '1С:Напарник: Изменить / исправить код по инструкции',
    };
    actions.push(refactorAction);

    const docAction = new vscode.CodeAction(
      '1С:Напарник: Создать документирующий комментарий',
      vscode.CodeActionKind.Refactor,
    );
    docAction.command = {
      command: 'naparnik.generateDocComment',
      title: '1С:Напарник: Создать документирующий комментарий',
    };
    actions.push(docAction);

    if (!range.isEmpty) {
      const explainAction = new vscode.CodeAction(
        '1С:Напарник: Объяснить выделенный код',
        vscode.CodeActionKind.Refactor,
      );
      explainAction.command = {
        command: 'naparnik.explainCode',
        title: '1С:Напарник: Объяснить код',
      };
      actions.push(explainAction);

      const reviewAction = new vscode.CodeAction(
        '1С:Напарник: Провести код-ревью выделения',
        vscode.CodeActionKind.Refactor,
      );
      reviewAction.command = {
        command: 'naparnik.codeReview',
        title: '1С:Напарник: Провести код-ревью',
      };
      actions.push(reviewAction);
    }

    return actions;
  }
}
