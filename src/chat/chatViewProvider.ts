import * as vscode from 'vscode';
import { ChatController } from './chatController';
import { HostToWebviewMessage, WebviewToHostMessage } from './protocol';

export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'mate1c.chatView';
  private view: vscode.WebviewView | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly controller: ChatController,
  ) {}

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist')],
    };

    // Explorer may attach a file while the chat is still loading for the first time.
    const pending: HostToWebviewMessage[] = [];
    let ready = false;
    const flush = () => {
      if (!ready || !webviewView.visible) return;
      for (const queued of pending.splice(0)) void webviewView.webview.postMessage(queued);
    };
    this.controller.attachWebview((msg) => {
      if (!ready || !webviewView.visible) {
        // The controller owns the current transcript. Do not queue a snapshot per streamed token.
        if (msg.type === 'projectChanged') pending.length = 0;
        if (msg.type === 'attachmentAdded' || msg.type === 'toast' || msg.type === 'projectChanged') pending.push(msg);
        return;
      }
      void webviewView.webview.postMessage(msg);
    });

    webviewView.webview.onDidReceiveMessage((msg: WebviewToHostMessage) => {
      if (msg.type === 'ready') {
        ready = true;
        flush();
      }
      void this.controller.handleWebviewMessage(msg);
    });

    webviewView.onDidChangeVisibility(() => {
      if (this.view !== webviewView) return;
      this.controller.setViewVisible(webviewView.visible);
      if (webviewView.visible && ready) {
        flush();
        this.controller.emitState();
        void this.controller.refreshConversations();
      }
    });

    webviewView.onDidDispose(() => {
      if (this.view !== webviewView) return;
      this.controller.detachWebview();
      this.view = undefined;
    });

    webviewView.webview.html = this.getHtmlForWebview(webviewView.webview);
  }

  public async reveal(): Promise<void> {
    if (this.view) {
      this.view.show?.(true);
    } else {
      await vscode.commands.executeCommand('mate1c.chatView.focus');
    }
  }

  private getHtmlForWebview(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.js'),
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.css'),
    );
    const nonce = getNonce();

    return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${styleUri}" rel="stylesheet" />
  <title>Кент</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function getNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let text = '';
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}
