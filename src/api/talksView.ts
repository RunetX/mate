import { setTimeout as sleep } from 'node:timers/promises';
import { TalksSubagents, type SubagentChild } from './talksSubagents';
import { TalksWorkspaces, type WorkspaceFilter, type WorkspaceOptions } from './talksWorkspaces';
import type { Memento } from 'vscode';
import { NaparnikApiError, type ConversationSummary, type ListConversationsResponse } from './types';

export interface TalksFolders {
  folders?: ConversationSummary[];
  chats?: ConversationSummary[];
}

// Only remote rows survive a project switch on the same account. Never
// transfer a workspace transcript, a pending request or a usable session.
export type TalksResume = (token: string) => {
  main: ListConversationsResponse;
  folders?: TalksFolders;
  sameSession: (id: string) => boolean;
  lastInfo: number;
  filter: WorkspaceFilter;
  loaded: number;
  more: boolean;
} | undefined;

export interface TalksViewEvents {
  filters?: Pick<Memento, 'get' | 'update'>;
  refresh(revalidate?: boolean): void;
  children(parent: string, children: SubagentChild[]): void;
}

const api = '/chat_api/v1/';
const chats = api + 'conversations/';
const transient = new Set([0, 408, 429, 500, 502, 503, 504]);
const sessionErrors = new Set(['no_session', 'session_not_found', 'invalid_session', 'user_session_conflict']);

function waitForLoad(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const timer = setTimeout(done, ms);
    timer.unref();
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    if (signal.aborted) done();
    else signal.addEventListener('abort', done, { once: true });
  });
}

// One interactive web client. A headless completion, token check or background
// task must never start the page, its refresh timers or a subagent poll.
export class TalksView {
  private readonly lifetime = new AbortController();
  readonly signal = this.lifetime.signal;
  readonly agents: TalksSubagents;
  readonly workspaces: TalksWorkspaces;
  private filterChanged = false;
  private loaded = 0;
  private more = false;
  get hasMore() { return this.more; }
  private token?: string;
  private sessionId = '';
  private credentialsChanged = new AbortController();
  private snapshots = new WeakMap<object, number>();
  private language = 'russian';
  private started = false;
  private loading?: Promise<void>;
  private inFlight?: { token?: string; promise: Promise<void> };
  private main: ListConversationsResponse = { conversations: [] };
  private folders?: TalksFolders;
  private folderVersion = 0;
  private appliedVersion = 0;
  private lastInfo = -Infinity;
  private listTimer?: ReturnType<typeof setInterval>;
  private workspaceRetry?: ReturnType<typeof setTimeout>;
  private workspaceAttempts = 0;
  visible = true;

  constructor(
    private readonly base: string,
    private readonly fetchImpl: typeof fetch,
    private readonly getToken: () => Promise<string | undefined>,
    private readonly getLanguage: () => string,
    private readonly getSession: (token: string, signal: AbortSignal) => Promise<string>,
    private readonly events: TalksViewEvents,
    private resume?: TalksResume,
    private readonly startWorkspace?: (token: string, signal: AbortSignal) => Promise<void> | undefined,
  ) {
    this.agents = new TalksSubagents(base, fetchImpl, this.signal, events.children);
    this.workspaces = new TalksWorkspaces(events.filters);
  }

  checkpoint(): TalksResume | undefined {
    const { token, main, folders, sessionId, lastInfo, loaded, more } = this;
    const filter = this.workspaces.selection;
    if (!token) return;
    return key => key === token ? { main, folders, sameSession: id => id === sessionId, lastInfo, filter, loaded, more } : undefined;
  }

  close() {
    this.setListAttached(false);
    clearTimeout(this.workspaceRetry);
    this.lifetime.abort();
    this.token = undefined;
    this.resume = undefined;
  }

