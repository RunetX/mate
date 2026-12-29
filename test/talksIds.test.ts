import { expect, it, vi } from 'vitest';
import type { Memento } from 'vscode';
import { TalksIds } from '../src/api/talksIds';
import { TalksSession } from '../src/api/talksSession';

function profile() {
  const data = new Map<string, string>();
  const update = vi.fn(async (key: string, value: string) => { data.set(key, value); });
  const storage = { get: (key: string) => data.get(key), update, keys: () => [...data.keys()] } as Memento;
  return { storage, data, update };
}

it('keeps local client, project and workspace IDs across hosts while obtaining fresh server sessions', async () => {
  const { storage, data } = profile();
  const requests: { client: string; project: string; workspace: string }[] = [];
  const fetchImpl: typeof fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push({
      client: new Headers(init?.headers).get('unique-id')!,
      project: body.project_parameters.uuid, workspace: body.workspace_parameters.uuid,
    });
    return Response.json({ session_id: 'new-session-' + requests.length });
  };
  const start = async (root = '/sample', base = 'https://example.test') => {
    const s = new TalksSession(() => ({ root, name: 'Demo', configuration: { name: 'Demo', type: 'Configuration' } }),
      new TalksIds(storage));
    return s.get(base, 'test-only', 'ru', fetchImpl);
  };
  expect(await start()).toBe('new-session-1');
  expect(await start()).toBe('new-session-2');
  expect(requests[0]).toEqual(requests[1]);
  expect(new Set(Object.values(requests[0])).size).toBe(3);
  await start('/second');
  expect(requests[2].client).toBe(requests[0].client);
  expect(requests[2].workspace).not.toBe(requests[0].workspace);
  expect(requests[2].project).not.toBe(requests[0].project);
  await start('/sample', 'https://other.test');
  expect(Object.values(requests[3]).every(id => !Object.values(requests[0]).includes(id))).toBe(true);
  expect(JSON.stringify([...data])).not.toMatch(/sample|second|example|test-only|new-session/);
});

it('shares a pending save and retries a failed one without sending an unpersisted ID', async () => {
  const { storage, update } = profile();
  update.mockRejectedValueOnce(Error('storage'));
  const ids = new TalksIds(storage);
  const first = ids.get('test', 'client');
  expect(ids.get('test', 'client')).toBe(first);
  await expect(first).rejects.toThrow('storage');
  expect(await ids.get('test', 'client')).toBe(await new TalksIds(storage).get('test', 'client'));
  expect(update).toHaveBeenCalledTimes(2);
});

it('never promotes a workspace status response to chat credentials after a switch or rejection', async () => {
  let path = '/one';
  const session = new TalksSession(() => ({ root: path, name: 'Demo' }), undefined, () => ({ path, name: 'Lab' }));
  const signal = new AbortController().signal;
  const start = (fetchImpl: typeof fetch) => session.startWorkspace('https://example.test', 'TEST', 'ru', fetchImpl, signal);
  await expect(start(async () => {
    path = '/two';
    return Response.json({ session_id: 'old' });
  })).rejects.toThrow('рабочая область');
  await expect(start(async () => new Response(null, { status: 403 }))).rejects.toMatchObject({ statusCode: 403 });
  expect(session.current).toBeUndefined();
  const accepted = vi.fn(async () => Response.json({ session_id: 'status' }));
  await Promise.all([start(accepted), start(accepted)]);
  expect(accepted).toHaveBeenCalledOnce();
  expect(session.current).toBeUndefined();
});
