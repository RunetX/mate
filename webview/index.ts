import { ChatWorkMode, ToolApprovalMode } from '../src/api/types';
import {
  ChatStateSnapshot,
  HostToWebviewMessage,
  UiAttachment,
  UiToolExecution,
  WebviewToHostMessage,
} from '../src/chat/protocol';
import { escapeHtml } from './markdown';
import { MessageMarkdown } from './messageMarkdown';

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewToHostMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const vscode = acquireVsCodeApi();

let state: ChatStateSnapshot = {
  hasToken: false,
  modelLabel: 'Напарник',
  nativeModel: true,
  textOnly: false,
  localConversation: false,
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
  toolApprovalMode: 'changes',
  chatAutoApproved: false,
  workMode: 'build',
  toolProgress: null,
  contextTokens: null,
  compactStatus: null,
  error: null,
  workmateRules: [],
  skills: [],
  supportsFeedback: true,
  canRetryError: false,
  pendingApproval: null,
};

let attachments: UiAttachment[] = [];
let showHistory = false;
let historyReported = false;
let historyTab: 'active' | 'archived' = 'active';
let historyFilter = '';
let prevMessageCount = 0;
let prevIsStreaming = false;
let attachMenuOpen = false;
let mentionOpen = false;
let mentionFiles: string[] = [];
let slashOpen = false;
let slashQuery = '';

