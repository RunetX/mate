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
  refresh(): void;
  children(parent: string, children: SubagentChild[]): void;
}

const api = '/chat_api/v1/';
const chats = api + 'conversations/';
const transient = new Set([0, 408, 429, 500, 502, 503, 504]);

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

  private async refresh(limit: number, quiet: boolean, more: boolean) {
    const token = await this.getToken();
    this.signal.throwIfAborted();
    if (!token) throw new NaparnikApiError(401, 'no_token', 'API key is not configured');
    const previous = this.resume?.(token);
    const cold = !this.token && !previous;
    let warmup: Promise<void> | undefined;
    if (!this.started) {
      this.workspaces.restore(this.base, token, previous?.filter);
      const status = cold && this.startWorkspace?.(token, this.signal);
      if (status) {
        await status;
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
