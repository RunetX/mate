import {
  ChatStateSnapshot,
  HostToWebviewMessage,
  UiAttachment,
  UiToolExecution,
  WebviewToHostMessage,
} from '../src/chat/protocol';
import { escapeHtml, RenderedCodeBlock, renderMarkdown } from './markdown';

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewToHostMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const vscode = acquireVsCodeApi();

let state: ChatStateSnapshot = {
  hasToken: false,
  conversations: [],
  activeConversationId: null,
  activeTitle: null,
  messages: [],
  isStreaming: false,
  toolProgress: null,
  contextTokens: null,
  error: null,
  pendingApproval: null,
};

let attachments: UiAttachment[] = [];
let showHistory = false;
let mentionOpen = false;
let mentionFiles: string[] = [];
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let toastState: { level: 'info' | 'error'; message: string } | null = null;
const codeBlockRegistry = new Map<string, RenderedCodeBlock>();

const appEl = document.getElementById('app')!;

function post(msg: WebviewToHostMessage): void {
  vscode.postMessage(msg);
}

function showToast(level: 'info' | 'error', message: string): void {
  toastState = { level, message };
  if (toastTimer) {
    clearTimeout(toastTimer);
  }
  toastTimer = setTimeout(() => {
    toastState = null;
    renderToast();
  }, 3500);
  renderToast();
}

function formatToolStatus(status: UiToolExecution['status']): string {
  switch (status) {
    case 'pending_approval':
      return 'Ожидает подтверждения';
    case 'running':
      return 'Выполняется...';
    case 'ok':
      return 'Выполнено';
    case 'accepted':
      return 'Одобрено';
    case 'rejected':
      return 'Отклонено';
    case 'error':
      return 'Ошибка';
    case 'timeout':
      return 'Таймаут';
    case 'ignored':
      return 'Пропущено';
  }
}

function buildShell(): void {
  appEl.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="topbar-left">
          <button type="button" id="btn-history" class="icon-btn" title="История диалогов">☰</button>
          <span id="conv-title" class="conv-title">Новый диалог</span>
        </div>
        <div class="topbar-right">
          <button type="button" id="btn-rename" class="icon-btn hidden" title="Переименовать диалог">✎</button>
          <button type="button" id="btn-new" class="icon-btn" title="Новый диалог">＋</button>
        </div>
      </header>

      <div id="history-drawer" class="history-drawer hidden"></div>
      <div id="context-bar" class="context-bar hidden"></div>
      <div id="toast" class="toast hidden"></div>

      <main id="messages" class="messages"></main>

      <div id="approval-box" class="approval-box hidden"></div>
      <div id="error-box" class="error-box hidden"></div>

      <footer id="composer" class="composer">
        <div id="mention-popup" class="mention-popup hidden"></div>
        <div class="attach-toolbar">
          <button type="button" class="chip-btn" data-attach="file" title="Прикрепить текущий файл">+ Файл</button>
          <button type="button" class="chip-btn" data-attach="selection" title="Прикрепить выделенный код">+ Выделение</button>
          <button type="button" class="chip-btn" data-attach="diagnostics" title="Прикрепить ошибки редактора">+ Ошибки</button>
          <button type="button" id="btn-at-file" class="chip-btn" title="Выбрать файл из проекта">@ Файл</button>
        </div>
        <div id="attachments" class="attachments"></div>
        <div class="input-row">
          <textarea id="prompt-input" rows="2" placeholder="Спросите 1С:Напарник... (Enter — отправить, @ — прикрепить файл)"></textarea>
          <button type="button" id="btn-send" class="send-btn">Отправить</button>
        </div>
      </footer>
    </div>
  `;

  document.getElementById('btn-history')!.addEventListener('click', () => {
    showHistory = !showHistory;
    if (showHistory) {
      post({ type: 'refreshConversations' });
    }
    renderHistory();
  });

  document.getElementById('btn-new')!.addEventListener('click', () => {
    showHistory = false;
    post({ type: 'newConversation' });
  });

  document.getElementById('btn-rename')!.addEventListener('click', () => {
    if (!state.activeConversationId) {
      return;
    }
    const next = window.prompt('Новое название диалога:', state.activeTitle ?? '');
    if (next && next.trim()) {
      post({ type: 'renameConversation', uuid: state.activeConversationId, title: next.trim() });
    }
  });

  document.querySelectorAll<HTMLButtonElement>('[data-attach]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.attach as 'file' | 'selection' | 'diagnostics';
      post({ type: 'requestAttachment', kind });
    });
  });

  document.getElementById('btn-at-file')!.addEventListener('click', () => {
    mentionOpen = !mentionOpen;
    if (mentionOpen) {
      post({ type: 'searchWorkspaceFiles', query: '' });
    }
    renderMentionPopup();
  });

  const textarea = document.getElementById('prompt-input') as HTMLTextAreaElement;
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitPrompt();
    } else if (e.key === 'Escape' && mentionOpen) {
      mentionOpen = false;
      renderMentionPopup();
    }
  });

  textarea.addEventListener('input', () => {
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(160, Math.max(44, textarea.scrollHeight))}px`;

    const caret = textarea.selectionStart;
    const beforeCaret = textarea.value.slice(0, caret);
    const atMatch = beforeCaret.match(/(?:^|\s)@([^\s@]*)$/);
    if (atMatch) {
      mentionOpen = true;
      post({ type: 'searchWorkspaceFiles', query: atMatch[1] });
    } else if (mentionOpen) {
      mentionOpen = false;
      renderMentionPopup();
    }
  });

  document.getElementById('btn-send')!.addEventListener('click', () => {
    if (state.isStreaming) {
      post({ type: 'cancelGeneration' });
    } else {
      submitPrompt();
    }
  });

  // Delegated click handler for markdown code buttons
  document.getElementById('messages')!.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-code-action]');
    if (!target) {
      return;
    }
    const action = target.dataset.codeAction as 'copy' | 'insert' | 'diff';
    const id = target.dataset.codeId ?? '';
    const block = codeBlockRegistry.get(id);
    if (block) {
      post({ type: 'codeAction', action, code: block.code, language: block.language });
    }
  });
}