  private async get<T>(path: string, headers: Record<string, string>, options?: RequestInit): Promise<T> {
    this.signal.throwIfAborted();
    const response = await this.fetchImpl(this.base + path, {
      method: 'GET', headers, signal: this.signal, redirect: 'error', ...options,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new NaparnikApiError(response.status, 'http_error', response.statusText);
    }
    return response.json() as Promise<T>;
  }

  private headers(token: string | undefined) {
    // Before wink the Chromium Headers constructor stringifies undefined.
    return { Authorization: String(token), 'Content-Type': 'application/json', 'Session-Id': this.sessionId };
  }

  // ChatClient reuses the loaded branch for five minutes. Key the timestamp
  // by the in-memory thread, so a replacement cannot inherit its freshness.
  async freshSnapshot(thread: object) {
    const loaded = this.snapshots.get(thread);
    if (loaded === undefined || !this.token || this.signal.aborted) return false;
    const token = await this.getToken();
    return !this.signal.aborted && token === this.token && this.snapshots.get(thread) === loaded &&
      Date.now() - loaded < 300_000;
  }

  rememberSnapshot(thread: object) {
    if (!this.signal.aborted && this.token) this.snapshots.set(thread, Date.now());
  }

  forgetSnapshot(thread: object) {
    this.snapshots.delete(thread);
  }

  // ChatPage._loadChatWithRetry applies to opening a conversation only.
  // A failed load waits for the IDE to supply credentials, without replaying
  // a message or asking for a new session on every 401.
  async loadConversation<T>(request: () => Promise<T>, cancel: AbortSignal, onFailure: (error: unknown) => void) {
    const signal = AbortSignal.any([cancel, this.signal]);
    const background = [5000, 10000, 20000];
    for (let round = 0; ; round++) {
      let waits = 0;
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        const changed = this.credentialsChanged.signal;
        const session = this.sessionId;
        try {
          const data = await request();
          signal.throwIfAborted();
          return data;
        } catch (error) {
          signal.throwIfAborted();
          const status = error instanceof NaparnikApiError ? error.statusCode : 0;
          const type = error instanceof NaparnikApiError ? error.errorType : '';
          if (status === 401 || (status === 403 && sessionErrors.has(type))) {
            const alreadyChanged = changed.aborted || session !== this.sessionId;
            if (++waits <= 2 && !alreadyChanged) await waitForLoad(10000, AbortSignal.any([signal, changed]));
            signal.throwIfAborted();
            if (alreadyChanged || changed.aborted) {
              attempt = -1;
              continue;
            }
          } else if (attempt < 2 && (status === 0 || status === 408 || status === 429 || status >= 500)) {
            await waitForLoad(attempt ? 1500 : 500, signal);
            continue;
          }
          if (round >= background.length) throw error;
          onFailure(error);
          await waitForLoad(background[round], signal);
          break;
        }
      }
    }
  }

  private async retry<T>(request: () => Promise<T>, delays: number[], onlyTransient = false) {
    for (let attempt = 0; !this.signal.aborted; attempt++) {
      try {
        return await request();
      } catch (err) {
        const status = err instanceof NaparnikApiError ? err.statusCode : err instanceof SyntaxError ? -1 : 0;
        if (attempt >= delays.length || (onlyTransient && !transient.has(status))) return;
        await sleep(delays[attempt], undefined, { signal: this.signal, ref: false }).catch(() => {});
      }
    }
  }

  async workspaceOptions() {
    if (!this.token) throw new Error('Нет открытой сессии чата.');
    const options = await this.get<WorkspaceOptions>(chats + this.workspaces.options(this.language), this.headers(this.token));
    this.signal.throwIfAborted();
    if (!Array.isArray(options.workspaces)) throw new Error('Некорректный список рабочих областей.');
    return options;
  }

  selectWorkspaces(selection: WorkspaceFilter) {
    if (this.signal.aborted || !this.token || !this.workspaces.select(selection)) return false;
    this.filterChanged = true;
    this.inFlight = undefined;
    this.appliedVersion = ++this.folderVersion;
    this.main = { conversations: [] };
    this.folders = undefined;
    this.loaded = 0;
    this.more = false;
    return true;
  }

