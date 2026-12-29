import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ModelRouter } from '../src/api/modelRouter';
import { TalksSubagents } from '../src/api/talksSubagents';
import { serialized } from './support/edtWire';
import { compareRun } from './support/talksSubagents';
import original from './fixtures/edt-chat/reference/subagents.json';

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const pending = { action: 'pending', wait_s: 20 };
const children = { action: 'list_children', parent_uuid: 'chat' };
const child = { uuid: 'child', status: 'running', title: 'Search' };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup() {
  const controller = new AbortController();
  const onChildren = vi.fn();
  const calls: {
    url: string; init: RequestInit; body: unknown; signal: AbortSignal;
    reply: (data?: object) => void; respond: (response: Response) => void; fail: () => void;
  }[] = [];
  // Allow late replies even after abort to verify they cannot restart a loop.
  const fetchImpl: typeof fetch = (url, init) => new Promise((resolve, reject) => {
    calls.push({ url: String(url), init: init!, body: JSON.parse(String(init!.body)), signal: init!.signal!,
      reply: (data = {}) => resolve(Response.json({ ok: true, data })),
      respond: resolve, fail: () => reject(new Error('offline')) });
  });
  const service = new TalksSubagents('https://example.test/', fetchImpl, controller.signal, onChildren);
  return { service, calls, onChildren, bodies: () => calls.map(c => c.body), stop: () => controller.abort() };
}

it('uses separate talks POSTs for session startup and opening a page, with no duplicate pending request', async () => {
  const { service, calls, bodies, stop } = setup();
  service.start('TEST', 'S:demo');
  service.start('TEST', 'S:demo');
  service.nudge();
  service.open('chat');
  expect(bodies()).toEqual([pending, children]);
  for (const { url, init } of calls) {
    expect(url).toBe('https://example.test/chat_api/v1/subagents');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ Authorization: 'TEST', 'Session-Id': 'S:demo', 'Content-Type': 'application/json' });
  }
  await tick();
  expect(calls).toHaveLength(2);
  stop();
  expect(calls.every(c => c.signal.aborted)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  service.start('other', 'S:new');
  service.open('other');
  service.nudge();
  expect(calls).toHaveLength(2);
});