function submitPrompt(): void {
  if (state.isStreaming) {
    return;
  }
  const textarea = document.getElementById('prompt-input') as HTMLTextAreaElement;
  const text = textarea.value.trim();
  if (!text && attachments.length === 0) {
    return;
  }
  post({ type: 'sendMessage', text, attachments });
  textarea.value = '';
  textarea.style.height = '44px';
  attachments = [];
  mentionOpen = false;
  renderAttachments();
  renderMentionPopup();
}

function renderToast(): void {
  const el = document.getElementById('toast')!;
  if (!toastState) {
    el.classList.add('hidden');
    return;
  }
  el.className = `toast toast-${toastState.level}`;
  el.textContent = toastState.message;
}

function renderHistory(): void {
  const drawer = document.getElementById('history-drawer')!;
  if (!showHistory) {
    drawer.classList.add('hidden');
    return;
  }
  drawer.classList.remove('hidden');

  if (state.conversations.length === 0) {
    drawer.innerHTML = `<div class="history-empty">Сохранённых диалогов пока нет.</div>`;
    return;
  }

  drawer.innerHTML = state.conversations
    .map((conv) => {
      const activeClass = conv.uuid === state.activeConversationId ? 'active' : '';
      const title = conv.title?.trim() || 'Без названия';
      return `
        <div class="history-item ${activeClass}" data-select-conv="${escapeHtml(conv.uuid)}">
          <span class="history-title" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
          <button type="button" class="history-del" data-del-conv="${escapeHtml(conv.uuid)}" title="Удалить диалог">✕</button>
        </div>
      `;
    })
    .join('');

  drawer.querySelectorAll<HTMLElement>('[data-select-conv]').forEach((row) => {
    row.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('[data-del-conv]')) {
        return;
      }
      const uuid = row.dataset.selectConv!;
      showHistory = false;
      renderHistory();
      post({ type: 'selectConversation', uuid });
    });
  });

  drawer.querySelectorAll<HTMLButtonElement>('[data-del-conv]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const uuid = btn.dataset.delConv!;
      post({ type: 'deleteConversation', uuid });
    });
  });
}