  private loadChats(limit: number, mode: 'initial' | 'more' | 'quiet' = 'initial', signal = this.signal) {
    const token = this.token;
    if (this.inFlight && this.inFlight.token === token) return this.inFlight.promise;
    const batch = mode === 'more' ? 400 : mode === 'quiet' ? Math.min(499, Math.max(limit, this.loaded)) : limit;
    const offset = mode === 'more' ? this.loaded : 0;
    const page = chats + '?limit=' + (batch + 1) + '&offset=' + offset + '&ui_language=' + this.language + this.workspaces.suffix('&');
    const promise = this.retry(() => this.get<ListConversationsResponse>(
      page, this.headers(token), { signal },
    ), mode === 'initial' ? [500, 1500] : [], true).then(data => {
      if (this.inFlight?.promise !== promise) return;
      this.inFlight = undefined;
      if (!data || !token || token !== this.token) return;
      const rows: ConversationSummary[] = Array.isArray(data) ? data : data.conversations ?? [];
      if (mode !== 'quiet') {
        const count = rows.filter(row => row.ui_group !== 'pinned' && row.skill_name !== 'system').length;
        this.loaded = offset + count;
        this.more = count > batch;
      }
      if (mode === 'initial') this.main = { conversations: rows };
      else {
        const merged = new Map(this.main.conversations.map(row => [row.uuid, row]));
        for (const row of rows) merged.set(row.uuid, row);
        this.main = { conversations: [...merged.values()] };
      }
    });
    this.inFlight = { token, promise };
    return promise;
  }

  private async loadFolders(retry = true) {
    if (!this.token || this.signal.aborted) return;
    const version = ++this.folderVersion;
    const url = chats + 'folders' + this.workspaces.suffix('?');
    const data = await this.retry(() => this.get<TalksFolders>(url, this.headers(this.token)), retry ? [400, 800] : []);
    if (data && version > this.appliedVersion && !this.signal.aborted) {
      this.appliedVersion = version;
      this.folders = data;
    }
  }

  info() {
    if (this.signal.aborted || Date.now() - this.lastInfo < 2000) return;
    const started = this.lastInfo = Date.now();
    void this.get('/api/v1/info', {}, { cache: 'no-store', credentials: 'include' }).catch(err => {
      if (this.lastInfo === started && err instanceof TypeError) this.lastInfo = -Infinity;
    });
  }

  private boot(limit: number, warmup: boolean) {
    this.info();
    // Bound the initial page load independently of authenticated requests.
    const signal = warmup ? AbortSignal.any([this.signal, AbortSignal.timeout(15000)]) : this.signal;
    const initial = this.loadChats(limit, 'initial', signal).then(() => this.loadFolders());
    void this.get(chats + this.workspaces.options(this.language), this.headers(undefined)).catch(() => {});
    return initial;
  }

  // In the compact layout ChatList is detached while ChatPage is open.
  // Its 25 s interval starts anew when the list is attached again.
  setListAttached(attached: boolean) {
    if (!attached) {
      clearInterval(this.listTimer);
      this.listTimer = undefined;
      return;
    }
    if (this.listTimer || this.signal.aborted) return;
    this.listTimer = setInterval(() => {
      if (this.visible && this.token && !this.loading) this.events.refresh();
    }, 25_000);
    this.listTimer.unref();
  }

  private timers() {
    const info = setInterval(() => this.info(), 40_000);
    info.unref();
    this.signal.addEventListener('abort', () => clearInterval(info), { once: true });
  }