it('permits list_children with an empty session, defers a created page, and stops on close', async () => {
  const { service, calls, bodies, onChildren } = setup();
  service.start('TEST', '');
  service.nudge();
  service.created('chat');
  await tick(29_999);
  expect(calls).toHaveLength(0);
  await tick(1);
  expect(bodies()).toEqual([children]);
  expect(calls[0].init.headers).toMatchObject({ 'Session-Id': '' });
  calls[0].reply({ children: [child] });
  await tick(4_999);
  expect(onChildren).toHaveBeenCalledWith('chat', [child]);
  expect(calls).toHaveLength(1);
  await tick(1);
  calls[1].reply({ children: [{ ...child, status: 'done' }] });
  await tick(29_999);
  expect(calls).toHaveLength(2);
  await tick(1);
  expect(bodies()).toEqual([children, children, children]);
  service.open();
  expect(calls[2].signal.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('counts the first list_children interval from opening the blank page, as in the EDT Demo trace', async () => {
  const { service, calls, bodies, stop } = setup();
  service.boot();
  await tick();
  service.start('TEST', 'S');
  // Milliseconds in the trace. The first pending request followed the 15 s idle tick.
  const boot = 16_395 - 15_000, opened = 9_959, created = 16_768, heldResponse = 36_464;
  await tick(opened - boot);
  service.open();
  await tick(created - opened);
  service.created('chat');
  expect(bodies()).toEqual([pending]);
  await tick(heldResponse - created);
  calls[0].reply();
  await tick(250);
  expect(bodies()).toEqual([pending, pending]);
  await tick(opened + 30_000 - heldResponse - 250 - 1);
  expect(calls).toHaveLength(2);
  await tick(1);
  expect(bodies()).toEqual([pending, pending, children]);
  stop();
});

it('accelerates a blank page on activity without claiming work or fetching children without a parent', async () => {
  const { service, calls, bodies, stop } = setup();
  service.start('TEST', 'S');
  service.open();
  await tick(1_000);
  calls[0].reply({ pending: [{ uuid: 'run' }] });
  await tick(2_000);
  service.created('chat');
  await tick(2_999);
  expect(bodies()).toEqual([pending, pending]);
  await tick(1);
  expect(bodies()).toEqual([pending, pending, children]);
  stop();
});

it.each([false, true])('restarts a blank page at auth restoration before creation, controls=%s', async active => {
  const { service, calls, bodies, stop } = setup();
  service.start('TEST', 'S');
  calls[0].respond(new Response(null, { status: 401 }));
  await tick(1_000);
  service.open();
  await tick(59_000);
  calls[1].reply(active ? { controls: [{ control_requested: 'steer' }] } : {});
  await tick(1_000);
  service.created('chat');
  await tick((active ? 5_000 : 30_000) - 1_001);
  expect(bodies()).toEqual([pending, pending, pending]);
  await tick(1);
  expect(bodies()).toEqual([pending, pending, pending, children]);
  stop();
});

it('keeps the already scheduled section tick when a UUID arrives during auth rejection', async () => {
  const { service, calls, bodies, stop } = setup();
  service.start('TEST', 'S');
  service.open();
  await tick(1_000);
  calls[0].respond(new Response(null, { status: 401 }));
  await tick(4_000);
  service.created('chat');
  await tick(24_999);
  expect(bodies()).toEqual([pending]);
  await tick(1);
  expect(bodies()).toEqual([pending, children]);
  calls[1].reply();
  await tick(30_000);
  expect(bodies()).toEqual([pending, children]);
  stop();
});

it('does not send requests without a UUID and keeps the next tick after multiple blank intervals', async () => {
  const { service, calls, bodies, stop } = setup();
  service.start('TEST', '');
  service.open();
  await tick(76_000);
  service.created('chat');
  await tick(13_999);
  expect(calls).toHaveLength(0);
  await tick(1);
  expect(bodies()).toEqual([children]);
  stop();
});

it('delays idle polls by 15 s, nudges once on finish, and waits 250 ms after a held response', async () => {
  const { service, calls, bodies, stop } = setup();
  service.start('TEST', 'S');
  calls[0].reply();
  await tick(14_999);
  expect(calls).toHaveLength(1);
  await tick(1);
  await tick(3_000);
  calls[1].reply();
  await tick(249);
  expect(calls).toHaveLength(2);
  await tick(1);
  calls[2].reply();
  await tick();
  service.nudge();
  service.nudge();
  await tick();
  expect(bodies()).toEqual([pending, pending, pending, pending]);
  stop();
});

it('matches EDT held polls before and after claim completion and refreshes the section on completion', async () => {
  const { service, calls, stop } = setup();
  const { polling, run } = original;
  const started = Date.now();
  service.start('TEST-ONLY', 'S:test');
  service.open('chat');
  const execute = vi.fn();
  service.allowChild('chat', 'child', {
    current: () => true, busy: () => false, tip: () => null, execute, deliver: vi.fn(),
    get router(): ModelRouter { throw Error('An already claimed run cannot access the router'); },
  });
  calls[1].reply();
  await tick(4000);
  calls[0].reply({ pending: [run] });
  await tick();
  expect(calls[3].body).toEqual(children);
  expect(Date.now() - started).toBe(polling.activity[0]);
  calls[3].reply();
  await tick(polling.delays[0] - 1);
  expect(calls).toHaveLength(4);
  await tick(1);
  await tick(2000);
  expect(calls[5].body).toEqual(children);
  calls[5].reply();
  await tick(2000);
  calls[4].reply();
  await tick();
  calls[2].reply({ run: { ...run, claim_transitioned: false } });
  await tick();
  expect(calls[6].body).toEqual(children);
  expect(Date.now() - started).toBe(polling.activity[1]);
  calls[6].reply();
  await tick(polling.delays[1] - 1);
  expect(calls).toHaveLength(7);
  await tick(1);
  await compareRun('polling', calls.filter(c => (c.body as typeof pending).action !== 'list_children')
    .map(c => serialized(c.url, c.init)));
  await tick(4000);
  calls[7].reply();
  await tick(polling.delays[2] - 1);
  expect(calls).toHaveLength(9);
  await tick(1);
  expect(calls[9].body).toEqual(pending);
  expect(execute).not.toHaveBeenCalled();
  stop();
});

it('refreshes on jobs or controls but never claims, executes or consumes them', async () => {
  const { service, calls, bodies, stop } = setup();
  service.start('TEST', 'S');
  service.open('chat');
  calls[1].reply();
  await tick();
  calls[0].reply({ pending: [{ uuid: 'run' }, { kind: 'wake', uuid: 'wake' }] });
  await tick();
  expect(bodies()).toEqual([pending, children, children]);
  calls[2].reply();
  await tick(3_000);
  calls[3].reply({ controls: [{ control_requested: 'hard_stop' }] });
  await tick(1_999);
  expect(bodies()).toEqual([pending, children, children, pending]);
  await tick(1);
  expect(calls[4].body).toEqual(children);
  calls[4].reply();
  await tick(1_000);
  expect(calls[5].body).toEqual(pending);
  stop();
});

it('keeps polling every three seconds until thirty seconds after the last activity', async () => {
  const { service, calls, stop } = setup();
  service.start('TEST', 'S');
  calls[0].reply({ controls: [{ control_requested: 'steer' }] });
  for (let i = 1; i <= 10; i++) {
    await tick(2_999);
    expect(calls).toHaveLength(i);
    await tick(1);
    calls[i].reply();
  }
  await tick(14_999);
  expect(calls).toHaveLength(11);
  await tick(1);
  expect(calls).toHaveLength(12);
  stop();
});

it('keeps the previous children on network and envelope errors, and accepts an empty successful response', async () => {
  const { service, calls, onChildren, stop } = setup();
  service.start('TEST', '');
  service.open('chat');
  calls[0].reply({ children: [child] });
  await tick(5_000);
  calls[1].respond(Response.json({ ok: false, data: { children: [] } }));
  await tick(30_000);
  calls[2].fail();
  await tick(30_000);
  expect(onChildren).toHaveBeenCalledTimes(1);
  calls[3].respond(new Response('invalid json'));
  await tick();
  expect(onChildren).toHaveBeenLastCalledWith('chat', []);
  stop();
});

it('times out each request independently and ignores stale replies', async () => {
  const { service, calls, bodies, onChildren, stop } = setup();
  service.start('TEST', 'S');
  service.open('chat');
  await tick(15_000);
  expect(calls.map(c => c.signal.aborted)).toEqual([false, true]);
  await tick(15_000);
  expect(calls[0].signal.aborted).toBe(true);
  calls[0].reply({ pending: [{}] });
  calls[1].reply({ children: [child] });
  await tick(14_999);
  expect(bodies()).toEqual([pending, children]);
  expect(onChildren).not.toHaveBeenCalled();
  await tick(1);
  expect(bodies().slice(2)).toEqual([children, pending]);
  stop();
});

it('backs off shared authentication failures, probes only pending and resumes the current page', async () => {
  const { service, calls, bodies, stop } = setup();
  service.start('TEST', 'S');
  service.open('chat');
  calls[1].respond(new Response(null, { status: 403 }));
  await tick();
  expect(calls[0].signal.aborted).toBe(false);
  service.open('another');
  for (const [index, delay] of [60_000, 120_000, 300_000, 300_000].entries()) {
    service.nudge();
    await tick(delay - 1);
    expect(calls).toHaveLength(2 + index);
    expect(calls[0].signal.aborted).toBe(true);
    await tick(1);
    const probe = calls[2 + index];
    expect(probe.body).toEqual(pending);
    if (index === 3) probe.reply();
    else probe.respond(new Response(null, { status: index === 0 ? 401 : 503 }));
  }
  await tick();
  expect(bodies().slice(-2)).toEqual([{ ...children, parent_uuid: 'another' }, pending]);
  stop();
  expect(vi.getTimerCount()).toBe(0);
});

it('finishes the concurrent list after a pending rejection, then pauses until auth is restored', async () => {
  const { service, calls, bodies, onChildren, stop } = setup();
  service.start('TEST', 'S');
  service.open('chat');
  calls[0].respond(new Response(null, { status: 401 }));
  await tick(1_000);
  expect(calls[1].signal.aborted).toBe(false);
  calls[1].reply({ children: [child] });
  await tick(58_999);
  expect(onChildren).toHaveBeenCalledWith('chat', [child]);
  expect(bodies()).toEqual([pending, children]);
  await tick(1);
  expect(bodies()).toEqual([pending, children, pending]);
  stop();
});

it('allows a successful held pending request to clear a concurrent rejection before the first retry', async () => {
  const { service, calls, bodies, stop } = setup();
  service.start('TEST', 'S');
  service.open('chat');
  calls[1].respond(new Response(null, { status: 403 }));
  await tick(20_000);
  calls[0].reply();
  await tick(249);
  expect(bodies()).toEqual([pending, children, children]);
  await tick(1);
  expect(bodies()).toEqual([pending, children, children, pending]);
  expect(vi.getTimerCount()).toBe(2);
  stop();
});

it('shares one rejection backoff across pending and list_children even if they finish at different times', async () => {
  const { service, calls, bodies, stop } = setup();
  service.start('TEST', 'S');
  service.open('chat');
  calls[0].respond(new Response(null, { status: 401 }));
  await tick(2_000);
  calls[1].respond(new Response(null, { status: 403 }));
  await tick(57_999);
  expect(calls).toHaveLength(2);
  await tick(1);
  expect(bodies()).toEqual([pending, children, pending]);
  stop();
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels the previous page and session, and immediately retries changed credentials after rejection', async () => {
  const { service, calls, onChildren, stop } = setup();
  service.start('TEST', 'S:1');
  service.open('first');
  service.open('second');
  expect(calls[1].signal.aborted).toBe(true);
  service.start('TEST', 'S:2');
  expect(calls.slice(0, 3).every(c => c.signal.aborted)).toBe(true);
  calls[1].reply({ children: [child] });
  calls[2].reply({ children: [child] });
  service.open('chat');
  calls[3].respond(new Response(null, { status: 401 }));
  await tick();
  service.start('NEW', 'S:2');
  expect(calls.slice(5).map(c => c.body)).toEqual([pending, children]);
  expect(calls[5].init.headers).toMatchObject({ Authorization: 'NEW', 'Session-Id': 'S:2' });
  stop();
  calls[6].reply({ children: [child] });
  await tick(300_000);
  expect(calls).toHaveLength(7);
  expect(onChildren).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