function renderContextBar(): void {
  const bar = document.getElementById('context-bar')!;
  if (!state.activeConversationId || !state.contextTokens) {
    bar.classList.add('hidden');
    return;
  }
  const { token_count, max_context_length } = state.contextTokens;
  const pct = max_context_length > 0 ? Math.min(100, Math.round((token_count / max_context_length) * 100)) : 0;
  bar.classList.remove('hidden');
  bar.innerHTML = `
    <div class="ctx-info">
      <span>Контекст: ${token_count.toLocaleString('ru-RU')} / ${max_context_length.toLocaleString('ru-RU')} (${pct}%)</span>
      <div class="ctx-track"><div class="ctx-fill" style="width:${pct}%"></div></div>
    </div>
    <button type="button" id="btn-compact" class="compact-btn" ${state.isStreaming ? 'disabled' : ''}>Сжать</button>
  `;
  document.getElementById('btn-compact')?.addEventListener('click', () => {
    post({ type: 'compactConversation' });
  });
}

function renderAttachments(): void {
  const container = document.getElementById('attachments')!;
  if (attachments.length === 0) {
    container.innerHTML = '';
    return;
  }
  container.innerHTML = attachments
    .map(
      (a) =>
        `<span class="att-pill">${escapeHtml(a.label)}<button type="button" data-rm-att="${escapeHtml(a.id)}">✕</button></span>`,
    )
    .join('');

  container.querySelectorAll<HTMLButtonElement>('[data-rm-att]').forEach((btn) => {
    btn.addEventListener('click', () => {
      attachments = attachments.filter((a) => a.id !== btn.dataset.rmAtt);
      renderAttachments();
    });
  });
}

function renderMentionPopup(): void {
  const popup = document.getElementById('mention-popup')!;
  if (!mentionOpen || mentionFiles.length === 0) {
    popup.classList.add('hidden');
    return;
  }
  popup.classList.remove('hidden');
  popup.innerHTML = mentionFiles
    .map(
      (f) =>
        `<button type="button" class="mention-item" data-mention-file="${escapeHtml(f)}">${escapeHtml(f)}</button>`,
    )
    .join('');

  popup.querySelectorAll<HTMLButtonElement>('[data-mention-file]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const filePath = btn.dataset.mentionFile!;
      const textarea = document.getElementById('prompt-input') as HTMLTextAreaElement;
      textarea.value = textarea.value.replace(/(?:^|\s)@[^\s@]*$/, ' ').trimStart();
      mentionOpen = false;
      renderMentionPopup();
      post({ type: 'attachWorkspaceFile', path: filePath });
    });
  });
}

function renderApprovalBox(): void {
  const box = document.getElementById('approval-box')!;
  if (!state.pendingApproval) {
    box.classList.add('hidden');
    return;
  }
  const req = state.pendingApproval;
  box.classList.remove('hidden');
  box.innerHTML = `
    <div class="approval-title">
      ${req.isServerTool ? 'Серверный инструмент (MCP/system)' : 'Инструмент рабочего пространства'}:
      <code>${escapeHtml(req.name)}</code>
    </div>
    ${req.arguments ? `<pre class="approval-args">${escapeHtml(req.arguments)}</pre>` : ''}
    <input id="approval-comment" type="text" class="approval-input" placeholder="Опциональный комментарий при отклонении..." />
    <div class="approval-actions">
      <button type="button" id="btn-approve-tool" class="btn-primary">Разрешить</button>
      <button type="button" id="btn-reject-tool" class="btn-secondary">Отклонить</button>
    </div>
  `;

  document.getElementById('btn-approve-tool')!.addEventListener('click', () => {
    post({ type: 'resolveToolApproval', requestId: req.requestId, approved: true });
  });
  document.getElementById('btn-reject-tool')!.addEventListener('click', () => {
    const comment = (document.getElementById('approval-comment') as HTMLInputElement).value;
    post({
      type: 'resolveToolApproval',
      requestId: req.requestId,
      approved: false,
      comment: comment.trim() || undefined,
    });
  });
}

