import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThreadStore } from '../src/api/history';
import { ModelRouter } from '../src/api/modelRouter';
import { naparnikConnection, NaparnikProvider } from '../src/api/provider';
import { TalksSession } from '../src/api/talksSession';
import { NaparnikApiError } from '../src/api/types';
import { Ids, compareValues, differences, serialized, type Wire } from './support/edtWire';
import recovery from './fixtures/edt-chat/reference/session-recovery.json';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

async function page(reply: () => Response | Promise<Response>) {
  const sent: Wire[] = [];
  const ids = new Ids();
  let session = 'S:test';
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    getProject: () => ({ name: 'Demo', root: '/demo', component: '/demo/' + session,
      configuration: { name: 'Demo', type: 'Configuration' } }),
    fetchImpl: async (input, init) => {
      const row = serialized(input, init);
      if (row.url.endsWith('/create_session')) return Response.json({ session_id: ids.issue(session) });
      if (row.url.includes('/conversations/')) sent.push(row);
      if (row.url.endsWith('/' + ids.issue('chat'))) return reply();
      return Response.json({ conversations: [], folders: [] });
    },
  });
  const router = new ModelRouter(provider, new ThreadStore());
  router.openTalksView({ refresh: vi.fn(), children: vi.fn() });
  const view = router.talksView!;
  // ChatPage load timers only. Subagent polling has its own replay.
  vi.spyOn(view.agents, 'boot').mockImplementation(() => {});
  vi.spyOn(view.agents, 'start').mockImplementation(() => {});
  await view.list(100);
  sent.length = 0;
  return {
    router, view, id: ids.issue('chat'), requests: () => ids.translate(sent, 'toFixture'),
    refresh: async (id: string) => { session = id; await view.list(100); },
  };
}

it('matches ChatPage session waits, foreground and background retries and serialized conversation GETs', async () => {
  const rows = [];
  const timers = vi.spyOn(globalThis, 'setTimeout');
  for (const sample of recovery) {
    let step = 0;
    const p = await page(() => {
      const [status, error_type] = sample.responses[step++];
      return status === 200 ? Response.json({ uuid: p.id, messages: [], title: 'Test', skill_name: 'custom',
        create_time: '2026-01-01T00:00:00Z' }) : Response.json({ error_type, error: 'Test' }, { status: Number(status) });
    });
    try {
      timers.mockClear();
      const errors: number[] = [];
      const failure = (err: unknown) => {
        if (!(err instanceof NaparnikApiError)) throw err;
        errors.push(err.statusCode);
        return err.statusCode;
      };
      const result = p.router.getConversation(p.id, undefined, 'chat_api', failure).then(
        data => { expect(data.uuid).toBe(p.id); return null; }, failure);
      await vi.advanceTimersByTimeAsync(0);
      for (const [, , next] of sample.responses) {
        if (!next) continue;
        await p.refresh(String(next));
        await vi.advanceTimersByTimeAsync(0);
      }
      await vi.advanceTimersByTimeAsync(120_000);
      const actual = p.requests();
      const waits = timers.mock.calls.map(([, ms]) => ms);
      const diff = [
        ...differences(actual, sample.requests),
        ...compareValues(waits, sample.waits, 'delays'),
        ...compareValues(await result, sample.error, 'status'),
      ];
      rows.push({ action: sample.id, requests: { edt: sample.requests.length, kent: actual.length }, diff });
      if (sample.id === 'denied') expect(errors).toEqual([403, 404, 503]);
    } finally { p.router.stop(); }
  }
  if (process.env.KENT_EDT_DIFF === '1') {
    const dir = process.env.KENT_EDT_REPORT_DIR || 'builds/edt111/harness';
    await writeFile(join(dir, 'session-recovery-diff.json'), JSON.stringify(rows, null, 2) + '\n');
  }
  expect(rows.filter(row => row.diff.length)).toEqual([]);
});

