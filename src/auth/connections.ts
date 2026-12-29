import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { OpenAICompatibleProvider } from '../api/openai';
import { Connection, LlmProvider, NaparnikProvider, naparnikConnection, normalizeUrl } from '../api/provider';
import { getConfig } from '../config';
import { componentPath, selectedWorkspace } from '../project/active';
import { TokenManager } from './tokenManager';
import type { TalksIds } from '../api/talksIds';

const PROFILES = 'kent.connections';
const SELECTED = 'kent.selectedConnection';

export function providerFor(p: Connection, tokens: TokenManager, candidate?: string, talksIds?: TalksIds): LlmProvider {
  const getToken = () => candidate ? Promise.resolve(candidate) : tokens.getToken(p);
  return p.kind === 'naparnik' ? new NaparnikProvider(p, {
    talksIds,
    getWorkspace: () => {
      if (!vscode.workspace.isTrusted) return;
      const root = selectedWorkspace(vscode.workspace.workspaceFolders);
      const file = vscode.workspace.workspaceFile;
      // A saved workspace exists independently of its folders. Its display
      // name includes a localized suffix which is not part of the name.
      if (file?.scheme === 'file') return { path: file.fsPath, name: path.basename(file.fsPath, '.code-workspace') };
      if (root && vscode.workspace.name) return { path: root, name: vscode.workspace.name };
    },
    getProject: () => {
      if (!vscode.workspace.isTrusted) return undefined;
      const folders = vscode.workspace.workspaceFolders;
      const root = selectedWorkspace(folders);
      const folder = folders?.find(f => f.uri.scheme === 'file' && f.uri.fsPath === root);
      if (!root || !folder) return undefined;
      return { root, name: folder.name, component: componentPath(root) };
    },
    getToken, getApiMode: () => getConfig().apiMode, getUiLanguage: () => getConfig().uiLanguage,
  }) : new OpenAICompatibleProvider(p, getToken);
}

function nativeProfile() {
  try { return naparnikConnection(getConfig().apiBaseUrl); }
  catch {
    void vscode.window.showErrorMessage('Проверьте адрес Напарника в пользовательской настройке mate1c.apiBaseUrl.');
    return { ...naparnikConnection(), baseUrl: '' };
  }
}

export function initialProfile(ctx: vscode.ExtensionContext): Connection {
  const selected = ctx.workspaceState.get<string>(SELECTED);
  if (!selected || selected === 'naparnik') return nativeProfile();
  // A deleted connection must not silently switch a workspace to a different service.
  return ctx.globalState.get<Connection[]>(PROFILES, []).find(p => p.id === selected) ?? {
    id: selected, kind: 'openai', name: 'Подключение удалено', model: '', baseUrl: '', tools: false, streaming: false,
  };
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function check(provider: LlmProvider): Promise<Connection> {
  const capabilities = await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification, title: 'Кент · Проверка подключения…', cancellable: true,
  }, async (_, token) => {
    const ac = new AbortController();
    const cancel = token.onCancellationRequested(() => ac.abort());
    try {
      return await provider.validateConnection(AbortSignal.any([ac.signal, AbortSignal.timeout(45000)]));
    } finally {
      cancel.dispose();
    }
  });
  return { ...provider.profile, ...capabilities };
}

function describe(p: Connection) {
  return [p.model, p.streaming ? 'Поток' : 'Обычный ответ', p.tools ? 'Инструменты' : 'Только текст'].filter(Boolean).join(' · ');
}

