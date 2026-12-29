export interface SubagentChild {
  uuid: string;
  status: string;
  title?: string;
}

interface Data {
  pending?: unknown[];
  controls?: unknown[];
  children?: SubagentChild[];
}

// Each loop owns either its next tick or its in-flight request and deadline.
interface Loop {
  timer?: ReturnType<typeof setTimeout>;
  request?: AbortController;
}

function schedule(loop: Loop, delay: number, fn: () => void) {
  clearTimeout(loop.timer);
  loop.timer = setTimeout(fn, delay);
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
const active = new Set(['pending', 'claimed', 'running']);
export function isActiveSubagent(child: SubagentChild) {
  return active.has(child?.status);
}

// Read-only part of EDT's global SubagentService and per-page child list.
// Never claim a run, consume a control, or reconcile another client's jobs.
export class TalksSubagents {
  private readonly url: string;
  private readonly pending: Loop = {};
  private readonly section: Loop = {};
  private token = '';
  private sessionId = '';
  private parent?: string;
  private child?: string;
  private authAttempts = 0;
  private lastHadWork = false;
  private activeUntil = 0;
  private sectionActiveUntil = 0;
  private sectionDue = 0;

  constructor(base: string, private readonly fetchImpl: typeof fetch, private readonly signal: AbortSignal,
    private readonly onChildren?: (parent: string, children: SubagentChild[]) => void) {
    this.url = base.replace(/\/+$/, '') + '/chat_api/v1/subagents';
    signal.addEventListener('abort', () => this.reset(), { once: true });
  }

  private reset() {
    this.token = this.sessionId = '';
    this.parent = this.child = undefined;
    this.authAttempts = this.activeUntil = this.sectionActiveUntil = this.sectionDue = 0;
    this.lastHadWork = false;
    cancel(this.pending);
    cancel(this.section);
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
    const resume = this.authAttempts && sessionId === this.sessionId ? this.parent : undefined;
    const child = this.child;
    this.reset();
    this.token = token;
    this.sessionId = sessionId;
    if (token && sessionId) this.poll();
    if (resume) this.open(resume, child);
  }

  open(parent?: string, child?: string) {
    cancel(this.section);
    this.child = child;
    this.sectionActiveUntil = this.sectionDue = 0;
    this.parent = this.signal.aborted ? undefined : parent;
    if (parent && !this.authAttempts) this.refresh();
  }

  created(parent: string) {
    // The first tick of an empty page ran before it had a conversation UUID.
    this.open();
    if (!parent || this.signal.aborted) return;
    this.parent = parent;
    if (!this.authAttempts) this.scheduleSection();
  }

  nudge() {
    if (this.token && this.sessionId && !this.authAttempts && !this.pending.request) {
      schedule(this.pending, 0, () => this.poll());
    }
  }

  private probeLater() {
    cancel(this.pending);
    cancel(this.section);
    const delay = authDelays[Math.min(this.authAttempts++, authDelays.length - 1)];
    if (this.sessionId) schedule(this.pending, delay, () => this.poll());
  }

  private poll() {
    if (!this.token || !this.sessionId) {
      schedule(this.pending, 15_000, () => this.poll());
      return;
    }
    const start = Date.now();
    this.post(this.pending, { action: 'pending', wait_s: 20 }, 30_000, data => {
      const now = Date.now();
      const resumed = this.authAttempts > 0;
      this.authAttempts = 0;
      if (data) {
        this.lastHadWork = !!(data.pending?.length || data.controls?.length);
        if (this.lastHadWork) {
          this.activeUntil = now + 30_000;
          this.sectionActiveUntil = now + 5_000;
        }
      }
      const held = data && now - start >= 3_000;
      const delay = held ? 250 : this.lastHadWork || now < this.activeUntil ? 3_000 : 15_000;
      // An auth probe is outside the ordinary poll loop. On success EDT
      // restarts both loops immediately, even if the probe was held.
      schedule(this.pending, resumed ? 0 : delay, () => this.poll());
      if (resumed || (data && this.lastHadWork && this.sectionDue > now + 5_000)) this.refresh();
    });
  }

  private scheduleSection() {
    const delay = Date.now() < this.sectionActiveUntil ? 5_000 : 30_000;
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
        this.sectionActiveUntil = Date.now() + 5_000;
      }
      this.scheduleSection();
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
      loop.request = undefined;
      if (status === 401 || status === 403 || (!data && this.authAttempts)) this.probeLater();
      else done(data);
    };
    schedule(loop, timeout, () => {
      controller.abort();
      finish(0);
    });
    const send = async () => {
      const response = await this.fetchImpl(this.url, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { Authorization: this.token, 'Session-Id': this.sessionId, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const json = await response.json().catch(() => ({}));
      return { status: response.status, data: response.ok && json?.ok !== false ? json?.data || {} : undefined };
    };
    void send().then(({ status, data }) => finish(status, data), () => finish(0));
  }
}
