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
  archivedConversations: [],
  isLoadingConversations: false,
  isLoadingArchived: false,
  archivedLoaded: false,
  activeConversationId: null,
  activeTitle: null,
  messages: [],
  isStreaming: false,
  activityStatus: null,
  autoApproveAll: false,
  toolProgress: null,
  contextTokens: null,
  error: null,
  workmateRules: [],
  skills: [],
  canContinue: false,
  canRetry: false,
  pendingApproval: null,
};

let attachments: UiAttachment[] = [];
let showHistory = false;
let historyTab: 'active' | 'archived' = 'active';
let historyFilter = '';
let prevMessageCount = 0;
let prevIsStreaming = false;
let mentionOpen = false;
let mentionFiles: string[] = [];
let slashOpen = false;
let slashQuery = '';
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let toastState: { level: 'info' | 'error'; message: string } | null = null;
const codeBlockRegistry = new Map<string, RenderedCodeBlock>();
const assistantMessageRegistry = new Map<string, string>();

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
          <button type="button" id="btn-history" class="icon-btn history-toggle-btn" title="История диалогов">☰ История</button>
          <span id="conv-title" class="conv-title">Новый диалог</span>
        </div>
        <div class="topbar-right">
          <button type="button" id="btn-rules" class="rules-btn" title="Правила WORKMATE.md">WORKMATE</button>
          <button type="button" id="btn-rename" class="icon-btn hidden" title="Переименовать диалог">✎</button>
          <button type="button" id="btn-new" class="icon-btn" title="Новый диалог">＋</button>
        </div>
      </header>

      <div id="history-drawer" class="history-drawer hidden"></div>
      <div id="context-bar" class="context-bar hidden"></div>
      <div id="toast" class="toast hidden"></div>

      <main id="messages" class="messages"></main>

      <div id="activity-bar" class="activity-bar hidden"></div>
      <div id="approval-box" class="approval-box hidden"></div>
      <div id="error-box" class="error-box hidden"></div>

      <footer id="composer" class="composer">
        <div id="mention-popup" class="mention-popup hidden"></div>
        <div id="slash-popup" class="slash-popup hidden"></div>
        <div class="attach-toolbar">
          <button type="button" class="chip-btn" data-attach="file" title="Прикрепить текущий файл">+ Файл</button>
          <button type="button" class="chip-btn" data-attach="selection" title="Прикрепить выделенный код">+ Выделение</button>
          <button type="button" class="chip-btn" data-attach="diagnostics" title="Прикрепить ошибки редактора">+ Ошибки</button>
          <button type="button" id="btn-at-file" class="chip-btn" title="Выбрать файл из проекта">@ Файл</button>
          <button type="button" id="btn-slash-skill" class="chip-btn" title="Запустить навык SKILL.md">/ Навык</button>
        </div>
        <div class="composer-mode-bar">
          <label class="auto-approve-toggle" id="auto-approve-label" title="Выполнять все действия и инструменты (включая правки файлов, Git и серверные инструменты) без запроса подтверждения. Правки файлов сохраняются в стеке отката.">
            <input type="checkbox" id="chk-auto-approve" />
            <span class="toggle-track"><span class="toggle-thumb"></span></span>
            <span class="toggle-text">Без подтверждений</span>
          </label>
        </div>
        <div id="attachments" class="attachments"></div>
        <div class="input-row">
          <textarea id="prompt-input" rows="2" placeholder="Спросите 1С:Напарник... (@ — файл, / — навык SKILL.md, Enter — отправить)"></textarea>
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
    renderAll();
  });

  document.getElementById('btn-rules')!.addEventListener('click', () => {
    post({ type: 'openWorkmateRules' });
  });

  document.getElementById('btn-new')!.addEventListener('click', () => {
    showHistory = false;
    post({ type: 'newConversation' });
    renderAll();
  });

  document.getElementById('btn-rename')!.addEventListener('click', () => {
    if (!state.activeConversationId) {
      return;
    }
    post({ type: 'requestRenameConversation', uuid: state.activeConversationId });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-attach]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.attach as 'file' | 'selection' | 'diagnostics';
      post({ type: 'requestAttachment', kind });
    });
  });

  document.getElementById('btn-at-file')!.addEventListener('click', () => {
    slashOpen = false;
    renderSlashPopup();
    mentionOpen = !mentionOpen;
    if (mentionOpen) {
      post({ type: 'searchWorkspaceFiles', query: '' });
    }
    renderMentionPopup();
  });

  document.getElementById('btn-slash-skill')!.addEventListener('click', () => {
    mentionOpen = false;
    renderMentionPopup();
    slashOpen = !slashOpen;
    slashQuery = '';
    renderSlashPopup();
  });

  const autoApproveChk = document.getElementById('chk-auto-approve') as HTMLInputElement;
  autoApproveChk.addEventListener('change', () => {
    post({ type: 'setAutoApproveAll', enabled: autoApproveChk.checked });
  });

  const textarea = document.getElementById('prompt-input') as HTMLTextAreaElement;
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitPrompt();
    } else if (e.key === 'Escape') {
      if (mentionOpen) {
        mentionOpen = false;
        renderMentionPopup();
      }
      if (slashOpen) {
        slashOpen = false;
        renderSlashPopup();
      }
    }
  });

  textarea.addEventListener('input', () => {
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(160, Math.max(44, textarea.scrollHeight))}px`;

    const caret = textarea.selectionStart;
    const beforeCaret = textarea.value.slice(0, caret);

    const slashMatch = beforeCaret.match(/^\/([a-zA-Z0-9_-]*)$/);
    if (slashMatch) {
      mentionOpen = false;
      renderMentionPopup();
      slashOpen = true;
      slashQuery = slashMatch[1].toLowerCase();
      renderSlashPopup();
      return;
    }
    if (slashOpen) {
      slashOpen = false;
      renderSlashPopup();
    }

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

  // Delegated click handler inside #messages for code actions, file links, tool actions, copy/continue/retry, and quick chips
  document.getElementById('messages')!.addEventListener('click', (e) => {
    const el = e.target as HTMLElement;

    const codeBtn = el.closest<HTMLButtonElement>('[data-code-action]');
    if (codeBtn) {
      const action = codeBtn.dataset.codeAction as 'copy' | 'insert' | 'diff';
      const id = codeBtn.dataset.codeId ?? '';
      const block = codeBlockRegistry.get(id);
      if (block) {
        post({ type: 'codeAction', action, code: block.code, language: block.language });
      }
      return;
    }

    const fileBtn = el.closest<HTMLButtonElement>('[data-file-path]');
    if (fileBtn) {
      const filePath = fileBtn.dataset.filePath!;
      const line = fileBtn.dataset.fileLine ? Number(fileBtn.dataset.fileLine) : undefined;
      const endLine = fileBtn.dataset.fileEndLine ? Number(fileBtn.dataset.fileEndLine) : undefined;
      post({ type: 'openFileLink', path: filePath, line, endLine });
      return;
    }

    const diffBtn = el.closest<HTMLButtonElement>('[data-tool-diff]');
    if (diffBtn) {
      post({ type: 'openToolDiff', rollbackId: diffBtn.dataset.toolDiff! });
      return;
    }

    const rbBtn = el.closest<HTMLButtonElement>('[data-tool-rollback]');
    if (rbBtn) {
      post({ type: 'rollbackToolEdit', rollbackId: rbBtn.dataset.toolRollback! });
      return;
    }

    const copyMsgBtn = el.closest<HTMLButtonElement>('[data-copy-msg]');
    if (copyMsgBtn) {
      const text = assistantMessageRegistry.get(copyMsgBtn.dataset.copyMsg!);
      if (text !== undefined) {
        post({ type: 'copyMessage', text });
      }
      return;
    }

    if (el.closest('[data-continue-conv]')) {
      post({ type: 'continueConversation' });
      return;
    }

    if (el.closest('[data-retry-msg]')) {
      post({ type: 'retryLastMessage' });
      return;
    }

    const quickSkillBtn = el.closest<HTMLButtonElement>('[data-quick-skill]');
    if (quickSkillBtn) {
      post({ type: 'runSkillFromChat', name: quickSkillBtn.dataset.quickSkill! });
      return;
    }

    if (el.closest('[data-open-rules]')) {
      post({ type: 'openWorkmateRules' });
      return;
    }

    const recentDelBtn = el.closest<HTMLButtonElement>('[data-recent-del]');
    if (recentDelBtn) {
      e.stopPropagation();
      post({ type: 'deleteConversation', uuid: recentDelBtn.dataset.recentDel! });
      return;
    }

    const recentRow = el.closest<HTMLElement>('[data-recent-conv]');
    if (recentRow) {
      post({ type: 'selectConversation', uuid: recentRow.dataset.recentConv! });
      return;
    }

    if (el.closest('[data-open-all-history]')) {
      showHistory = true;
      post({ type: 'refreshConversations' });
      renderAll();
      return;
    }

    if (el.closest('[data-refresh-history]')) {
      post({ type: 'refreshConversations' });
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

  // Direct `/skill-name [optional args]` invocation right from chat composer
  const slashCmd = text.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (slashCmd && state.skills.some((s) => s.name.toLowerCase() === slashCmd[1].toLowerCase())) {
    const matched = state.skills.find((s) => s.name.toLowerCase() === slashCmd[1].toLowerCase())!;
    textarea.value = '';
    textarea.style.height = '44px';
    slashOpen = false;
    renderSlashPopup();
    post({ type: 'runSkillFromChat', name: matched.name, extraInput: slashCmd[2]?.trim() });
    return;
  }

  post({ type: 'sendMessage', text, attachments });
  textarea.value = '';
  textarea.style.height = '44px';
  attachments = [];
  mentionOpen = false;
  slashOpen = false;
  renderAttachments();
  renderMentionPopup();
  renderSlashPopup();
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

function renderHistoryBadge(conv: ChatStateSnapshot['conversations'][number]): string {
  const badges: string[] = [];
  if (conv.folder_title) {
    badges.push(`<span class="history-tag" title="Папка">${escapeHtml(conv.folder_title)}</span>`);
  }
  if (conv.source === 'public_v1') {
    badges.push(`<span class="history-tag history-tag-muted" title="Создан через Public API">API</span>`);
  }
  return badges.join('');
}

function renderHistory(): void {
  const drawer = document.getElementById('history-drawer')!;
  if (!showHistory) {
    drawer.classList.add('hidden');
    return;
  }
  drawer.classList.remove('hidden');

  const sourceList = historyTab === 'archived' ? state.archivedConversations : state.conversations;
  const isLoadingList =
    historyTab === 'archived' ? state.isLoadingArchived : state.isLoadingConversations;

  const q = historyFilter.trim().toLowerCase();
  const filtered = q
    ? sourceList.filter(
        (c) =>
          (c.title ?? 'Без названия').toLowerCase().includes(q) ||
          (c.folder_title ?? '').toLowerCase().includes(q),
      )
    : sourceList;

  const listHtml =
    isLoadingList && sourceList.length === 0
      ? `<div class="history-empty">Загрузка истории диалогов...</div>`
      : filtered.length === 0
        ? `<div class="history-empty">${
            q
              ? 'Совпадений не найдено.'
              : historyTab === 'archived'
                ? 'Архивных диалогов нет.'
                : 'Диалогов пока нет.'
          }</div>`
        : filtered
            .map((conv) => {
              const activeClass = conv.uuid === state.activeConversationId ? 'active' : '';
              const title = conv.title?.trim() || 'Без названия';
              const dateStr = conv.last_activity
                ? new Date(conv.last_activity).toLocaleDateString('ru-RU', {
                    day: '2-digit',
                    month: '2-digit',
                  })
                : '';
              const badgesHtml = renderHistoryBadge(conv);
              return `
                <div class="history-item ${activeClass}" data-select-conv="${escapeHtml(conv.uuid)}">
                  <span class="history-left">
                    <span class="history-title" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
                    ${badgesHtml}
                  </span>
                  <span class="history-right">
                    ${dateStr ? `<span class="history-date">${escapeHtml(dateStr)}</span>` : ''}
                    <button type="button" class="history-del" data-del-conv="${escapeHtml(conv.uuid)}" title="Удалить диалог">✕</button>
                  </span>
                </div>
              `;
            })
            .join('');

  drawer.innerHTML = `
    <div class="history-header-actions">
      <button type="button" id="btn-list-new-chat" class="btn-primary history-new-btn">＋ Новый диалог</button>
    </div>
    <div class="history-tabs">
      <button type="button" class="history-tab ${historyTab === 'active' ? 'active' : ''}" data-history-tab="active">Диалоги (${state.conversations.length})</button>
      <button type="button" class="history-tab ${historyTab === 'archived' ? 'active' : ''}" data-history-tab="archived">Архив${state.archivedLoaded ? ` (${state.archivedConversations.length})` : ''}</button>
    </div>
    <div class="history-toolbar">
      <input type="text" id="history-search" class="history-search" placeholder="Поиск по диалогам (${sourceList.length})..." value="${escapeHtml(historyFilter)}" />
      <button type="button" id="btn-refresh-history" class="icon-btn" title="Обновить список диалогов">↻</button>
    </div>
    <div class="history-list">${listHtml}</div>
  `;

  document.getElementById('btn-list-new-chat')?.addEventListener('click', () => {
    showHistory = false;
    post({ type: 'newConversation' });
    renderAll();
  });

  drawer.querySelectorAll<HTMLButtonElement>('[data-history-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.historyTab as 'active' | 'archived';
      historyTab = next;
      if (next === 'archived' && !state.archivedLoaded && !state.isLoadingArchived) {
        post({ type: 'loadArchivedConversations' });
      }
      renderHistory();
    });
  });

  document.getElementById('btn-refresh-history')?.addEventListener('click', () => {
    if (historyTab === 'archived') {
      post({ type: 'loadArchivedConversations' });
    } else {
      post({ type: 'refreshConversations' });
    }
  });

  const searchInput = document.getElementById('history-search') as HTMLInputElement;
  searchInput.addEventListener('input', () => {
    historyFilter = searchInput.value;
    renderHistory();
    const restored = document.getElementById('history-search') as HTMLInputElement | null;
    restored?.focus();
    restored?.setSelectionRange(historyFilter.length, historyFilter.length);
  });

  drawer.querySelectorAll<HTMLElement>('[data-select-conv]').forEach((row) => {
    row.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('[data-del-conv]')) {
        return;
      }
      const uuid = row.dataset.selectConv!;
      showHistory = false;
      renderAll();
      if (uuid !== state.activeConversationId) {
        post({ type: 'selectConversation', uuid });
      }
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
  const pct =
    max_context_length > 0 ? Math.min(100, Math.round((token_count / max_context_length) * 100)) : 0;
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

function renderSlashPopup(): void {
  const popup = document.getElementById('slash-popup')!;
  if (!slashOpen) {
    popup.classList.add('hidden');
    return;
  }
  const filtered = state.skills.filter(
    (s) =>
      !slashQuery ||
      s.name.toLowerCase().includes(slashQuery) ||
      s.description.toLowerCase().includes(slashQuery),
  );
  if (filtered.length === 0) {
    popup.classList.add('hidden');
    return;
  }
  popup.classList.remove('hidden');
  popup.innerHTML = filtered
    .slice(0, 12)
    .map(
      (s) => `
      <button type="button" class="slash-item" data-run-skill="${escapeHtml(s.name)}">
        <span class="slash-name">/${escapeHtml(s.name)} ${s.source === 'workspace' ? '<em class="slash-tag">проект</em>' : ''}</span>
        <span class="slash-desc">${escapeHtml(s.description)}</span>
      </button>
    `,
    )
    .join('');

  popup.querySelectorAll<HTMLButtonElement>('[data-run-skill]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const name = btn.dataset.runSkill!;
      const textarea = document.getElementById('prompt-input') as HTMLTextAreaElement;
      textarea.value = '';
      textarea.style.height = '44px';
      slashOpen = false;
      renderSlashPopup();
      post({ type: 'runSkillFromChat', name });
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

function renderToolCard(t: UiToolExecution): string {
  const actions: string[] = [];
  if (t.filePath) {
    const lineAttr = t.startLine ? ` data-file-line="${t.startLine}"` : '';
    const endAttr = t.endLine ? ` data-file-end-line="${t.endLine}"` : '';
    actions.push(
      `<button type="button" class="tool-act-btn" data-file-path="${escapeHtml(t.filePath)}"${lineAttr}${endAttr}>Открыть</button>`,
    );
  }
  if (t.rollbackId && t.hasDiff) {
    actions.push(
      `<button type="button" class="tool-act-btn" data-tool-diff="${escapeHtml(t.rollbackId)}">Diff</button>`,
    );
  }
  if (t.rollbackId) {
    if (t.rolledBack) {
      actions.push(`<span class="tool-rolled-back">Откачено</span>`);
    } else {
      actions.push(
        `<button type="button" class="tool-act-btn tool-act-danger" data-tool-rollback="${escapeHtml(t.rollbackId)}">Откатить</button>`,
      );
    }
  }

  const runningSpinner = t.status === 'running' ? `<span class="spinner spinner-xs" aria-hidden="true"></span>` : '';

  return `
    <details class="tool-card tool-status-${escapeHtml(t.status)}">
      <summary>
        <span class="tool-name">${escapeHtml(t.name)}${t.filePath ? ` · <span class="tool-file-label">${escapeHtml(t.filePath)}</span>` : ''}</span>
        <span class="tool-badge">${runningSpinner}${escapeHtml(formatToolStatus(t.status))}</span>
      </summary>
      ${actions.length > 0 ? `<div class="tool-card-actions">${actions.join('')}</div>` : ''}
      ${t.arguments ? `<pre class="tool-pre">${escapeHtml(t.arguments)}</pre>` : ''}
      ${t.result ? `<pre class="tool-pre tool-result">${escapeHtml(t.result.slice(0, 2000))}</pre>` : ''}
    </details>
  `;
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
    const recentHtml = state.isLoadingConversations && state.conversations.length === 0
      ? `<div class="recent-section"><div class="recent-header"><span>Последние диалоги</span></div><div class="history-empty">Загрузка истории...</div></div>`
      : state.conversations.length > 0
        ? `
          <div class="recent-section">
            <div class="recent-header">
              <span>Последние диалоги (${state.conversations.length})</span>
              <button type="button" class="recent-refresh" data-refresh-history="1" title="Обновить">↻</button>
            </div>
            <div class="recent-list">
              ${state.conversations
                .slice(0, 8)
                .map((conv) => {
                  const title = conv.title?.trim() || 'Без названия';
                  const dateStr = conv.last_activity
                    ? new Date(conv.last_activity).toLocaleDateString('ru-RU', {
                        day: '2-digit',
                        month: '2-digit',
                      })
                    : '';
                  const badgesHtml = renderHistoryBadge(conv);
                  return `
                    <div class="recent-item" data-recent-conv="${escapeHtml(conv.uuid)}">
                      <span class="history-left">
                        <span class="history-title" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
                        ${badgesHtml}
                      </span>
                      <span class="history-right">
                        ${dateStr ? `<span class="history-date">${escapeHtml(dateStr)}</span>` : ''}
                        <button type="button" class="history-del" data-recent-del="${escapeHtml(conv.uuid)}" title="Удалить диалог">✕</button>
                      </span>
                    </div>
                  `;
                })
                .join('')}
            </div>
            ${
              state.conversations.length > 8
                ? `<button type="button" class="recent-all-btn" data-open-all-history="1">Показать все диалоги (${state.conversations.length})</button>`
                : ''
            }
          </div>
        `
        : `
          <div class="recent-section">
            <div class="recent-header">
              <span>История диалогов</span>
              <button type="button" class="recent-refresh" data-refresh-history="1" title="Обновить">↻</button>
            </div>
            <div class="history-empty">
              Диалогов пока нет.
            </div>
          </div>
        `;

    container.innerHTML = `
      <div class="empty-state">
        <h3>1С:Напарник готов к работе</h3>
        <p>Задайте вопрос по 1С / BSL, введите <code>@</code> для выбора файла или <code>/</code> для запуска навыка <code>SKILL.md</code>.</p>
        <div class="quick-chips">
          <button type="button" class="quick-chip" data-quick-skill="git-review">/git-review — Ревью изменений</button>
          <button type="button" class="quick-chip" data-quick-skill="triage-problems">/triage-problems — Приоритет проблем</button>
          <button type="button" class="quick-chip" data-quick-skill="explain-object">/explain-object — Обзор объекта 1С</button>
          <button type="button" class="quick-chip" data-open-rules="1">Правила WORKMATE.md</button>
        </div>
        ${recentHtml}
      </div>
    `;
    return;
  }

  codeBlockRegistry.clear();
  assistantMessageRegistry.clear();
  const parts: string[] = [];

  for (let idx = 0; idx < state.messages.length; idx++) {
    const msg = state.messages[idx];
    const isLast = idx === state.messages.length - 1;

    if (msg.role === 'user') {
      let userBodyHtml: string;
      if (msg.content.includes('```')) {
        const renderedUser = renderMarkdown(msg.content, `u-${msg.id}`);
        for (const [k, v] of renderedUser.codeBlocks) {
          codeBlockRegistry.set(k, v);
        }
        userBodyHtml = renderedUser.html;
      } else {
        userBodyHtml = escapeHtml(msg.content).replace(/\n/g, '<br/>');
      }
      parts.push(`
        <div class="msg msg-user">
          <div class="msg-role">Вы</div>
          <div class="msg-body user-text">${userBodyHtml}</div>
        </div>
      `);
      continue;
    }

    assistantMessageRegistry.set(msg.id, msg.content || '');
    const rendered = renderMarkdown(msg.content || '', msg.id);
    for (const [k, v] of rendered.codeBlocks) {
      codeBlockRegistry.set(k, v);
    }

    const isThinkingNow = Boolean(msg.streaming && msg.reasoningContent && !msg.content);
    const reasoningHtml = msg.reasoningContent
      ? `<details class="reasoning-box ${isThinkingNow ? 'reasoning-active' : ''}"${isThinkingNow ? ' open' : ''}>
           <summary>${isThinkingNow ? '<span class="spinner spinner-xs" aria-hidden="true"></span> Размышляет…' : 'Размышления'}</summary>
           <div class="reasoning-body">${escapeHtml(msg.reasoningContent).replace(/\n/g, '<br/>')}</div>
         </details>`
      : '';

    const toolsHtml =
      msg.toolExecutions && msg.toolExecutions.length > 0
        ? `<div class="tool-list">${msg.toolExecutions.map(renderToolCard).join('')}</div>`
        : '';

    const footerActions: string[] = [];
    if (isLast && !msg.streaming) {
      if (state.canContinue) {
        footerActions.push(
          `<button type="button" class="msg-action-btn" data-continue-conv="1" title="Продолжить ответ">Продолжить</button>`,
        );
      }
      if (state.canRetry) {
        footerActions.push(
          `<button type="button" class="msg-action-btn" data-retry-msg="1" title="Повторить последний запрос">Повторить</button>`,
        );
      }
    }

    const streamingHeaderBadge = msg.streaming
      ? `<span class="streaming-badge"><span class="spinner spinner-xs" aria-hidden="true"></span>${escapeHtml(isThinkingNow ? 'Размышляет…' : msg.content ? 'Готовит ответ…' : 'Думает…')}</span>`
      : '';

    const bodyInner = rendered.html
      ? `${rendered.html}${msg.streaming ? '<span class="streaming-cursor" aria-hidden="true"></span>' : ''}`
      : msg.streaming
        ? `<div class="thinking-inline"><span class="thinking-dots" aria-hidden="true"><span></span><span></span><span></span></span><span>${escapeHtml(isThinkingNow ? 'Анализирует задачу…' : 'Готовит ответ…')}</span></div>`
        : '';

    parts.push(`
      <div class="msg msg-assistant ${msg.streaming ? 'streaming' : ''}">
        <div class="msg-header">
          <span class="msg-role-wrap">
            <span class="msg-role">1С:Напарник</span>
            ${streamingHeaderBadge}
          </span>
          ${
            !msg.streaming && msg.content
              ? `<button type="button" class="msg-copy-btn" data-copy-msg="${escapeHtml(msg.id)}" title="Копировать ответ">Копировать</button>`
              : ''
          }
        </div>
        ${reasoningHtml}
        <div class="msg-body">${bodyInner}</div>
        ${toolsHtml}
        ${footerActions.length > 0 ? `<div class="msg-footer-actions">${footerActions.join('')}</div>` : ''}
      </div>
    `);
  }

  const lastMessage = state.messages[state.messages.length - 1];
  const hasStreamingAssistantBubble = Boolean(
    lastMessage && lastMessage.role === 'assistant' && lastMessage.streaming,
  );

  if (state.toolProgress) {
    parts.push(`
      <div class="tool-progress">
        <span class="spinner spinner-sm" aria-hidden="true"></span>
        <span>Выполняется серверный инструмент: <code>${escapeHtml(state.toolProgress.name)}</code>…</span>
      </div>
    `);
  } else if (state.isStreaming && !hasStreamingAssistantBubble && !state.pendingApproval) {
    parts.push(`
      <div class="msg msg-assistant thinking-card">
        <div class="msg-header">
          <span class="msg-role-wrap">
            <span class="msg-role">1С:Напарник</span>
          </span>
        </div>
        <div class="thinking-inline">
          <span class="spinner spinner-sm" aria-hidden="true"></span>
          <span>${escapeHtml(state.activityStatus || 'Думает…')}</span>
          <span class="thinking-dots" aria-hidden="true"><span></span><span></span><span></span></span>
        </div>
      </div>
    `);
  }

  container.innerHTML = parts.join('');
  if (wasNearBottom) {
    container.scrollTop = container.scrollHeight;
  }
}