const SEND_ICON_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 2.5a.75.75 0 0 1 .53.22l4.25 4.25a.75.75 0 0 1-1.06 1.06L8.75 5.06V13a.75.75 0 0 1-1.5 0V5.06L4.28 8.03a.75.75 0 0 1-1.06-1.06l4.25-4.25A.75.75 0 0 1 8 2.5Z"/></svg>';
const STOP_ICON_SVG =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="2"/></svg>';
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let toastState: { level: 'info' | 'error'; message: string } | null = null;
const messageMarkdown = new MessageMarkdown();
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
        <div id="attach-popup" class="attach-popup hidden">
          <button type="button" class="attach-menu-item" data-attach="file">
            <span class="attach-menu-title">Текущий файл</span>
            <span class="attach-menu-hint">Активный редактор</span>
          </button>
          <button type="button" class="attach-menu-item" data-attach="selection">
            <span class="attach-menu-title">Выделенный код</span>
            <span class="attach-menu-hint">Текущее выделение</span>
          </button>
          <button type="button" class="attach-menu-item" data-attach="diagnostics">
            <span class="attach-menu-title">Ошибки редактора</span>
            <span class="attach-menu-hint">Панель «Проблемы»</span>
          </button>
          <button type="button" class="attach-menu-item hidden" id="btn-upload-talks">
            <span class="attach-menu-title">Загрузить вложение в Напарник</span>
            <span class="attach-menu-hint">Файл проекта</span>
          </button>
          <button type="button" class="attach-menu-item" id="btn-at-file">
            <span class="attach-menu-title">Выбрать файл проекта</span>
            <span class="attach-menu-hint">@</span>
          </button>
        </div>
        <div id="mention-popup" class="mention-popup hidden"></div>
        <div id="slash-popup" class="slash-popup hidden"></div>

        <div class="composer-box">
          <div id="attachments" class="attachments hidden"></div>
          <textarea id="prompt-input" rows="1" placeholder="Спросите Кента… (@ файл, / навык)"></textarea>
          <div class="composer-footer">
            <div class="composer-tools">
              <button type="button" id="btn-attach-menu" class="composer-icon-btn" title="Добавить контекст (файл, выделение, ошибки)" aria-label="Добавить контекст">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 3a.75.75 0 0 1 .75.75v3.5h3.5a.75.75 0 0 1 0 1.5h-3.5v3.5a.75.75 0 0 1-1.5 0v-3.5h-3.5a.75.75 0 0 1 0-1.5h3.5v-3.5A.75.75 0 0 1 8 3Z"/></svg>
              </button>
              <button type="button" id="btn-slash-skill" class="composer-icon-btn" title="Запустить навык SKILL.md (/)" aria-label="Запустить навык">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M10.72 2.22a.75.75 0 0 1 .22 1.04l-4.5 9.5a.75.75 0 1 1-1.36-.64l4.5-9.5a.75.75 0 0 1 1.14-.4Z"/></svg>
              </button>
              <span class="composer-divider" aria-hidden="true"></span>
              <button type="button" id="btn-work-mode" class="composer-pill-btn" title="Режим работы (Shift+Tab)">Исполнение</button>
              <span class="composer-select-wrap" title="Режим подтверждения действий Кента">
                <select id="sel-tool-mode" class="composer-select" aria-label="Режим подтверждения действий">
                  <option value="confirm">Спрашивать всегда</option>
                  <option value="changes">При изменении</option>
                  <option value="auto">Авто</option>
                  <option value="readonly">Только чтение</option>
                </select>
                <svg class="composer-select-chevron" width="10" height="10" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.22 6.22a.75.75 0 0 1 1.06 0L8 8.94l2.72-2.72a.75.75 0 1 1 1.06 1.06l-3.25 3.25a.75.75 0 0 1-1.06 0L4.22 7.28a.75.75 0 0 1 0-1.06Z"/></svg>
              </span>
            </div>
            <button type="button" id="btn-send" class="composer-send-btn" title="Отправить (Enter)" aria-label="Отправить">${SEND_ICON_SVG}</button>
          </div>
        </div>
        <button type="button" id="btn-model" class="model-picker" aria-label="Выбрать модель">
          <span id="model-name"></span><span aria-hidden="true">⌄</span>
        </button>
        <div id="model-limit" class="model-limit hidden">Только текст. Модель не может вызывать инструменты, менять файлы и ставить AI-маркеры.</div>
      </footer>
    </div>
  `;

  document.getElementById('btn-model')!.addEventListener('click', () => post({ type: 'selectModel' }));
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

  const closeComposerPopups = (): void => {
    if (attachMenuOpen) {
      attachMenuOpen = false;
      renderAttachMenu();
    }
    if (mentionOpen) {
      mentionOpen = false;
      renderMentionPopup();
    }
    if (slashOpen) {
      slashOpen = false;
      renderSlashPopup();
    }
  };

  document.getElementById('btn-attach-menu')!.addEventListener('click', (e) => {
    e.stopPropagation();
    mentionOpen = false;
    renderMentionPopup();
    slashOpen = false;
    renderSlashPopup();
    attachMenuOpen = !attachMenuOpen;
    renderAttachMenu();
  });

  document.querySelectorAll<HTMLButtonElement>('[data-attach]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.attach as 'file' | 'selection' | 'diagnostics';
      attachMenuOpen = false;
      renderAttachMenu();
      post({ type: 'requestAttachment', kind });
    });
  });

  document.getElementById('btn-upload-talks')!.addEventListener('click', () => {
    attachMenuOpen = false;
    renderAttachMenu();
    if (state.talks) post({ type: 'uploadTalksAttachment' });
  });

  document.getElementById('btn-at-file')!.addEventListener('click', (e) => {
    e.stopPropagation();
    attachMenuOpen = false;
    renderAttachMenu();
    slashOpen = false;
    renderSlashPopup();
    mentionOpen = true;
    post({ type: 'searchWorkspaceFiles', query: '' });
    renderMentionPopup();
  });

  document.getElementById('btn-slash-skill')!.addEventListener('click', (e) => {
    e.stopPropagation();
    attachMenuOpen = false;
    renderAttachMenu();
    mentionOpen = false;
    renderMentionPopup();
    slashOpen = !slashOpen;
    slashQuery = '';
    renderSlashPopup();
  });

  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) {
      return;
    }
    if (
      !target.closest('#attach-popup') &&
      !target.closest('#mention-popup') &&
      !target.closest('#slash-popup') &&
      !target.closest('#btn-attach-menu') &&
      !target.closest('#btn-slash-skill')
    ) {
      closeComposerPopups();
    }
  });

  document.getElementById('btn-work-mode')!.addEventListener('click', () => {
    const next: ChatWorkMode = state.workMode === 'plan' ? 'build' : 'plan';
    post({ type: 'setWorkMode', mode: next });
  });

  const toolModeSel = document.getElementById('sel-tool-mode') as HTMLSelectElement;
  toolModeSel.addEventListener('change', () => {
    post({ type: 'setToolApprovalMode', mode: toolModeSel.value as ToolApprovalMode });
  });

  const textarea = document.getElementById('prompt-input') as HTMLTextAreaElement;
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && e.shiftKey && !state.textOnly) {
      e.preventDefault();
      const next: ChatWorkMode = state.workMode === 'plan' ? 'build' : 'plan';
      post({ type: 'setWorkMode', mode: next });
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitPrompt();
    } else if (e.key === 'Escape') {
      closeComposerPopups();
    }
  });

  textarea.addEventListener('input', () => {
    textarea.style.height = 'auto';
    const nextHeight = Math.min(160, Math.max(36, textarea.scrollHeight));
    textarea.style.height = `${nextHeight}px`;
    textarea.style.overflowY = textarea.scrollHeight > 160 ? 'auto' : 'hidden';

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
      const block = messageMarkdown.codeBlocks.get(id);
      if (block) {
        post({ type: 'codeAction', action, code: block.code, language: block.language });
      }
      return;
    }

    const link = el.closest<HTMLButtonElement>('[data-external-url]');
    if (link?.dataset.externalUrl) {
      post({ type: 'openExternalLink', url: link.dataset.externalUrl });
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

    const regenBtn = el.closest<HTMLButtonElement>('[data-regen-msg]');
    if (regenBtn) {
      post({ type: 'regenerateMessage', messageId: regenBtn.dataset.regenMsg! });
      return;
    }

    const likeBtn = el.closest<HTMLButtonElement>('[data-like-msg]');
    if (likeBtn) {
      const messageId = likeBtn.dataset.likeMsg!;
      const score = Number(likeBtn.dataset.likeScore) as 1 | -1 | 0;
      post({ type: 'likeMessage', messageId, score });
      return;
    }

    if (el.closest('[data-open-all-history]')) {
      showHistory = true;
      post({ type: 'refreshConversations' });
      renderAll();
      return;
    }
  });
}

function submitPrompt(): void {
  if (state.isStreaming || compactBusy()) {
    return;
  }
  const textarea = document.getElementById('prompt-input') as HTMLTextAreaElement;
  const text = textarea.value.trim();
  if (!text && (state.talks ? !attachments.some(a => a.uuid) : attachments.length === 0)) {
    return;
  }

  if (!state.hasToken) {
    post({ type: 'setApiKey' });
    return;
  }

  // Direct `/skill-name [optional args]` invocation right from chat composer
  const slashCmd = text.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (slashCmd && state.skills.some((s) => s.name.toLowerCase() === slashCmd[1].toLowerCase())) {
    const matched = state.skills.find((s) => s.name.toLowerCase() === slashCmd[1].toLowerCase())!;
    textarea.value = '';
    textarea.style.height = '36px';
    textarea.style.overflowY = 'hidden';
    attachMenuOpen = false;
    slashOpen = false;
    renderAttachMenu();
    renderSlashPopup();
    post({ type: 'runSkillFromChat', name: matched.name, extraInput: slashCmd[2]?.trim() });
    return;
  }

  post({ type: 'sendMessage', text: state.talks ? textarea.value : text, attachments });
  textarea.value = '';
  textarea.style.height = '36px';
  textarea.style.overflowY = 'hidden';
  attachments = [];
  attachMenuOpen = false;
  mentionOpen = false;
  slashOpen = false;
  renderAttachMenu();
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
  if (conv.local) {
    badges.push('<span class="history-tag">' + (conv.linked ? 'Смешанный' : 'Локальный') + '</span>');
  }
  if (conv.folder_title) {
    badges.push(`<span class="history-tag" title="Папка">${escapeHtml(conv.folder_title)}</span>`);
  }
  if (conv.source === 'public_v1') {
    badges.push(`<span class="history-tag history-tag-muted" title="Создан через Public API">API</span>`);
  }
  return badges.join('');
}

function groupConversations(
  items: ChatStateSnapshot['conversations'],
  isArchivedTab: boolean,
): Array<{ label: string; items: ChatStateSnapshot['conversations'] }> {
  if (isArchivedTab) {
    return items.length > 0 ? [{ label: '', items }] : [];
  }

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 24 * 60 * 60 * 1000;
  const startOfWeek = startOfToday - 7 * 24 * 60 * 60 * 1000;

  const pinned: ChatStateSnapshot['conversations'] = [];
  const today: ChatStateSnapshot['conversations'] = [];
  const yesterday: ChatStateSnapshot['conversations'] = [];
  const week: ChatStateSnapshot['conversations'] = [];
  const earlier: ChatStateSnapshot['conversations'] = [];

  for (const conv of items) {
    if (conv.ui_group === 'pinned') {
      pinned.push(conv);
      continue;
    }
    const ts = Date.parse(conv.last_activity || conv.create_time || '');
    if (!Number.isFinite(ts) || ts < startOfWeek) {
      earlier.push(conv);
    } else if (ts >= startOfToday) {
      today.push(conv);
    } else if (ts >= startOfYesterday) {
      yesterday.push(conv);
    } else {
      week.push(conv);
    }
  }

  const groups: Array<{ label: string; items: ChatStateSnapshot['conversations'] }> = [];
  if (pinned.length > 0) groups.push({ label: 'Закреплённые', items: pinned });
  if (today.length > 0) groups.push({ label: 'Сегодня', items: today });
  if (yesterday.length > 0) groups.push({ label: 'Вчера', items: yesterday });
  if (week.length > 0) groups.push({ label: 'Последние 7 дней', items: week });
  if (earlier.length > 0) groups.push({ label: 'Ранее', items: earlier });
  return groups;
}

function renderHistoryRow(conv: ChatStateSnapshot['conversations'][number]): string {
  const activeClass = conv.uuid === state.activeConversationId ? 'active' : '';
  const title = conv.title?.trim() || 'Без имени';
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
        <button type="button" class="history-del" data-del-conv="${escapeHtml(conv.uuid)}" title="Удалить">✕</button>
      </span>
    </div>
  `;
}

