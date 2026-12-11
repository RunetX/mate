import * as vscode from 'vscode';

export class NaparnikCodeActionProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds = [
    vscode.CodeActionKind.QuickFix,
    vscode.CodeActionKind.Refactor,
  ];

  public provideCodeActions(
    _document: vscode.TextDocument,
    range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext,
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];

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
