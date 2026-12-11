import * as vscode from 'vscode';

const DIFF_SCHEME = 'naparnik-diff';

class DiffContentProvider implements vscode.TextDocumentContentProvider {
  private readonly contents = new Map<string, string>();
  private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this.onDidChangeEmitter.event;

  public set(uri: vscode.Uri, content: string): void {
    this.contents.set(uri.toString(), content);
    this.onDidChangeEmitter.fire(uri);
  }

  public delete(uri: vscode.Uri): void {
    this.contents.delete(uri.toString());
  }

  public provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? '';
  }

  public dispose(): void {
    this.contents.clear();
    this.onDidChangeEmitter.dispose();
  }
}

export class DiffPreviewManager implements vscode.Disposable {
  private readonly provider = new DiffContentProvider();
  private readonly registration: vscode.Disposable;
  private counter = 0;

  constructor() {
    this.registration = vscode.workspace.registerTextDocumentContentProvider(
      DIFF_SCHEME,
      this.provider,
    );
  }

  /**
   * Opens a side-by-side vscode.diff preview between `originalContent` (or an existing file)
   * and `proposedContent`, then prompts the user to Apply or Reject.
   */
  public async previewAndConfirm(options: {
    targetUri: vscode.Uri;
    originalContent: string;
    proposedContent: string;
    title: string;
    applyLabel?: string;
  }): Promise<boolean> {
    this.counter += 1;
    const id = this.counter;
    const fileName = options.targetUri.path.split('/').pop() || 'file.bsl';

    const leftUri = vscode.Uri.parse(`${DIFF_SCHEME}:/before-${id}/${fileName}`);
    const rightUri = vscode.Uri.parse(`${DIFF_SCHEME}:/after-${id}/${fileName}`);

    this.provider.set(leftUri, options.originalContent);
    this.provider.set(rightUri, options.proposedContent);

    await vscode.commands.executeCommand(
      'vscode.diff',
      leftUri,
      rightUri,
      options.title,
      { preview: true },
    );

    const applyBtn = options.applyLabel ?? 'Применить изменения';
    const choice = await vscode.window.showInformationMessage(
      options.title,
      { modal: false },
      applyBtn,
      'Отклонить',
    );

    this.provider.delete(leftUri);
    this.provider.delete(rightUri);

    return choice === applyBtn;
  }

  /**
   * Opens a read-only diff without asking to apply (e.g., from chat code block "Diff" button).
   */
  public async openReadOnlyDiff(
    originalContent: string,
    proposedContent: string,
    fileName: string,
    title: string,
  ): Promise<void> {
    this.counter += 1;
    const id = this.counter;
    const leftUri = vscode.Uri.parse(`${DIFF_SCHEME}:/orig-${id}/${fileName}`);
    const rightUri = vscode.Uri.parse(`${DIFF_SCHEME}:/prop-${id}/${fileName}`);

    this.provider.set(leftUri, originalContent);
    this.provider.set(rightUri, proposedContent);

    await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title, {
      preview: true,
    });
  }

  public dispose(): void {
    this.registration.dispose();
    this.provider.dispose();
  }
}
