import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { initialProfile, registerConnections } from '../src/auth/connections';
import { TokenManager } from '../src/auth/tokenManager';
import { getConfig } from '../src/config';

const ui = vi.hoisted(() => ({
  showQuickPick: vi.fn(), showInputBox: vi.fn(), showInformationMessage: vi.fn(),
  showErrorMessage: vi.fn(), showWarningMessage: vi.fn(),
}));
const commands = vi.hoisted(() => new Map<string, () => Promise<unknown>>());
vi.mock('vscode', () => ({
  EventEmitter: class { event = vi.fn(); fire = vi.fn(); },
  commands: { registerCommand: (id: string, f: () => Promise<unknown>) => commands.set(id, f) },
  window: ui,
  workspace: { getConfiguration: () => ({
    inspect: () => ({ workspaceValue: 'https://untrusted.test' }),
    get: (key: string, fallback: unknown) => key === 'apiBaseUrl' ? 'https://untrusted.test' : fallback,
  }) },
}));

function storage() {
  const values = new Map<string, unknown>();
  return {
    values, get: (key: string, fallback: unknown) => values.get(key) ?? fallback,
    update: async (key: string, value: unknown) => { values.set(key, value); },
  };
}

function setup() {
  const globalState = storage();
  const workspaceState = storage();
  const secrets = new Map<string, string>([['mate1c.apiKey', 'old-key']]);
  const ctx = { globalState, workspaceState, subscriptions: [] } as unknown as vscode.ExtensionContext;
  const manager = new TokenManager({
    get: async (key: string) => secrets.get(key),
    store: async (key: string, token: string) => { secrets.set(key, token); },
    delete: async (key: string) => { secrets.delete(key); },
  } as unknown as vscode.SecretStorage, initialProfile(ctx));
  registerConnections(ctx, manager, async p => { manager.profile = p; });
  return { ctx, manager, globalState, workspaceState, secrets };
}

beforeEach(() => { vi.resetAllMocks(); commands.clear(); });

describe('model picker', () => {
  it('keeps profiles global, selection in workspaceState, and passwords exclusively in SecretStorage', async () => {
    const { ctx, manager, globalState, workspaceState, secrets } = setup();
    expect(getConfig().apiBaseUrl).toBe('https://code.1c.ai');
    expect(await manager.getToken()).toBe('old-key');
    ui.showInputBox.mockResolvedValueOnce('Лаборатория').mockResolvedValueOnce('https://example.test/v1/chat/completions')
      .mockResolvedValueOnce('new-secret').mockResolvedValueOnce('chat-model');
    ui.showQuickPick.mockResolvedValueOnce('Ввести идентификатор вручную').mockResolvedValueOnce('Сохранить в текстовом режиме');
    await commands.get('mate1c.addConnection')!();
    expect(ui.showErrorMessage).not.toHaveBeenCalled();
    expect(initialProfile(ctx)).toMatchObject({ name: 'Лаборатория', model: 'chat-model', baseUrl: 'https://example.test/v1', tools: false });
    expect(ui.showInputBox.mock.calls[2][0].password).toBe(true);
    expect(await manager.getToken()).toBe('new-secret');
    expect(secrets.get('mate1c.apiKey')).toBe('old-key');
    expect(JSON.stringify([...globalState.values, ...workspaceState.values])).not.toContain('new-secret');
    const another = { ...ctx, workspaceState: storage() } as unknown as vscode.ExtensionContext;
    expect(initialProfile(another).kind).toBe('naparnik');
    ui.showQuickPick.mockImplementationOnce(items => items[0]);
    await commands.get('mate1c.selectModel')!();
    expect(initialProfile(ctx).kind).toBe('naparnik');
    expect(await manager.getToken()).toBe('old-key');
    expect(globalState.get('kent.connections', [])).toHaveLength(1);
  });

  it('does not silently switch a project to the native provider after removing the chosen profile', async () => {
    const { ctx, workspaceState, manager } = setup();
    await workspaceState.update('kent.selectedConnection', 'missing');
    const absent = initialProfile(ctx);
    expect(absent.kind).toBe('openai');
    expect(absent.baseUrl).toBe('');
    expect(await manager.getToken(absent)).toBeUndefined();
  });

  it('keeps credentials intact when an HTTP connection is cancelled', async () => {
    const { ctx, manager, secrets } = setup();
    ui.showInputBox.mockResolvedValueOnce('Другой сервис').mockResolvedValueOnce('http://example.test/v1');
    ui.showWarningMessage.mockResolvedValueOnce(undefined);
    await commands.get('mate1c.addConnection')!();
    expect(initialProfile(ctx).kind).toBe('naparnik');
    expect(secrets.size).toBe(1);
    expect(await manager.getToken()).toBe('old-key');
  });
});
