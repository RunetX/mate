import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TalksView, type TalksResume } from '../src/api/talksView';
import { serialized, type Wire } from './support/edtWire';

const sleep = vi.hoisted(() => vi.fn(async (_ms: number) => {}));
vi.mock('node:timers/promises', () => ({ setTimeout: sleep }));
beforeEach(() => { vi.useFakeTimers(); sleep.mockClear(); });
afterEach(() => { vi.useRealTimers(); });

function page(
  respond: (r: Wire) => Response | Promise<Response> | undefined,
  session = async () => '',
  resume?: TalksResume,
) {
  const calls: (Wire & { init: RequestInit })[] = [];
  const refresh = vi.fn();
  const view = new TalksView('https://example.test', async (input, init) => {
    const r = serialized(input, init);
    calls.push({ ...r, init: init! });
    return respond(r) ?? Response.json({ conversations: [], folders: [] });
  }, async () => 'TEST-ONLY', () => 'english', session, { refresh, children: vi.fn() }, resume);
  return { view, calls, refresh };
}

const list = (r: Wire) => r.url.includes('/conversations/?');
const folders = (r: Wire) => r.url.endsWith('/folders');
const poll = (r: Wire) => r.url.endsWith('/subagents');

it('does not wait for anonymous requests and never applies stale rows, even after a page is open', async () => {
  let release!: (r: Response) => void;
  const slow = new Promise<Response>(resolve => { release = resolve; });
  const { view, calls } = page(r => {
    if (r.headers.authorization === 'undefined') return slow;
    if (list(r)) return Response.json({ conversations: [{ uuid: 'remote' }] });
  }, async () => 'session');
  const [a, b] = await Promise.all([view.list(100), view.list(100)]);
  expect(a).toEqual(b);
  expect(a.main.conversations[0].uuid).toBe('remote');
  expect(calls.filter(list).map(r => r.url.split('ui_language=')[1])).toEqual(['russian', 'english']);
  expect(calls.filter(folders).map(r => r.headers['session-id'])).toEqual(['', 'session']);
  expect(calls[0].init).toMatchObject({ credentials: 'include', cache: 'no-store', headers: {} });
  expect(calls.find(r => r.url.includes('year-review'))?.init.cache).toBe('no-store');
  view.agents.open('remote');
  await vi.advanceTimersByTimeAsync(0);
  expect(calls.filter(poll).map(r => r.body)).toEqual([
    { action: 'list_children', parent_uuid: 'remote' }, { action: 'pending', wait_s: 20 },
  ]);
  release(Response.json({ conversations: [{ uuid: 'stale' }] }));
  await vi.advanceTimersByTimeAsync(0);
  expect(calls.at(-1)?.url).toMatch(/conversations\/folders$/);
  expect(calls.at(-1)?.headers['session-id']).toBe('session');
  expect((await view.list(100, true)).main.conversations[0].uuid).toBe('remote');
  expect(calls.filter(r => r.url.includes('year-review'))).toHaveLength(1);
  view.close();
  expect(vi.getTimerCount()).toBe(0);
});

it('uses the original retry delays for lists and folders and stops on non-transient list errors', async () => {
  let attempts = 0, paths = 0;
  const { view, calls } = page(r => {
    if (list(r)) return new Response(null, { status: [429, 503, 401, 401][attempts++] });
    if (folders(r) && ++paths < 3) return new Response(null, { status: 403 });
  }, async () => 'S:second', () => ({ main: { conversations: [] }, lastInfo: 0, sameSession: () => false,
    loaded: 0, more: false, filter: { uuids: [], noWorkspace: false } }));
  await view.list(100);
  expect(sleep.mock.calls.map(([ms]) => ms).sort((a, b) => a - b)).toEqual([400, 500, 800, 1500]);
  expect(attempts).toBe(3);
  expect(paths).toBe(3);
  await view.list(100);
  expect(attempts).toBe(4);
  expect(calls.every(r => r.headers['session-id'] === 'S:second')).toBe(true);
  view.close();
});

it('keeps refresh separate from the service cache, skips the empty list and pauses hidden list updates', async () => {
  const { view, calls, refresh } = page(() => undefined);
  await view.list(100);
  view.setListAttached(true);
  await vi.advanceTimersByTimeAsync(1999);
  view.info();
  expect(calls.filter(r => r.url.endsWith('/info'))).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  view.info();
  expect(calls.filter(r => r.url.endsWith('/info'))).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(23000);
  expect(refresh).toHaveBeenCalledTimes(1);
  const before = calls.length;
  await view.list(100, true);
  expect(calls.slice(before).map(r => r.url)).toEqual(['https://example.test/chat_api/v1/conversations/folders']);
  view.visible = false;
  await vi.advanceTimersByTimeAsync(25000);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(calls.filter(r => r.url.endsWith('/info'))).toHaveLength(3);
  view.close();
  expect(vi.getTimerCount()).toBe(0);
});

