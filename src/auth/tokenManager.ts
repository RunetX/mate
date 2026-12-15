import * as vscode from 'vscode';

import { Connection, naparnikConnection } from '../api/provider';
import { credentialKey } from './credentials';

export class TokenManager {
  private readonly onDidChangeTokenEmitter = new vscode.EventEmitter<boolean>();
  public readonly onDidChangeToken = this.onDidChangeTokenEmitter.event;

  constructor(private readonly secrets: vscode.SecretStorage, public profile = naparnikConnection()) {}

  public async getToken(profile = this.profile): Promise<string | undefined> {
    const token = await this.secrets.get(credentialKey(profile));
    return token?.trim() || undefined;
  }

  public async hasToken(): Promise<boolean> {
    return Boolean(await this.getToken());
  }

  public async setToken(token: string, profile = this.profile): Promise<void> {
    const cleaned = token.trim();
    if (!cleaned) {
      throw new Error('API-ключ не может быть пустым.');
    }
    await this.secrets.store(credentialKey(profile), cleaned);
    if (profile === this.profile) this.onDidChangeTokenEmitter.fire(true);
  }

  public async clearToken(profile = this.profile): Promise<void> {
    await this.secrets.delete(credentialKey(profile));
    if (profile === this.profile) this.onDidChangeTokenEmitter.fire(false);
  }

  public async promptForToken(
    validateToken: (token: string, profile: Connection) => Promise<unknown>,
    profile = this.profile,
  ): Promise<boolean> {
    const initial = this.profile;
    const input = await vscode.window.showInputBox({
      title: 'Кент — API-ключ',
      prompt: profile.kind === 'naparnik' && profile.baseUrl === 'https://code.1c.ai'
        ? 'Введите ваш API-ключ из раздела «Ключи доступа» на code.1c.ai'
        : 'Ключ подключения ' + profile.name + ' · ' + profile.baseUrl,
      placeHolder: 'Вставьте API-ключ...',
      password: true,
      ignoreFocusOut: true,
      validateInput: (value) =>
        value.trim().length === 0 ? 'API-ключ не может быть пустым' : undefined,
    });

    if (!input) {
      return false;
    }

    if (initial !== this.profile) return false;
    try {
      await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification, title: 'Кент · Проверка API-ключа…',
      }, () => validateToken(input.trim(), profile));
      if (initial !== this.profile) return false;
      await this.setToken(input, profile);
      void vscode.window.showInformationMessage('Ключ проверен и сохранён для ' + profile.name + '.');
      return true;
    } catch (err) {
      void vscode.window.showErrorMessage('Не удалось проверить API-ключ. ' + (err instanceof Error ? err.message : String(err)));
      return false;
    }
  }

  public dispose(): void {
    this.onDidChangeTokenEmitter.dispose();
  }
}
