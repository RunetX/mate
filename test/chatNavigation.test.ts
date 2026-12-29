import { describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { ChatViewProvider } from '../src/chat/chatViewProvider';
import { ChatController } from '../src/chat/chatController';
import { externalWebUrl } from '../src/chat/links';
import type { HostToWebviewMessage, WebviewToHostMessage } from '../src/chat/protocol';
import { renderMarkdown } from '../webview/markdown';

const open = vi.hoisted(() => vi.fn(async (_url: string) => true));
vi.mock('vscode', () => ({
  Uri: { parse: (url: string) => url, joinPath: () => 'local-resource' },
  env: { openExternal: open },
  workspace: { getConfiguration: () => ({ get: (_key: string, def: unknown) => def }) },
}));

describe('Навигация чата', () => {
  it('отделяет адрес от разметки, экранирует подписи и сохраняет локальные переходы к строкам', () => {
    const { html } = renderMarkdown([
      '[<img src=x>](HTTPS://example.org/a_(b)?a=1&b=2)',
      '[А & Б](src/%D0%90%20Б.bsl#L10-L12)',
      '`[ссылка](https://example.org/)`',
    ].join('\n'), 'msg');
    expect(html).toContain('data-external-url="https://example.org/a_(b)?a=1&amp;b=2"');
    expect(html).toContain('&lt;img src=x&gt;');
    expect(html).not.toMatch(/<img|<a\s|href=/);
    expect(html).toContain('data-file-path="src/А Б.bsl" data-file-line="10" data-file-end-line="12"');
    expect(html).toContain('А &amp; Б');
    expect(html.match(/data-external-url/g)).toHaveLength(1);
  });

  it('не превращает команды, небезопасные схемы и выход из проекта в действия', () => {
    for (const url of [
      'javascript:alert(0)', 'command:workbench.action.closeWindow', 'data:text/html,abc',
      'file:///C:/a.bsl', 'vscode://file/a.bsl', '//share/a.bsl', '%2e%2e/src/a.bsl',
      'https://real.test@other.test/', 'https:///other.test', 'http://', 'https://a.test/"',
    ]) {
      expect(externalWebUrl(url)).toBeUndefined();
      expect(renderMarkdown(`[открыть](${url})`, 'm').html).not.toMatch(/<button|href=/);
    }
  });

  it('хост повторно проверяет адрес и остаётся в чате, если браузер недоступен', async () => {
    const controller = new ChatController({} as never, { onDidChangeToken: vi.fn() } as never,
      {} as never, {} as never);
    const post = vi.fn();
    controller.attachWebview(post);
    await controller.handleWebviewMessage({ type: 'openExternalLink', url: 'command:test' });
    expect(open).not.toHaveBeenCalled();
    open.mockResolvedValueOnce(false);
    await controller.handleWebviewMessage({ type: 'openExternalLink', url: 'https://example.org?q=1&x=2' });
    expect(open).toHaveBeenCalledWith('https://example.org/?q=1&x=2');
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: 'toast', level: 'error' }));
  });

  it('скрытая панель пропускает кадры потока, очищает старые вложения при смене проекта и восстанавливает состояние', () => {
    let receive!: (msg: WebviewToHostMessage) => void;
    let send!: (msg: HostToWebviewMessage) => void;
    let visibility!: () => void;
    const postMessage = vi.fn();
    const view = {
      visible: true,
      webview: {
        postMessage, asWebviewUri: (uri: string) => uri,
        onDidReceiveMessage: (fn: typeof receive) => { receive = fn; },
      },
      onDidChangeVisibility: (fn: typeof visibility) => { visibility = fn; }, onDidDispose: vi.fn(),
    };
    const controller = {
      attachWebview: (fn: typeof send) => { send = fn; },
      emitState: vi.fn(() => send({ type: 'state', state: { activeTitle: 'Новый' } as never })),
      refreshConversations: vi.fn(), handleWebviewMessage: vi.fn(), setViewVisible: vi.fn(),
    };
    const provider = new ChatViewProvider({} as vscode.Uri, controller as unknown as ChatController);
    provider.resolveWebviewView(view as unknown as vscode.WebviewView);
    const attach = (id: string) => send({
      type: 'attachmentAdded', attachment: { id, content: id, label: id, kind: 'file' },
    });
    attach('initial');
    expect(postMessage).not.toHaveBeenCalled();
    receive({ type: 'ready' });
    expect(postMessage).toHaveBeenCalledOnce();
    postMessage.mockClear();
    view.visible = false;
    visibility();
    attach('old');
    send({ type: 'projectChanged' });
    attach('new');
    for (let i = 0; i < 50; i++) send({ type: 'state', state: {} as never });
    expect(postMessage).not.toHaveBeenCalled();
    view.visible = true;
    visibility();
    expect(postMessage.mock.calls.map(([msg]) => msg.type)).toEqual(['projectChanged', 'attachmentAdded', 'state']);
    expect(postMessage.mock.calls[1][0].attachment.id).toBe('new');
    expect(postMessage.mock.calls[2][0].state.activeTitle).toBe('Новый');
    expect(controller.setViewVisible.mock.calls).toEqual([[false], [true]]);
    expect(controller.refreshConversations).toHaveBeenCalledOnce();
  });
});