function renderHistory(): void {
  if (historyReported !== showHistory) {
    historyReported = showHistory;
    post({ type: 'historyVisibility', visible: showHistory });
  }
  const drawer = document.getElementById('history-drawer')!;
  if (!showHistory) {
    drawer.classList.add('hidden');
    return;
  }
  drawer.classList.remove('hidden');

  if (!state.nativeModel) historyTab = 'active';
  const sourceList = historyTab === 'archived' ? state.archivedConversations : state.conversations;
  const isLoadingList =
    historyTab === 'archived' ? state.isLoadingArchived : state.isLoadingConversations;

  const q = historyFilter.trim().toLowerCase();
  const oldList = drawer.querySelector<HTMLElement>('.history-list');
  const scrollTop = oldList?.dataset.tab === historyTab && oldList.dataset.query === q
    ? oldList.scrollTop : 0;
  const filtered = q
    ? sourceList.filter(
        (c) =>
          (c.title ?? 'Без имени').toLowerCase().includes(q) ||
          (c.folder_title ?? '').toLowerCase().includes(q),
      )
    : sourceList;

  let listHtml: string;
  if (isLoadingList && sourceList.length === 0) {
    listHtml = `<div class="history-empty">Загрузка истории диалогов…</div>`;
  } else if (filtered.length === 0) {
    listHtml = `<div class="history-empty">${
      q
        ? 'Ничего не найдено'
        : historyTab === 'archived'
          ? 'Архивных диалогов нет.'
          : 'Диалогов пока нет.'
    }</div>`;
  } else {
    const groups = groupConversations(filtered, historyTab === 'archived');
    listHtml = groups
      .map(
        (g) => `
        ${g.label ? `<div class="history-group-title">${escapeHtml(g.label)}</div>` : ''}
        ${g.items.map(renderHistoryRow).join('')}
      `,
      )
      .join('');
  }

  drawer.innerHTML = `
    <div class="history-header-actions">
      <button type="button" id="btn-list-new-chat" class="btn-primary history-new-btn">＋ Новый диалог</button>
    </div>
    <div class="history-tabs">
      <button type="button" class="history-tab ${historyTab === 'active' ? 'active' : ''}" data-history-tab="active">Диалоги (${state.conversations.length})</button>
      <button type="button" class="history-tab ${state.nativeModel ? '' : 'hidden'} ${historyTab === 'archived' ? 'active' : ''}" data-history-tab="archived">Архив${state.archivedLoaded ? ` (${state.archivedConversations.length})` : ''}</button>
    </div>
    <div class="history-toolbar">
      <input type="text" id="history-search" class="history-search" placeholder="Поиск диалогов…" value="${escapeHtml(historyFilter)}" />
      ${state.workspaceFilterCount !== undefined ? `
        <button type="button" id="btn-history-workspaces" class="icon-btn" title="Рабочие области" aria-label="Рабочие области" ${state.isLoadingConversations ? 'disabled' : ''}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="M1.5 2.5h13l-5 6v4l-3 1v-5z"/></svg>
          ${state.workspaceFilterCount || ''}
        </button>` : ''}
      <button type="button" id="btn-refresh-history" class="icon-btn" title="Обновить">↻</button>
    </div>
    <div class="history-list">${listHtml}
      ${historyTab === 'active' && state.hasMoreChats ? `<button type="button" class="history-new-btn btn-secondary" id="btn-history-more" ${isLoadingList ? 'disabled' : ''}>Загрузить ещё</button>` : ''}
    </div>
  `;
  const list = drawer.querySelector<HTMLElement>('.history-list')!;
  list.dataset.tab = historyTab;
  list.dataset.query = q;
  list.scrollTop = scrollTop;
  document.getElementById('btn-history-workspaces')?.addEventListener('click', () => {
    post({ type: 'filterWorkspaces', archived: historyTab === 'archived' });
  });
  document.getElementById('btn-history-more')?.addEventListener('click', () => post({ type: 'moreConversations' }));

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

function compactBusy(): boolean {
  return state.compactStatus?.phase === 'pending' || state.compactStatus?.phase === 'running';
}

function renderContextBar(): void {
  const bar = document.getElementById('context-bar')!;
  const { localConversation, contextTokens, compactStatus } = state;
  if (!state.activeConversationId || (localConversation ? !state.messages.length : !contextTokens && !compactStatus)) {
    bar.classList.add('hidden');
    return;
  }

  const pending = compactStatus?.phase === 'pending';
  const running = compactStatus?.phase === 'running';
  let info = 'Локальная история';
  if (!localConversation) {
    info = 'Контекст диалога';
    if (contextTokens) {
      const count = Number(contextTokens.token_count);
      const limit = Number(contextTokens.max_context_length);
      const pct = limit > 0 ? Math.min(100, Math.round(count / limit * 100)) : 0;
      info = `<span>Контекст: ${count.toLocaleString('ru-RU')} / ${limit.toLocaleString('ru-RU')} (${pct}%)</span>
        <progress class="ctx-track" max="100" value="${pct}" aria-label="Заполнение контекста"></progress>`;
    }
  }
  bar.classList.remove('hidden');
  bar.innerHTML = `
    <div class="ctx-info">
      ${info}
      ${compactStatus ? `<div role="status" class="compact-status compact-${compactStatus.phase}">${escapeHtml(compactStatus.message)}</div>` : ''}
    </div>
    <button type="button" id="btn-compact" class="compact-btn" ${state.isStreaming || running ? 'disabled' : ''}>
      ${pending ? 'Отменить' : running ? '<span class="spinner spinner-xs" aria-hidden="true"></span> Сжатие…' : 'Сжать'}
    </button>
  `;
  const button = bar.querySelector('button')!;
  button.onclick = () => {
    button.disabled = true;
    post({ type: pending ? 'cancelCompact' : 'compactConversation' });
  };
}

function renderAttachMenu(): void {
  const popup = document.getElementById('attach-popup');
  const btn = document.getElementById('btn-attach-menu');
  if (!popup || !btn) {
    return;
  }
  document.getElementById('btn-upload-talks')?.classList.toggle('hidden', !state.talks);
  popup.classList.toggle('hidden', !attachMenuOpen);
  btn.classList.toggle('active', attachMenuOpen);
}

function renderAttachments(): void {
  const container = document.getElementById('attachments')!;
  if (attachments.length === 0) {
    container.innerHTML = '';
    container.classList.add('hidden');
    return;
  }
  container.classList.remove('hidden');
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
      if (compactBusy()) return;
      const name = btn.dataset.runSkill!;
      const textarea = document.getElementById('prompt-input') as HTMLTextAreaElement;
      textarea.value = '';
      textarea.style.height = '36px';
      textarea.style.overflowY = 'hidden';
      slashOpen = false;
      renderSlashPopup();
      post({ type: 'runSkillFromChat', name });
    });
  });
}

