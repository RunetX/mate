import { TalksRuns, type RunOwner } from './talksRuns';

export interface SubagentChild {
  uuid: string;
  status: string;
  title?: string;
}

interface Data {
  pending?: unknown[];
  controls?: unknown[];
  children?: SubagentChild[];
  run?: unknown;
}

// Each loop owns either its next tick or its in-flight request and deadline.
interface Loop {
  timer?: ReturnType<typeof setTimeout>;
  request?: AbortController;
}

function schedule(loop: Loop, delay: number, fn: () => void) {
  clearTimeout(loop.timer);
  loop.timer = setTimeout(() => {
    loop.timer = undefined;
    fn();
  }, delay);
  loop.timer.unref();
}

function cancel(loop: Loop) {
  clearTimeout(loop.timer);
  loop.timer = undefined;
  const request = loop.request;
  loop.request = undefined;
  request?.abort();
}

const authDelays = [60_000, 120_000, 300_000];
const sectionIdle = 30_000;
const sectionActive = 5_000;
const active = new Set(['pending', 'claimed', 'running']);
export function isActiveSubagent(child: SubagentChild) {
  return active.has(child?.status);
}

// The global poll also sees jobs belonging to other conversations. A runner
// only exists after a confirmed child creation in this view and session.
export class TalksSubagents {
  private readonly url: string;
  private readonly pending: Loop = {};
  private readonly section: Loop = {};
  private readonly retry: Loop = {};
  private token = '';
  private sessionId = '';
  private parent?: string;
  private child?: string;
  private authAttempts = 0;
  private lastHadWork = false;
  private activeUntil = 0;
  private sectionActiveUntil = 0;
  private sectionDue = 0;
  private blankPage = false;
  private runs?: TalksRuns;
  private readonly lease = Date.now() + '-' + Math.random().toString(36).slice(2, 10);

  constructor(base: string, private readonly fetchImpl: typeof fetch, private readonly signal: AbortSignal,
    private readonly onChildren?: (parent: string, children: SubagentChild[]) => void) {
    this.url = base.replace(/\/+$/, '') + '/chat_api/v1/subagents';
    signal.addEventListener('abort', () => this.reset(), { once: true });
  }

  private reset() {
    this.stopRuns();
    this.token = this.sessionId = '';
    this.parent = this.child = undefined;
    this.blankPage = false;
    this.authAttempts = this.activeUntil = this.sectionActiveUntil = this.sectionDue = 0;
    this.lastHadWork = false;
    cancel(this.pending);
    cancel(this.section);
    cancel(this.retry);
  }

  // The first timer is armed at page load, before Java calls wink. If
  // credentials arrive late the next poll waits for the idle tick or nudge.
  boot(resuming = false) {
    // setSessionId does not nudge an already running service. Discard
    // the old project's long poll and wait for activity or the idle tick.
    if (!this.signal.aborted) schedule(this.pending, resuming ? 15_000 : 0, () => this.poll());
  }

  start(token: string, sessionId: string) {
    if (this.signal.aborted || (token === this.token && sessionId === this.sessionId)) return;
    if (!this.token && this.pending.timer) {
      this.token = token;
      this.sessionId = sessionId;
      return;
    }
    const resume = this.authAttempts && sessionId === this.sessionId && (this.parent || this.blankPage);
    const parent = this.parent;
    const child = this.child;
    this.reset();
    this.token = token;
    this.sessionId = sessionId;
    if (token && sessionId) this.poll();
    if (resume) this.open(parent, child);
  }

  open(parent?: string, child?: string) {
    this.stopRuns();
    cancel(this.section);
    this.child = child;
    this.sectionActiveUntil = this.sectionDue = 0;
    this.parent = this.signal.aborted ? undefined : parent;
    this.blankPage = !this.signal.aborted && !parent;
    if (this.signal.aborted || this.authAttempts) return;
    if (parent) this.refresh();
    // A blank ChatPage starts its timer before it has a conversation UUID.
    // Remember the cadence without keeping a timer alive on an empty page.
    else this.sectionDue = Date.now() + sectionIdle;
  }

  private advanceBlankPage(now: number) {
    if (!this.blankPage || !this.sectionDue || this.sectionDue > now) return;
    // A previously scheduled tick still runs during auth rejection. On a
    // blank page it makes no request and suspends polling until restoration.
    if (this.authAttempts) {
      this.sectionDue = 0;
      return;
    }
    if (this.sectionDue < this.sectionActiveUntil) this.sectionDue += sectionActive;
    if (this.sectionDue <= now) this.sectionDue = now + sectionIdle - ((now - this.sectionDue) % sectionIdle);
  }

  created(parent: string) {
    if (this.parent || this.child || !parent) this.open();
    if (!parent || this.signal.aborted) return;
    const now = Date.now();
    this.advanceBlankPage(now);
    this.blankPage = false;
    this.parent = parent;
    if (this.sectionDue || !this.authAttempts) this.scheduleSection(this.sectionDue ? this.sectionDue - now : sectionIdle);
  }

  nudge() {
    if (this.token && this.sessionId && !this.authAttempts && !this.pending.request) {
      schedule(this.pending, 0, () => this.poll());
    }
  }

  stopRuns(cancel = false) {
    this.runs?.stop(cancel ? this.signal : undefined);
    this.runs = undefined;
  }