function renderMessages(): void {
  const container = document.getElementById('messages')!;
  const wasNearBottom =
    container.scrollHeight - container.scrollTop - container.clientHeight < 120;

  if (!state.hasToken) {
    container.innerHTML = `
      <div class="empty-state">
        <h3>Добро пожаловать в 1С:Напарник</h3>
        <p>Для начала работы укажите ваш API-ключ из раздела «Ключи доступа» на <strong>code.1c.ai</strong>. Ключ хранится локально в защищённом хранилище VS Code.</p>
        <button type="button" id="btn-onboarding-key" class="btn-primary">Задать API-ключ</button>
      </div>
    `;
    document.getElementById('btn-onboarding-key')!.addEventListener('click', () => {
      post({ type: 'setApiKey' });
    });
    return;
  }

  if (state.messages.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <h3>1С:Напарник готов к работе</h3>
        <p>Задайте вопрос по 1С / BSL, прикрепите файл или выделенный код, либо вызовите команду через правый клик в редакторе.</p>
      </div>
    `;
    return;
  }

  codeBlockRegistry.clear();
  const parts: string[] = [];

  for (const msg of state.messages) {
    if (msg.role === 'user') {
      parts.push(`
        <div class="msg msg-user">
          <div class="msg-role">Вы</div>
          <div class="msg-body user-text">${escapeHtml(msg.content).replace(/\n/g, '<br/>')}</div>
        </div>
      `);
      continue;
    }

    const rendered = renderMarkdown(msg.content || '', msg.id);
    for (const [k, v] of rendered.codeBlocks) {
      codeBlockRegistry.set(k, v);
    }

    const reasoningHtml = msg.reasoningContent
      ? `<details class="reasoning-box">
           <summary>Размышления</summary>
           <div class="reasoning-body">${escapeHtml(msg.reasoningContent).replace(/\n/g, '<br/>')}</div>
         </details>`
      : '';

    const toolsHtml =
      msg.toolExecutions && msg.toolExecutions.length > 0
        ? `<div class="tool-list">
            ${msg.toolExecutions
              .map(
                (t) => `
                <details class="tool-card tool-status-${escapeHtml(t.status)}">
                  <summary>
                    <span class="tool-name">${escapeHtml(t.name)}</span>
                    <span class="tool-badge">${escapeHtml(formatToolStatus(t.status))}</span>
                  </summary>
                  ${t.arguments ? `<pre class="tool-pre">${escapeHtml(t.arguments)}</pre>` : ''}
                  ${t.result ? `<pre class="tool-pre tool-result">${escapeHtml(t.result.slice(0, 2000))}</pre>` : ''}
                </details>
              `,
              )
              .join('')}
          </div>`
        : '';

    parts.push(`
      <div class="msg msg-assistant ${msg.streaming ? 'streaming' : ''}">
        <div class="msg-role">1С:Напарник</div>
        ${reasoningHtml}
        <div class="msg-body">${rendered.html || (msg.streaming ? '<span class="typing">Генерация...</span>' : '')}</div>
        ${toolsHtml}
      </div>
    `);
  }

  if (state.toolProgress) {
    parts.push(`
      <div class="tool-progress">
        Выполняется серверный инструмент: <code>${escapeHtml(state.toolProgress.name)}</code>...
      </div>
    `);
  }

  container.innerHTML = parts.join('');
  if (wasNearBottom) {
    container.scrollTop = container.scrollHeight;
  }
}

function renderAll(): void {
  const titleEl = document.getElementById('conv-title')!;
  titleEl.textContent = state.activeTitle || 'Новый диалог';

  const renameBtn = document.getElementById('btn-rename')!;
  renameBtn.classList.toggle('hidden', !state.activeConversationId);

  const errorBox = document.getElementById('error-box')!;
  if (state.error) {
    errorBox.classList.remove('hidden');
    errorBox.textContent = state.error;
  } else {
    errorBox.classList.add('hidden');
  }

  const sendBtn = document.getElementById('btn-send') as HTMLButtonElement;
  sendBtn.textContent = state.isStreaming ? 'Стоп' : 'Отправить';
  sendBtn.classList.toggle('stop-btn', state.isStreaming);

  renderHistory();
  renderContextBar();
  renderMessages();
  renderApprovalBox();
}

window.addEventListener('message', (event: MessageEvent<HostToWebviewMessage>) => {
  const msg = event.data;
  if (!msg) {
    return;
  }
  switch (msg.type) {
    case 'state':
      state = msg.state;
      renderAll();
      break;
    case 'attachmentAdded':
      attachments.push(msg.attachment);
      renderAttachments();
      break;
    case 'workspaceFiles':
      mentionFiles = msg.files;
      renderMentionPopup();
      break;
    case 'toast':
      showToast(msg.level, msg.message);
      break;
  }
});

buildShell();
post({ type: 'ready' });