function toolLabel(name: string): string {
  switch (name) {
    case 'cf_export': return 'Развертка · Выгрузить в новую папку XML';
    case 'cf_import': return 'Развертка · Собрать новый файл из XML';
    case 'cf_new_epf': return 'Развертка · Создать внешнюю обработку';
    case 'cf_read': return 'Развертка · Прочитать контейнер';
    case 'project_info': return 'Проект · Параметры';
    case 'project_status': return 'Проект · Сверить состояние';
    case 'project_refresh': return 'Проект · Обновить снимок';
    case 'project_diff': return 'Проект · Сравнить объект';
    case 'ib_export': return 'База · Выгрузить в проект';
    case 'ib_import': return 'База · Загрузить в основную конфигурацию';
    case 'ib_check': return 'База · Проверить конфигурацию';
    case 'ib_update': return 'База · Применить изменения к БД';
    default: return name;
  }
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
      ${req.isServerTool ? 'Серверный инструмент' : 'Действие'}:
      <code>${escapeHtml(toolLabel(req.name))}</code>
    </div>
    ${req.arguments ? `<pre class="approval-args">${escapeHtml(req.arguments)}</pre>` : ''}
    <input id="approval-comment" type="text" class="approval-input" placeholder="Комментарий при отклонении (необязательно)..." />
    <div class="approval-actions">
      <button type="button" id="btn-approve-tool" class="btn-primary">Разрешить выполнение</button>
      <button type="button" id="btn-approve-chat" class="btn-secondary" title="Автоматически разрешать действия в текущем диалоге">Не спрашивать в этом диалоге</button>
      <button type="button" id="btn-reject-tool" class="btn-secondary">Отклонить</button>
    </div>
  `;

  document.getElementById('btn-approve-tool')!.addEventListener('click', () => {
    post({ type: 'resolveToolApproval', requestId: req.requestId, approved: true });
  });
  document.getElementById('btn-approve-chat')!.addEventListener('click', () => {
    post({
      type: 'resolveToolApproval',
      requestId: req.requestId,
      approved: true,
      dontAskInChat: true,
    });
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
        <span class="tool-name" title="${escapeHtml(t.name)}">${escapeHtml(toolLabel(t.name))}${t.filePath ? ` · <span class="tool-file-label">${escapeHtml(t.filePath)}</span>` : ''}</span>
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
  const messages = messageMarkdown.render(state.messages);
  assistantMessageRegistry.clear();

  if (!state.hasToken && !state.messages.length) {
    container.innerHTML = `
      <div class="empty-state">
        <h3>Кент</h3>
        <p>${state.nativeModel ? 'Для Напарника укажите API-ключ из раздела «Ключи доступа» на <strong>code.1c.ai</strong>.' : 'Нужен ключ для подключения «' + escapeHtml(state.modelLabel) + '».'} Ключ сохранится в защищённом хранилище VS Code.</p>
        <button type="button" id="btn-onboarding-key" class="btn-primary">Задать API-ключ</button>
        <button type="button" id="btn-onboarding-model" class="btn-secondary">Выбрать другую модель…</button>
        <p>Без ключа можно работать с файлами CF, CFE и EPF. В Проводнике нажмите на файл правой кнопкой и выберите «Кент · Развертка».</p>
      </div>
    `;
    document.getElementById('btn-onboarding-model')!.addEventListener('click', () => post({ type: 'selectModel' }));
    document.getElementById('btn-onboarding-key')!.addEventListener('click', () => {
      post({ type: 'setApiKey' });
    });
    return;
  }

  if (state.messages.length === 0) {
    const listBtnHtml =
      state.conversations.length > 0
        ? `<button type="button" class="btn-secondary empty-list-btn" data-open-all-history="1">← К списку диалогов (${state.conversations.length})</button>`
        : '';

    container.innerHTML = `
      <div class="empty-state">
        <h3>Кент</h3>
        <p>Задайте вопрос по коду BSL. Через <code>@</code> можно прикрепить файл или сводку по CF, CFE и EPF. Введите <code>/</code> для выбора навыка или нажмите <code>Shift+Tab</code> для планирования.</p>
        ${listBtnHtml}
      </div>
    `;
    return;
  }

  const parts: string[] = [];

  for (const { msg, body, reasoning, missingCall } of messages) {
    if (msg.role === 'user') {
      parts.push(`
        <div class="msg msg-user">
          <div class="msg-role">Вы</div>
          <div class="msg-body user-text">${body}</div>
        </div>
      `);
      continue;
    }

    assistantMessageRegistry.set(msg.id, msg.content || '');
    const missingCallHtml = missingCall
      ? '<div class="missing-tool-call">В этом ответе модель не вызвала инструмент.</div>'
      : '';

    const isThinkingNow = Boolean(msg.streaming && msg.reasoningContent && !msg.content);
    const reasoningHtml = msg.reasoningContent
      ? `<details class="reasoning-box ${isThinkingNow ? 'reasoning-active' : ''}"${isThinkingNow ? ' open' : ''}>
           <summary>${isThinkingNow ? '<span class="spinner spinner-xs" aria-hidden="true"></span> Размышляет…' : 'Размышления'}</summary>
           <div class="reasoning-body">${reasoning}</div>
         </details>`
      : '';

    const toolsHtml =
      msg.toolExecutions && msg.toolExecutions.length > 0
        ? `<div class="tool-list">${msg.toolExecutions.map(renderToolCard).join('')}</div>`
        : '';

    const footerActions: string[] = [];
    if (!msg.streaming) {
      if (msg.content) {
        footerActions.push(
          `<button type="button" class="msg-action-btn" data-copy-msg="${escapeHtml(msg.id)}" title="Копировать">Копировать</button>`,
        );
      }
      if (!state.isStreaming && !compactBusy() && state.supportsFeedback && msg.parentUuid) {
        footerActions.push(
          `<button type="button" class="msg-action-btn" data-regen-msg="${escapeHtml(msg.id)}" title="Заново">↻ Заново</button>`,
        );
      }
      if (state.supportsFeedback && !msg.id.startsWith('stream-') && !msg.id.startsWith('final-')) {
        const upScore = msg.like === true ? 0 : 1;
        const downScore = msg.like === false ? 0 : -1;
        footerActions.push(
          `<button type="button" class="msg-action-btn msg-feedback-btn ${msg.like === true ? 'active' : ''}" data-like-msg="${escapeHtml(msg.id)}" data-like-score="${upScore}" title="Помогло">👍</button>`,
          `<button type="button" class="msg-action-btn msg-feedback-btn ${msg.like === false ? 'active' : ''}" data-like-msg="${escapeHtml(msg.id)}" data-like-score="${downScore}" title="Не то">👎</button>`,
        );
      }
    }

    const streamingHeaderBadge = msg.streaming
      ? `<span class="streaming-badge"><span class="spinner spinner-xs" aria-hidden="true"></span>${escapeHtml(isThinkingNow ? 'Размышляет…' : msg.content ? 'Готовит ответ…' : 'Думает…')}</span>`
      : '';

    const bodyInner = body
      ? `${body}${msg.streaming ? '<span class="streaming-cursor" aria-hidden="true"></span>' : ''}`
      : msg.streaming
        ? `<div class="thinking-inline"><span class="thinking-dots" aria-hidden="true"><span></span><span></span><span></span></span><span>${escapeHtml(isThinkingNow ? 'Анализирует задачу…' : 'Готовит ответ…')}</span></div>`
        : '';

    parts.push(`
      <div class="msg msg-assistant ${msg.streaming ? 'streaming' : ''}">
        <div class="msg-header">
          <span class="msg-role-wrap">
            <span class="msg-role">${escapeHtml(msg.modelLabel || 'Кент')}</span>
            ${streamingHeaderBadge}
          </span>
        </div>
        ${reasoningHtml}
        <div class="msg-body">${bodyInner}${missingCallHtml}</div>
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
            <span class="msg-role">Кент</span>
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
    : (state.activeTitle || 'Новый диалог') + (state.activeSubagents ? ' · Активных подагентов ' + state.activeSubagents : '');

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
    errorBox.innerHTML = `
      <div class="error-row">
        <span class="error-text">${escapeHtml(state.error)}</span>
        ${state.canRetryError ? `<button type="button" id="btn-error-retry" class="btn-secondary error-retry-btn">Повторить</button>` : ''}
      </div>
    `;
    document.getElementById('btn-error-retry')?.addEventListener('click', () => {
      post({ type: 'retryLastMessage' });
    });
  } else {
    errorBox.classList.add('hidden');
    errorBox.innerHTML = '';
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

  document.getElementById('model-name')!.textContent = state.modelLabel;
  document.getElementById('btn-model')!.title = state.modelLabel + ' · Выбрать модель для чата, команд и фоновых запросов';
  document.getElementById('model-limit')!.classList.toggle('hidden', !state.textOnly);

  const workModeBtn = document.getElementById('btn-work-mode') as HTMLButtonElement;
  workModeBtn.classList.toggle('hidden', state.textOnly);
  document.querySelector('.composer-select-wrap')!.classList.toggle('hidden', state.textOnly);
  document.querySelector('.composer-divider')!.classList.toggle('hidden', state.textOnly);
  const isPlan = state.workMode === 'plan';
  workModeBtn.textContent = isPlan ? 'План' : 'Исполнение';
  workModeBtn.classList.toggle('plan-mode', isPlan);
  workModeBtn.title = isPlan
    ? 'Режим планирования: только чтение и анализ (Shift+Tab — Исполнение)'
    : 'Режим исполнения: чтение и правки (Shift+Tab — План)';

  const toolModeSel = document.getElementById('sel-tool-mode') as HTMLSelectElement;
  if (isPlan) {
    toolModeSel.value = 'readonly';
    toolModeSel.disabled = true;
    toolModeSel.title =
      'В режиме плана разрешено только чтение. Переключите на Исполнение (Shift+Tab), чтобы изменить.';
  } else {
    toolModeSel.value = state.chatAutoApproved ? 'auto' : state.toolApprovalMode;
    toolModeSel.disabled = false;
    toolModeSel.title = state.chatAutoApproved
      ? 'Для этого диалога включено «Авто»'
      : 'Режим подтверждения действий Кента';
  }

  const sendBtn = document.getElementById('btn-send') as HTMLButtonElement;
  sendBtn.disabled = compactBusy();
  sendBtn.innerHTML = state.isStreaming ? STOP_ICON_SVG : SEND_ICON_SVG;
  sendBtn.title = compactBusy() ? 'Дождитесь завершения сжатия' : state.isStreaming ? 'Остановить генерацию' : 'Отправить (Enter)';
  sendBtn.setAttribute('aria-label', state.isStreaming ? 'Стоп' : 'Отправить');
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
    case 'projectChanged':
      attachments = [];
      mentionFiles = [];
      historyFilter = '';
      (document.getElementById('prompt-input') as HTMLTextAreaElement).value = '';
      renderAttachments();
      break;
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

function syncVisibility(): void {
  document.body.classList.toggle('chat-hidden', document.hidden);
}
document.addEventListener('visibilitychange', syncVisibility);
syncVisibility();
buildShell();
post({ type: 'ready' });