  ownsTarget(raw: string) {
    return this.runs?.ownsTarget(raw) ?? false;
  }

  allowChild(parent: string, child: string, owner: RunOwner) {
    if (!this.sessionId || !this.token || this.parent !== parent || this.child || this.signal.aborted || !owner.current()) return;
    this.runs ??= new TalksRuns(parent, this.sessionId, this.lease, (body, signal) =>
      this.send(body, AbortSignal.any([signal, AbortSignal.timeout(15_000)])), (uuid, signal) => {
      // ChatClient.hydrateMessageAttachments requests attachment metadata only.
      const url = this.url.slice(0, -'subagents'.length) + 'attachments/' + encodeURIComponent(uuid);
      void this.fetchImpl(url, {
        method: 'GET', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        headers: { Authorization: this.token, 'Session-Id': this.sessionId, 'Content-Type': 'application/json' },
      }).then(response => response.body?.cancel()).catch(() => {});
    }, () => this.markActivity());
    this.runs.allow(child, owner);
  }

  private markActivity(now = Date.now()) {
    this.activeUntil = now + 30_000;
    if (!this.parent && !this.sectionDue) return;
    this.sectionActiveUntil = now + sectionActive;
    if (this.sectionDue <= this.sectionActiveUntil || this.authAttempts) return;
    if (this.blankPage) this.sectionDue = this.sectionActiveUntil;
    else this.refresh();
  }

  private probeLater() {
    // EDT suspends the next poll, but an already sent request still has its
    // own deadline. Concurrent 401/403 replies share one retry timer.
    if (!this.pending.request) cancel(this.pending);
    if (this.retry.timer) return;
    this.advanceBlankPage(Date.now());
    const delay = authDelays[Math.min(this.authAttempts++, authDelays.length - 1)];
    if (this.sessionId) schedule(this.retry, delay, () => this.poll(true));
  }

  private poll(probe = false) {
    if (!this.token || !this.sessionId) {
      schedule(this.pending, 15_000, () => this.poll());
      return;
    }
    const start = Date.now();
    this.post(this.pending, { action: 'pending', wait_s: 20 }, 30_000, data => {
      const now = Date.now();
      const resumed = this.authAttempts > 0;
      if (resumed && !data) return this.probeLater();
      if (resumed) cancel(this.retry);
      this.advanceBlankPage(now);
      this.authAttempts = 0;
      if (resumed && this.blankPage && !this.sectionDue) this.sectionDue = now + sectionIdle;
      if (data) {
        this.lastHadWork = !!(data.pending?.length || data.controls?.length);
        if (this.lastHadWork) {
          this.runs?.poll(data.pending, data.controls);
          this.markActivity(now);
        }
      }
      const held = data && now - start >= 3_000;
      const delay = this.runs?.processing ? 3_000 : held ? 250 : this.lastHadWork || now < this.activeUntil ? 3_000 : 15_000;
      // An auth probe is outside the ordinary poll loop. On success EDT
      // restarts both loops immediately, even if the probe was held.
      schedule(this.pending, probe ? 0 : delay, () => this.poll());
      if (resumed && this.parent && !this.section.timer) this.refresh();
    });
  }

  private sectionDelay(now: number) {
    return now < this.sectionActiveUntil ? sectionActive : sectionIdle;
  }

  private scheduleSection(delay = this.sectionDelay(Date.now())) {
    this.sectionDue = Date.now() + delay;
    schedule(this.section, delay, () => this.refresh());
  }

  private refresh() {
    const parent = this.parent;
    if (!this.token || !parent || this.section.request) return;
    this.post(this.section, { action: 'list_children', parent_uuid: parent }, 15_000, data => {
      const children = data?.children ?? [];
      if (Array.isArray(children) && children.some(child =>
        (!this.child || child?.uuid === this.child) && isActiveSubagent(child))) {
        this.sectionActiveUntil = Date.now() + sectionActive;
      }
      if (!this.authAttempts) this.scheduleSection();
      if (data && Array.isArray(children) && children.every(child =>
        typeof child?.uuid === 'string' && typeof child.status === 'string')) {
        this.onChildren?.(parent, children);
      }
    });
  }

  private post(loop: Loop, body: object, timeout: number, done: (data?: Data) => void) {
    const controller = new AbortController();
    loop.request = controller;
    const finish = (status: number, data?: Data) => {
      if (loop.request !== controller) return;
      clearTimeout(loop.timer);
      loop.timer = undefined;
      loop.request = undefined;
      if (status === 401 || status === 403) this.probeLater();
      else done(data);
    };
    schedule(loop, timeout, () => {
      controller.abort();
      finish(0);
    });
    void this.send(body, controller.signal).then(({ status, data }) => finish(status, data));
  }

  private async send(body: object, signal: AbortSignal): Promise<{ status: number; data?: Data }> {
    try {
      signal.throwIfAborted();
      const response = await this.fetchImpl(this.url, {
        method: 'POST', redirect: 'error', signal,
        headers: { Authorization: this.token, 'Session-Id': this.sessionId, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = await response.json().catch(() => ({}));
      return { status: response.status, data: response.ok && json?.ok !== false ? json?.data || {} : undefined };
    } catch { return { status: 0 }; }
  }
}
