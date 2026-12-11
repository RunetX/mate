import * as vscode from 'vscode';

const SECRET_KEY = 'naparnik.apiKey';

export class TokenManager {
  private readonly onDidChangeTokenEmitter = new vscode.EventEmitter<boolean>();
  public readonly onDidChangeToken = this.onDidChangeTokenEmitter.event;

  constructor(private readonly secrets: vscode.SecretStorage) {}

  public async getToken(): Promise<string | undefined> {
    const token = await this.secrets.get(SECRET_KEY);
    return token?.trim() || undefined;
  }

  public async hasToken(): Promise<boolean> {
    return Boolean(await this.getToken());
  }

  public async setToken(token: string): Promise<void> {
    const cleaned = token.trim();
    if (!cleaned) {
      throw new Error('API-ключ не может быть пустым.');
    }
    await this.secrets.store(SECRET_KEY, cleaned);
    this.onDidChangeTokenEmitter.fire(true);
  }

  public async clearToken(): Promise<void> {
    await this.secrets.delete(SECRET_KEY);
    this.onDidChangeTokenEmitter.fire(false);
  }

  public async promptForToken(
    validateToken?: () => Promise<void>,
  ): Promise<boolean> {
    const existing = await this.hasToken();
    const input = await vscode.window.showInputBox({
      title: '1С:Напарник — API-ключ',
      prompt: existing
        ? 'Введите новый API-ключ из раздела «Ключи доступа» на code.1c.ai (будет сохранён в защищённом хранилище VS Code)'
        : 'Введите ваш API-ключ из раздела «Ключи доступа» на code.1c.ai',
      placeHolder: 'Вставьте API-ключ...',
      password: true,
      ignoreFocusOut: true,
      validateInput: (value) =>
        value.trim().length === 0 ? 'API-ключ не может быть пустым' : undefined,
    });

    if (!input) {
      return false;
    }

    const previous = await this.getToken();
    await this.setToken(input);

    if (validateToken) {
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: '1С:Напарник: проверка API-ключа...',
          },
          async () => {
            await validateToken();
          },
        );
        vscode.window.showInformationMessage('API-ключ 1С:Напарник успешно сохранён и проверен.');
        return true;
      } catch (err) {
        // Restore previous key if validation failed
        if (previous) {
          await this.setToken(previous);
        } else {
          await this.clearToken();
        }
        const message = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Не удалось проверить API-ключ: ${message}`);
        return false;
      }
    }

    vscode.window.showInformationMessage('API-ключ 1С:Напарник сохранён.');
    return true;
  }

  public dispose(): void {
    this.onDidChangeTokenEmitter.dispose();
  }
}