it.each([401, 404, 503])('cancels a pending chat load after HTTP %i when navigating away', async status => {
  const p = await page(() => Response.json({ error_type: 'invalid_session' }, { status }));
  const cancel = new AbortController();
  try {
    const load = p.router.getConversation(p.id, cancel.signal, 'chat_api', vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    cancel.abort();
    await expect(load).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(p.requests()).toHaveLength(1);
  } finally { p.router.stop(); }
});

it('immediately retries if the IDE already delivered a different session before the response', async () => {
  let finish!: (response: Response) => void;
  const first = new Promise<Response>(resolve => { finish = resolve; });
  const reply = vi.fn<() => Promise<Response>>().mockReturnValueOnce(first);
  const p = await page(reply);
  try {
    reply.mockResolvedValue(Response.json({ uuid: p.id, messages: [] }));
    const load = p.router.getConversation(p.id, undefined, 'chat_api', vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    await p.refresh('S:next');
    finish(Response.json({ error_type: 'no_session' }, { status: 403 }));
    await expect(load).resolves.toMatchObject({ uuid: p.id });
    const requests = p.requests().filter(r => r.url.endsWith('/chat'));
    expect(requests.map(r => r.headers['session-id'])).toEqual(['S:test', 'S:next']);
  } finally { p.router.stop(); }
});

it.each([401, 404, 503])('never transfers a pending HTTP %i retry to a replacement window or account', async status => {
  const p = await page(() => Response.json({ error_type: 'invalid_session' }, { status }));
  const load = p.router.getConversation(p.id, undefined, 'chat_api', vi.fn());
  await vi.advanceTimersByTimeAsync(0);
  p.router.closeTalksView();
  const replacement = vi.fn<typeof fetch>();
  const switched = new NaparnikProvider(naparnikConnection('https://other.test'), {
    getToken: async () => 'OTHER-TEST', getApiMode: () => 'chat_api', fetchImpl: replacement,
  });
  await p.router.switchTo(switched);
  p.router.openTalksView({ children: vi.fn(), refresh: vi.fn() });
  try {
    await expect(load).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(p.requests()).toHaveLength(1);
    expect(replacement).not.toHaveBeenCalled();
  } finally { p.router.stop(); }
});

function coldStart(statuses: [number, string?][]) {
  const calls: Wire[] = [];
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getToken: async () => 'TEST-ONLY', getApiMode: () => 'chat_api',
    getWorkspace: () => ({ name: 'Lab', path: '/lab' }),
    getProject: () => ({ name: 'Demo', root: '/lab/demo', configuration: { name: 'Demo', type: 'Configuration' } }),
    fetchImpl: async (input, init) => {
      const r = serialized(input, init);
      calls.push(r);
      if (r.url.endsWith('/create_session')) {
        if ((r.body as { project_parameters?: unknown }).project_parameters) return Response.json({ session_id: 'project' });
        const [status, error_type] = statuses.shift() ?? [200];
        return status === 200 ? Response.json({ session_id: 'workspace' }) : Response.json({ error_type }, { status });
      }
      if (r.url.endsWith('/subagents')) return new Promise<Response>(() => {});
      return Response.json({ conversations: [], folders: [] });
    },
  });
  const view = provider.createTalksView({
    children: vi.fn(),
    refresh: revalidate => { if (revalidate) void view.list(100).catch(() => {}); },
  });
  return { view, calls, provider };
}

it('revalidates the cold workspace before loading a project, with PluginStatusService jitter and no stale id', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const { view, calls, provider } = coldStart([[503], [401, 'invalid_session'], [429], [200]]);
  try {
    await expect(view.list(100)).rejects.toMatchObject({ statusCode: 503 });
    for (const [attempt, delay] of [5000, 15000, 60000].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(calls).toHaveLength(attempt + 1);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(calls.slice(0, 4)).toEqual(Array(4).fill(calls[0]));
    expect(calls[4].url).toMatch(/\/api\/v1\/info$/);
    expect(calls.filter(c => c.url.endsWith('/create_session'))).toHaveLength(5);
    expect(provider.talksIdentity?.sessionId).toBe('project');
    expect(calls.some(c => c.headers['session-id'] === 'workspace')).toBe(false);
    await view.list(100);
    expect(calls.filter(c => c.url.endsWith('/create_session'))).toHaveLength(5);
  } finally { view.close(); }
});

it.each([[403, 'duplicate_token_usage'], [401, 'token_not_found']] as const)(
  'does not retry a definitive workspace rejection (%i %s)', async (status, type) => {
    const { view, calls } = coldStart([[status, type]]);
    try {
      await expect(view.list(100)).rejects.toMatchObject({ statusCode: status });
      await vi.advanceTimersByTimeAsync(600_000);
      expect(calls).toHaveLength(1);
    } finally { view.close(); }
  });

it('switches to periodic checks during an outage and disposes validation with the page', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  for (const close of [true, false]) {
    const { view, calls } = coldStart([[503], [503], [503], [503], [503], [403]]);
    try {
      await expect(view.list(100)).rejects.toMatchObject({ statusCode: 503 });
      await vi.advanceTimersByTimeAsync(80_000);
      expect(calls).toHaveLength(4);
      if (close) view.close();
      await vi.advanceTimersByTimeAsync(299_999);
      expect(calls).toHaveLength(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(close ? 4 : 5);
      await vi.advanceTimersByTimeAsync(750_000);
      expect(calls).toHaveLength(close ? 4 : 6);
    } finally { view.close(); }
  }
});

it('serializes concurrent create_session calls and rechecks the selected project before sending a queued POST', async () => {
  const workspace = { name: 'Lab', path: '/lab' };
  for (const switchProject of [false, true]) {
    let root = '/lab/demo';
    const session = new TalksSession(() => ({ name: 'Demo', root, configuration: { name: 'Demo', type: 'Configuration' } }),
      undefined, () => workspace);
    let release!: (response: Response) => void;
    const first = new Promise<Response>(resolve => { release = resolve; });
    const fetchImpl = vi.fn<typeof fetch>().mockReturnValueOnce(first).mockResolvedValue(Response.json({ session_id: 'project' }));
    const base = 'https://example.test';
    const global = session.startWorkspace(base, 'TEST-ONLY', 'ru', fetchImpl, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    const project = session.get(base, 'TEST-ONLY', 'ru', fetchImpl);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl).toHaveBeenCalledOnce();
    if (switchProject) root = '/lab/another';
    release(new Response(null, { status: 503 }));
    await expect(global).rejects.toMatchObject({ statusCode: 503 });
    if (switchProject) await expect(project).rejects.toThrow('Изменился выбранный проект');
    else await expect(project).resolves.toBe('project');
    expect(fetchImpl).toHaveBeenCalledTimes(switchProject ? 1 : 2);
  }
});