  // PluginStatusService gates warmUp on workspace validation. After the
  // initial attempts it switches to PeriodicRetryMs while the view is open.
  private retryWorkspace(error: unknown) {
    if (this.signal.aborted || !(error instanceof NaparnikApiError || error instanceof TypeError ||
      error instanceof SyntaxError || (error instanceof Error && error.name === 'TimeoutError'))) return;
    if (error instanceof NaparnikApiError && (error.statusCode === 403 ||
      (error.statusCode === 401 && error.errorType === 'token_not_found'))) return;
    const base = [5000, 15000, 60000][this.workspaceAttempts++] ?? 300_000;
    this.workspaceRetry = setTimeout(() => {
      if (!this.signal.aborted && !this.started) this.events.refresh(true);
    }, base / 2 + Math.floor(Math.random() * base));
    this.workspaceRetry.unref();
  }

  private async refresh(limit: number, quiet: boolean, more: boolean) {
    const token = await this.getToken();
    this.signal.throwIfAborted();
    if (!token) throw new NaparnikApiError(401, 'no_token', 'API key is not configured');
    const previous = this.resume?.(token);
    const cold = !this.token && !previous;
    let warmup: Promise<void> | undefined;
    if (!this.started) {
      clearTimeout(this.workspaceRetry);
      this.workspaces.restore(this.base, token, previous?.filter);
      const status = cold && this.startWorkspace?.(token, this.signal);
      if (status) {
        try { await status; } catch (error) {
          this.retryWorkspace(error);
          throw error;
        }
        this.signal.throwIfAborted();
      }
      this.started = true;
      this.timers();
      this.agents.boot(!!previous);
      if (cold) {
        const initial = this.boot(limit, !!status);
        if (status) warmup = initial;
      }
    }
    const session = await this.getSession(token, this.signal);
    if (warmup) await warmup;
    this.signal.throwIfAborted();
    this.resume = undefined;
    this.language = this.getLanguage();
    if (token !== this.token || session !== this.sessionId) this.snapshots = new WeakMap();
    if (token !== this.token || (session && session !== this.sessionId)) {
      const previousCredentials = this.credentialsChanged;
      this.credentialsChanged = new AbortController();
      previousCredentials.abort();
    }
    if (cold) {
      // wink: language, then token, then session. Requests for the same token
      // share an in-flight list, but folders have independent listeners.
      void this.loadChats(limit);
      this.token = token;
      void this.get(api + 'year-review/status?year=2026', { Authorization: token }, { cache: 'no-store' }).catch(() => {});
      const main = this.loadChats(limit);
      const first = this.loadFolders();
      this.sessionId = session;
      const changed = session ? this.loadFolders() : first;
      // On cold workspace startup Chromium receives a second wink while
      // the list is in flight. setToken notifies even for the same value,
      // setSessionId does not. Only the folders request is independent.
      const folders = warmup ? this.loadFolders() : changed;
      this.agents.start(token, session);
      await Promise.all([main, folders]);
    } else {
      this.token = token;
      this.sessionId = session;
      this.agents.start(token, session);
      if (previous) {
        // On an already initialized page Java does not wink again.
        // setSessionId notifies listeners only for a changed non-empty id.
        this.lastInfo = previous.lastInfo;
        this.main = previous.main;
        this.folders = previous.folders;
        this.loaded = previous.loaded;
        this.more = previous.more;
        if (!session || previous.sameSession(session)) return;
      }
      if (this.filterChanged) {
        this.filterChanged = false;
        await this.loadChats(limit);
        if (!this.filterChanged) await this.loadFolders(false);
      } else if (more) {
        if (this.more) await this.loadChats(limit, 'more');
      } else if (quiet) {
        const folders = this.loadFolders();
        const any = this.main.conversations.length || this.folders?.chats?.length || this.folders?.folders?.length;
        await Promise.all([folders, any ? this.loadChats(limit, 'quiet') : undefined]);
      } else {
        await Promise.all([this.loadChats(limit), this.loadFolders()]);
      }
    }
  }

  async list(limit: number, quiet = false, more = false) {
    this.signal.throwIfAborted();
    do {
      this.loading ??= this.refresh(limit, quiet, more).finally(() => { this.loading = undefined; });
      await this.loading;
      this.signal.throwIfAborted();
    } while (this.filterChanged);
    return { main: this.main, folders: this.folders };
  }
}