function renderAll(): void {
  const hasOpenChat = Boolean(state.activeConversationId || state.messages.length > 0);
  const titleEl = document.getElementById('conv-title')!;
  titleEl.textContent = showHistory
    ? `Диалоги (${state.conversations.length})`
    : state.activeTitle || 'Новый диалог';

  const historyBtn = document.getElementById('btn-history')!;
  if (showHistory) {
    historyBtn.classList.toggle('hidden', !hasOpenChat);
    historyBtn.textContent = 'В чат →';
    historyBtn.title = 'Вернуться к открытому диалогу';
  } else {
    historyBtn.classList.remove('hidden');
    if (hasOpenChat) {
      historyBtn.textContent = '← Назад';
      historyBtn.title = `К списку диалогов (${state.conversations.length})`;
    } else {
      historyBtn.textContent =
        state.conversations.length > 0 ? `← Диалоги (${state.conversations.length})` : '← Диалоги';
      historyBtn.title = `К списку диалогов (${state.conversations.length})`;
    }
  }

  const renameBtn = document.getElementById('btn-rename')!;
  renameBtn.classList.toggle('hidden', showHistory || !state.activeConversationId);

  const messagesEl = document.getElementById('messages')!;
  const composerEl = document.getElementById('composer')!;
  messagesEl.classList.toggle('hidden', showHistory);
  composerEl.classList.toggle('hidden', showHistory);

  const rulesBtn = document.getElementById('btn-rules')!;
  const rulesCount = state.workmateRules.length;
  rulesBtn.textContent = rulesCount > 0 ? `WORKMATE (${rulesCount})` : 'WORKMATE';
  rulesBtn.classList.toggle('active', rulesCount > 0);
  rulesBtn.title =
    rulesCount > 0
      ? `Активные правила: ${state.workmateRules.map((r) => r.path).join(', ')}`
      : 'Создать или открыть правила WORKMATE.md';

  const errorBox = document.getElementById('error-box')!;
  if (state.error) {
    errorBox.classList.remove('hidden');
    errorBox.textContent = state.error;
  } else {
    errorBox.classList.add('hidden');
  }

  const activityBar = document.getElementById('activity-bar')!;
  if (state.isStreaming && state.activityStatus) {
    activityBar.classList.remove('hidden');
    activityBar.innerHTML = `
      <span class="spinner spinner-sm" aria-hidden="true"></span>
      <span class="activity-text">${escapeHtml(state.activityStatus)}</span>
      <span class="thinking-dots" aria-hidden="true"><span></span><span></span><span></span></span>
    `;
  } else {
    activityBar.classList.add('hidden');
    activityBar.innerHTML = '';
  }

  const autoApproveChk = document.getElementById('chk-auto-approve') as HTMLInputElement;
  autoApproveChk.checked = state.autoApproveAll;
  const autoApproveLabel = document.getElementById('auto-approve-label')!;
  autoApproveLabel.classList.toggle('active', state.autoApproveAll);

  const sendBtn = document.getElementById('btn-send') as HTMLButtonElement;
  sendBtn.textContent = state.isStreaming ? 'Стоп' : 'Отправить';
  sendBtn.classList.toggle('stop-btn', state.isStreaming);

  renderHistory();
  if (showHistory) {
    document.getElementById('context-bar')!.classList.add('hidden');
  } else {
    renderContextBar();
    renderMessages();
  }
  renderApprovalBox();
}

window.addEventListener('message', (event: MessageEvent<HostToWebviewMessage>) => {
  const msg = event.data;
  if (!msg) {
    return;
  }
  switch (msg.type) {
    case 'state': {
      const next = msg.state;
      // Automatically switch from list view back into chat when a command starts streaming or adds messages
      if (
        showHistory &&
        ((!prevIsStreaming && next.isStreaming) ||
          (next.messages.length > prevMessageCount && next.activeConversationId === state.activeConversationId))
      ) {
        showHistory = false;
      }
      prevMessageCount = next.messages.length;
      prevIsStreaming = next.isStreaming;
      state = next;
      renderAll();
      break;
    }
    case 'attachmentAdded':
      attachments.push(msg.attachment);
      if (showHistory) {
        showHistory = false;
        renderAll();
      }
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