export function registerConnections(
  ctx: vscode.ExtensionContext, tokens: TokenManager, activate: (p: Connection) => Promise<void>,
) {
  const profiles = () => ctx.globalState.get<Connection[]>(PROFILES, []);

  async function select(p: Connection) {
    if (!p.baseUrl) return;
    await activate(p);
    await ctx.workspaceState.update(SELECTED, p.id);
  }

  async function save(p: Connection, key?: string) {
    const old = profiles().find(other => other.id === p.id);
    if (key) await tokens.setToken(key, p);
    const updated = profiles().filter(other => other.id !== p.id);
    await ctx.globalState.update(PROFILES, [...updated, p]);
    if (old && old.baseUrl !== p.baseUrl) await tokens.clearToken({ ...old });
    if (tokens.profile.id === p.id || !old) await select(p);
  }

  async function add(previous?: Connection) {
    const name = await vscode.window.showInputBox({
      title: 'Кент · Название подключения', value: previous?.name, placeHolder: 'Моя модель',
      validateInput: v => !v.trim() || v.trim() === 'Напарник' ||
        profiles().some(p => p.name === v.trim() && p.id !== previous?.id) ? 'Укажите уникальное название' : undefined,
    });
    if (!name) return;
    const address = await vscode.window.showInputBox({
      title: 'Кент · OpenAI Chat Completions', prompt: 'Базовый URL до /chat/completions, включая версию API',
      value: previous?.baseUrl, placeHolder: 'https://example.org/v1',
      validateInput: v => {
        try { normalizeUrl(v); return undefined; } catch (e) { return errorMessage(e); }
      },
    });
    if (!address) return;
    const baseUrl = normalizeUrl(address).replace(/\/chat\/completions$/, '');
    if (baseUrl.startsWith('http:') && await vscode.window.showWarningMessage(
      'По HTTP ключ и код передаются без шифрования. ' + baseUrl, { modal: true }, 'Использовать HTTP',
    ) !== 'Использовать HTTP') return;
    const p: Connection = {
      id: previous?.id ?? randomUUID(), kind: 'openai', name: name.trim(), baseUrl, model: '',
      streaming: previous?.streaming ?? true, tools: previous?.tools ?? true,
    };
    const existing = previous?.baseUrl === baseUrl ? await tokens.getToken(previous) : undefined;
    const keyInput = await vscode.window.showInputBox({
      title: 'Кент · API-ключ', password: true, ignoreFocusOut: true,
      prompt: baseUrl + (existing ? ' · Оставьте пустым, чтобы сохранить ключ' : ''),
      validateInput: v => !existing && !v.trim() ? 'Укажите API-ключ' : undefined,
    });
    if (keyInput === undefined) return;
    const key = keyInput.trim() || existing;
    const provider = providerFor(p, tokens, key);
    const manual = 'Ввести идентификатор вручную';
    const mode = await vscode.window.showQuickPick([manual, 'Получить список с сервера'], { title: 'Кент · Выбор модели' });
    if (!mode) return;
    let model: string | undefined;
    if (mode !== manual) {
      try {
        const models = await provider.listModels!(AbortSignal.timeout(12000));
        if (models.length) {
          model = await vscode.window.showQuickPick(models, { title: 'Кент · Модель' });
          if (!model) return;
        }
      } catch {
        void vscode.window.showWarningMessage('Не удалось получить список. Укажите идентификатор вручную.');
      }
    }
    model ??= await vscode.window.showInputBox({
      title: 'Кент · Идентификатор модели', value: previous?.model,
      validateInput: v => !v.trim() ? 'Укажите идентификатор модели' : undefined,
    });
    if (!model?.trim()) return;
    p.model = model.trim();
    const action = await vscode.window.showQuickPick([
      'Проверить подключение и сохранить', 'Сохранить с инструментами', 'Сохранить в текстовом режиме',
    ], {
      title: previous && tokens.profile.id !== p.id ? 'Кент · ' + p.name : 'Кент · Выбрать для чата, команд и фона',
      placeHolder: 'Проверка без кода проекта. При продолжении чата модель получит его историю.',
    });
    if (!action) return;
    let result = p;
    if (action.startsWith('Проверить')) result = await check(provider);
    else p.tools = action === 'Сохранить с инструментами';
    await save(result, key);
    void vscode.window.showInformationMessage('Кент · ' + result.name + ' · ' + describe(result));
  }

  async function choose(manage: boolean) {
    const choices = [nativeProfile(), ...profiles()].map(p => ({
      label: p.name, description: p.id === tokens.profile.id ? 'Выбрано' : '',
      detail: p.baseUrl + ' · ' + describe(p), profile: p,
    }));
    const item = await vscode.window.showQuickPick([
      ...choices, { label: '$(add) Добавить подключение…' },
      ...(!manage ? [{ label: '$(gear) Управление подключениями…' }] : []),
    ], { title: manage ? 'Кент · Управление подключениями' : 'Кент · Модель для этой рабочей области',
      placeHolder: 'Модель получит контекст чата с кодом и результатами инструментов, команды и фоновые запросы' });
    if (!item) return;
    if (!('profile' in item)) {
      if (item.label.startsWith('$(add)')) await add();
      else await choose(true);
      return;
    }
    const p = item.profile;
    if (!manage) {
      if (p.id !== tokens.profile.id) await select(p);
      return;
    }
    const action = await vscode.window.showQuickPick([
      'Выбрать', 'Проверить подключение',
      ...(p.kind === 'openai' ? ['Изменить…', 'Удалить подключение…'] : ['Задать API-ключ…']),
    ], { title: 'Кент · ' + p.name });
    if (action === 'Выбрать') await select(p);
    if (action === 'Изменить…') await add(p);
    if (action === 'Проверить подключение') await verify(p);
    if (action === 'Задать API-ключ…') await tokens.promptForToken(
      (key, target) => check(providerFor(target, tokens, key)), tokens.profile.id === p.id ? tokens.profile : p);
    if (action === 'Удалить подключение…') {
      if (p.id === tokens.profile.id) {
        void vscode.window.showInformationMessage('Перед удалением выберите другую модель.');
        return;
      }
      if (await vscode.window.showWarningMessage('Удалить ' + p.name + ' и ключ во всех проектах? История останется.',
        { modal: true }, 'Удалить') !== 'Удалить') return;
      await tokens.clearToken(p);
      await ctx.globalState.update(PROFILES, profiles().filter(v => v.id !== p.id));
    }
  }

  async function verify(p: Connection) {
    const updated = await check(providerFor(p, tokens));
    if (p.kind === 'openai' && (p.streaming !== updated.streaming || p.tools !== updated.tools)) {
      await save(updated);
    }
    void vscode.window.showInformationMessage('Подключение проверено · ' + updated.name + ' · ' + describe(updated));
  }

  const commands: Record<string, () => Promise<unknown>> = {
    selectModel: () => choose(false), addConnection: () => add(), manageConnections: () => choose(true),
    testConnection: () => tokens.profile.baseUrl ? verify(tokens.profile) : choose(false),
    setApiKey: () => tokens.profile.baseUrl
      ? tokens.promptForToken((key, p) => check(providerFor(p, tokens, key)))
      : choose(false),
  };
  for (const [id, fn] of Object.entries(commands)) {
    ctx.subscriptions.push(vscode.commands.registerCommand('mate1c.' + id, async () => {
      try { return await fn(); }
      catch (err) {
        if ((err as Error).name !== 'AbortError') void vscode.window.showErrorMessage('Кент · ' + errorMessage(err));
        return false;
      }
    }));
  }
}