it('does not poll history during a conversation and restarts the interval on list attachment', async () => {
  const { view, calls, refresh } = page(() => undefined);
  await view.list(100);
  const before = calls.length;
  await vi.advanceTimersByTimeAsync(81_000);
  expect(calls.slice(before).map(c => c.url)).toEqual(Array(2).fill('https://example.test/api/v1/info'));
  expect(refresh).not.toHaveBeenCalled();
  view.setListAttached(true);
  await vi.advanceTimersByTimeAsync(24_000);
  view.setListAttached(false);
  await vi.advanceTimersByTimeAsync(25_000);
  expect(refresh).not.toHaveBeenCalled();
  view.setListAttached(true);
  await vi.advanceTimersByTimeAsync(24_999);
  view.setListAttached(true);
  expect(refresh).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(1);
  view.close();
  view.setListAttached(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('waits for the 15 s idle tick when Java supplied the session after the initial timer', async () => {
  const { view, calls } = page(() => undefined, async () => {
    await vi.advanceTimersByTimeAsync(0);
    return 'session';
  });
  await view.list(100);
  await vi.advanceTimersByTimeAsync(14999);
  expect(calls.some(poll)).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(calls.filter(poll).map(r => r.body)).toEqual([{ action: 'pending', wait_s: 20 }]);
  view.close();
});

it('stops pre-wink work on close and does not authorize a late session or fall back to sessionless talks', async () => {
  let finish!: (v: string) => void;
  const late = new Promise<string>(resolve => { finish = resolve; });
  const { view, calls } = page(() => undefined, () => late);
  const opening = view.list(100);
  await vi.advanceTimersByTimeAsync(0);
  view.close();
  finish('stale');
  await expect(opening).rejects.toMatchObject({ name: 'AbortError' });
  expect(calls).toHaveLength(3);
  expect(calls.every(r => r.init.signal?.aborted && r.headers.authorization !== 'TEST-ONLY')).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('discards a late list and its folders if the workspace selection changed during refresh', async () => {
  let hold = false;
  let resolve!: (response: Response) => void;
  const late = new Promise<Response>(done => { resolve = done; });
  const { view } = page(r => {
    if (hold && !r.url.includes('workspace_uuids=')) return late;
    if (list(r)) return Response.json({ conversations: [{ uuid: hold ? 'new' : 'old' }] });
    if (r.url.includes('/folders')) return Response.json({ folders: [{ uuid: hold ? 'new-folder' : 'old-folder' }] });
  });
  await view.list(100);
  hold = true;
  const refreshing = view.list(100, true);
  await vi.advanceTimersByTimeAsync(0);
  view.selectWorkspaces({ uuids: ['next'], noWorkspace: false });
  const changed = view.list(100);
  resolve(Response.json({ conversations: [{ uuid: 'late' }], folders: [{ uuid: 'late-folder' }] }));
  for (const result of await Promise.all([refreshing, changed])) {
    expect(result.main.conversations).toEqual([{ uuid: 'new' }]);
    expect(result.folders?.folders).toEqual([{ uuid: 'new-folder' }]);
  }
  view.close();
});

it('retains only remote rows on the same account and does not reload a cleared or unchanged session', async () => {
  const previous = page(r => list(r) ? Response.json({ conversations: [{ uuid: 'previous' }] }) : undefined,
    async () => 'S:first');
  await previous.view.list(100);
  const snapshot = previous.view.checkpoint()!;
  expect(snapshot('other-account')).toBeUndefined();
  previous.view.close();
  for (const id of ['', 'S:first', 'S:new']) {
    const { view, calls } = page(() => undefined, async () => id, snapshot);
    const data = await view.list(100);
    await vi.advanceTimersByTimeAsync(0);
    if (id === 'S:new') {
      expect(calls.map(r => [list(r), folders(r), r.headers['session-id']])).toEqual([
        [true, false, id], [false, true, id],
      ]);
    } else {
      expect(data.main.conversations[0].uuid).toBe('previous');
      expect(calls).toEqual([]);
    }
    view.close();
  }
});
