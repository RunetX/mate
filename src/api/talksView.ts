import { setTimeout as sleep } from 'node:timers/promises';
import { TalksSubagents, type SubagentChild } from './talksSubagents';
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
} | undefined;

export interface TalksViewEvents {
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
  }

  checkpoint(): TalksResume | undefined {
    const { token, main, folders, sessionId, lastInfo } = this;
    if (!token) return;
    return key => key === token ? { main, folders, sameSession: id => id === sessionId, lastInfo } : undefined;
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
      ...options, method: 'GET', headers, signal: this.signal, redirect: 'error',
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

  private loadChats(limit: number) {
    const token = this.token;
    if (this.inFlight && this.inFlight.token === token) return this.inFlight.promise;
    const promise = this.retry(() => this.get<ListConversationsResponse>(
      chats + '?limit=' + (limit + 1) + '&offset=0&ui_language=' + this.language, this.headers(token),
    ), [500, 1500], true).then(data => {
      if (this.inFlight?.promise !== promise) return;
      this.inFlight = undefined;
      if (data && token && token === this.token) this.main = data;
    });
    this.inFlight = { token, promise };
    return promise;
  }

  private async loadFolders() {
    if (!this.token || this.signal.aborted) return;
    const version = ++this.folderVersion;
    const data = await this.retry(() => this.get<TalksFolders>(chats + 'folders', this.headers(this.token)), [400, 800]);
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

  private boot(limit: number) {
    this.info();
    // ensureChatsLoaded waits only for this initial list. Its folders request
    // uses the credentials available at completion, even when the list failed.
    void this.loadChats(limit).then(() => this.loadFolders());
    void this.get(chats + 'workspaces?ui_language=' + this.language, this.headers(undefined)).catch(() => {});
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

  private async refresh(limit: number, quiet: boolean) {
    const token = await this.getToken();
    this.signal.throwIfAborted();
    if (!token) throw new NaparnikApiError(401, 'no_token', 'API key is not configured');
    const previous = this.resume?.(token);
    const cold = !this.token && !previous;
    if (!this.started) {
      const status = cold && this.startWorkspace?.(token, this.signal);
      if (status) {
        await status;
        this.signal.throwIfAborted();
      }
      this.started = true;
      this.timers();
      this.agents.boot(!!previous);
      if (cold) this.boot(limit);
    }
    const session = await this.getSession(token, this.signal);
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
      const folders = session ? this.loadFolders() : first;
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
        if (!session || previous.sameSession(session)) return;
      }
      if (quiet) {
        const folders = this.loadFolders();
        const rows = Array.isArray(this.main) ? this.main : this.main.conversations;
        await Promise.all([folders, rows?.length ? this.loadChats(limit) : undefined]);
      } else {
        await Promise.all([this.loadChats(limit), this.loadFolders()]);
      }
    }
  }

  async list(limit: number, quiet = false) {
    this.signal.throwIfAborted();
    this.loading ??= this.refresh(limit, quiet).finally(() => { this.loading = undefined; });
    await this.loading;
    this.signal.throwIfAborted();
    return { main: this.main, folders: this.folders };
  }
}
