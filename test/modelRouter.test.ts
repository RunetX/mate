import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { historyPath, ThreadStore } from '../src/api/history';
import { ModelRouter } from '../src/api/modelRouter';
import { OpenAICompatibleProvider } from '../src/api/openai';
import { naparnikConnection, NaparnikProvider } from '../src/api/provider';
import type { ConversationDetails, SendMessageRequest } from '../src/api/types';

let root: string;
let directory: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'kent-router-'));
  directory = historyPath(root, 'project-A')!;
});
afterEach(async () => { await rm(root, { force: true, recursive: true }); });

function external(id: string, request: typeof fetch) {
  return new OpenAICompatibleProvider({
    id, name: id.toUpperCase(), model: 'demo', baseUrl: 'https://' + id + '.test/v1',
    kind: 'openai', tools: true, streaming: false,
  }, async () => 'external-secret', request);
}
function native(request = vi.fn<typeof fetch>()) {
  return new NaparnikProvider(naparnikConnection(), {
    getApiMode: () => 'chat_api', getToken: async () => 'native-secret', fetchImpl: request,
  });
}
const answer = (content: string) => Response.json({ choices: [{ message: { content } }] });
const send = async (client: ModelRouter, uuid: string, text: string | SendMessageRequest) => {
  const req: SendMessageRequest = typeof text === 'string'
    ? { role: 'user', content: text, parent_uuid: null } : text;
  for await (const _event of client.streamMessage(uuid, req)) { /* consume through final packet */ }
};
const branch = (uuid: string): ConversationDetails => ({
  uuid: 'edt', source: 'chat_api', create_time: '2026-10-01', current_branch_uuid: uuid,
  messages: [
    { role: 'user', uuid: 'q', parent_uuid: null, content: {
      content: { instruction: 'Разбор', code: [{ path: 'unit.bsl', content: 'Процедура Пример()' }] },
    } },
    { role: 'assistant', uuid: 'ignored', parent_uuid: 'q', content: { content: 'Другая ветка' } },
    { role: 'assistant', uuid, parent_uuid: 'q', content: { content: 'Старый ответ', reasoning_content: 'private' } },
  ],
});
function ack(id: string) {
  return new Response([
    { role: 'user', uuid: 'q' + id, finished: true, content: null },
    { role: 'assistant', uuid: id, parent_uuid: 'q' + id, finished: true, content: { content: 'Ответ ' + id } },
  ].map(m => 'data: ' + JSON.stringify(m) + '\n\n').join(''), { headers: { 'Content-Type': 'text/event-stream' } });
}

it('replaces pending talks results with the individual server messages in branch order', async () => {
  const results = ['first', 'second'].map(id => ({ tool_call_id: id, content: id, status: 'ok' as const }));
  results[0].content = JSON.stringify([{ path: 'Demo', is_current: true, session_id: 'TEST-SESSION' }]);
  const calls = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(branch('a')))
    .mockResolvedValueOnce(new Response([
      { uuid: 't1', parent_uuid: 'a', role: 'tool', finished: true, content: results[0] },
      { uuid: 't2', parent_uuid: 't1', role: 'tool', finished: true, content: results[1] },
      { uuid: 'b', parent_uuid: 't2', role: 'assistant', finished: true, content: { content: 'Ответ' } },
    ].map(item => 'data: ' + JSON.stringify(item) + '\n\n').join('')));
  const store = new ThreadStore(directory);
  const client = new ModelRouter(native(calls), store);
  await client.getConversation('edt');
  await send(client, 'edt', { role: 'tool', parent_uuid: 'a', content: results });
  const saved = await store.get('edt');
  expect(saved!.messages.map(m => m.uuid)).toEqual(['q', 'a', 't1', 't2', 'b']);
  expect(saved!.remote).toMatchObject({ tip: 'b', synced: 5 });
  expect(results).toHaveLength(2);
  expect(String(calls.mock.calls[1][1]?.body)).toContain('TEST-SESSION');
  expect(JSON.stringify(saved)).not.toContain('TEST-SESSION');
});

describe('mixed conversations', () => {
  it('resumes the original branch exactly once, including attachments and results, even across restart', async () => {
    const calls = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(branch('original')));
    const server = native(calls);
    const client = new ModelRouter(server, new ThreadStore(directory));
    await client.getConversation('edt');
    expect(await new ThreadStore(directory).list()).toHaveLength(0);
    const foreignCalls = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ choices: [{ message: {
      content: '', tool_calls: [{ id: 't', type: 'function', function: { name: 'read', arguments: '{}' } }],
    } }] })).mockResolvedValueOnce(answer('Внешний ответ'));
    await client.switchTo(external('one', foreignCalls), 'edt');
    expect((await client.listConversations()).conversations).toMatchObject([{ uuid: 'edt', local: true, linked: true }]);
    expect(await client.listArchivedConversations()).toEqual([]);
    await send(client, 'edt', { role: 'user', parent_uuid: null, content: 'attachment.bsl\nНовая задача',
      displayText: 'Новая задача', tools: [{ name: 'read', description: 'Чтение', parameters: { type: 'object' } }] });
    await send(client, 'edt', { role: 'tool', parent_uuid: null,
      content: [{ tool_call_id: 't', status: 'ok', content: 'Результат поиска' }] });
    const first = String(foreignCalls.mock.calls[0][1]!.body);
    expect(first).toContain('Процедура Пример()');
    expect(first).toContain('Старый ответ');
    expect(first).not.toMatch(/private|Другая ветка|native-secret/);
    const two = vi.fn<typeof fetch>().mockResolvedValueOnce(answer('Третий ответ'));
    await client.switchTo(external('two', two), 'edt');
    await send(client, 'edt', 'Продолжи');
    const second = String(two.mock.calls[0][1]!.body);
    expect(second).toContain('Результат поиска');
    expect(second).not.toContain('tool_calls');
    expect(calls).toHaveBeenCalledTimes(1);
    const [name] = await readdir(directory);
    const data = await readFile(join(directory, name), 'utf8');
    expect(data).not.toMatch(/private|external-secret|native-secret/);
    expect(await new ThreadStore(historyPath(root, 'project-B')).list()).toHaveLength(0);

    const restored = new ModelRouter(server, new ThreadStore(directory));
    const history = await restored.getConversation('edt');
    expect(history.messages.map(m => m.modelLabel).filter(Boolean)).toEqual(['Напарник', 'ONE · demo', 'ONE · demo', 'TWO · demo']);
    expect(calls).toHaveBeenCalledTimes(1);
    calls.mockResolvedValueOnce(Response.json(branch('original'))).mockResolvedValueOnce(ack('tip'));
    await send(restored, 'edt', 'Сделай вывод');
    const [url, post] = calls.mock.calls[2];
    expect(url).toBe('https://code.1c.ai/chat_api/v1/conversations/edt/messages');
    const request = JSON.parse(String(post!.body));
    expect(request.parent_uuid).toBe('original');
    const text = request.content.content.instruction;
    for (const part of ['attachment.bsl', 'Новая задача', 'Результат поиска', 'Внешний ответ', 'Третий ответ', 'Сделай вывод']) {
      expect(text).toContain(part);
    }
    expect(text).not.toMatch(/Старый ответ|unit.bsl|private/);
    calls.mockResolvedValueOnce(Response.json(branch('tip'))).mockResolvedValueOnce(ack('end'));
    const reopened = new ModelRouter(server, new ThreadStore(directory));
    await send(reopened, 'edt', 'Ещё вопрос');
    expect(JSON.parse(String(calls.mock.calls[4][1]?.body))).toMatchObject({
      parent_uuid: 'tip', content: { content: { instruction: 'Ещё вопрос' } },
    });
    await reopened.deleteConversation('edt');
    expect(calls).toHaveBeenCalledTimes(5);
    expect(await readdir(directory)).toEqual([]);
  });

  it('keeps the replay pending after a failed POST and declines to overwrite a moved branch', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(branch('parent')));
    const server = native(request);
    const choice = vi.fn(async () => 'cancel' as const);
    const client = new ModelRouter(server, new ThreadStore(directory), choice);
    await client.getConversation('edt');
    await client.switchTo(external('one', async () => answer('Заметка')), 'edt');
    await send(client, 'edt', 'Первый вопрос');
    await client.switchTo(server, 'edt');
    request.mockResolvedValueOnce(Response.json(branch('parent'))).mockResolvedValueOnce(new Response('', { status: 500 }));
    await expect(send(client, 'edt', 'Проверить')).rejects.toThrow();
    const changed = branch('other');
    changed.messages.push({ role: 'assistant', uuid: 'parent', parent_uuid: 'q', content: 'Прежний ответ' });
    request.mockResolvedValueOnce(Response.json(changed));
    await expect(send(client, 'edt', 'Проверить')).rejects.toThrow('отменена');
    expect(choice).toHaveBeenCalledWith(true);
    expect(request).toHaveBeenCalledTimes(4);
    request.mockResolvedValueOnce(Response.json(branch('parent'))).mockResolvedValueOnce(ack('end'));
    await send(client, 'edt', 'Проверить');
    expect(String(request.mock.calls[5][1]?.body)).toBe(String(request.mock.calls[2][1]?.body));
  });

  it('cannot resume at a deleted message and requires an explicit new server branch', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(branch('original')));
    const server = native(request);
    const create = vi.spyOn(server, 'createConversation').mockResolvedValue({ uuid: 'new', create_time: '', source: 'chat_api' });
    const choice = vi.fn(async () => 'new' as const);
    const client = new ModelRouter(server, new ThreadStore(directory), choice);
    await client.getConversation('edt');
    await client.switchTo(external('one', async () => answer('Заметка')), 'edt');
    await send(client, 'edt', 'Вопрос');
    await client.switchTo(server, 'edt');
    request.mockResolvedValueOnce(Response.json(branch('replacement'))).mockResolvedValueOnce(ack('end'));
    await send(client, 'edt', 'Вывод');
    expect(choice).toHaveBeenCalledWith(false);
    expect(create).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[2];
    expect(url).toContain('/conversations/new/messages');
    expect(String(init?.body)).toContain('Старый ответ');
    expect(String(init?.body)).toContain('Заметка');
    expect(String(init?.body)).toContain('Вывод');
    expect(JSON.parse(String(init?.body)).parent_uuid).toBeNull();
  });

  it('creates a remote branch lazily for local-first chats and keeps local deletion independent', async () => {
    const request = vi.fn<typeof fetch>();
    const server = native(request);
    const create = vi.spyOn(server, 'createConversation').mockResolvedValue({ uuid: 'remote', create_time: '', source: 'public_v1' });
    const remove = vi.spyOn(server, 'deleteConversation').mockResolvedValue(undefined);
    const client = new ModelRouter(external('one', async () => answer('Ответ')), new ThreadStore(directory));
    const { uuid } = await client.createConversation();
    await send(client, uuid, 'Локальный вопрос');
    await client.switchTo(server, uuid);
    expect(create).not.toHaveBeenCalled();
    await expect(client.compactConversation(uuid, { instruction: '' })).rejects.toThrow('вручную');
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(ack('end'));
    await send(client, uuid, 'Вывод');
    expect(request.mock.calls[0][0]).toContain('/public/v1/conversations/remote/messages');
    expect(String(request.mock.calls[0][1]?.body)).toContain('Локальный вопрос');
    await client.deleteConversation(uuid, undefined, undefined, true);
    expect(remove.mock.calls[0][0]).toBe('remote');
    expect((await new ThreadStore(directory).get(uuid))?.remote).toBeUndefined();
    await client.deleteConversation(uuid);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('keeps the original timeline when summarizing and isolates temporary commands', async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async () => answer('ok'));
    const client = new ModelRouter(external('one', request), new ThreadStore(directory));
    const { uuid } = await client.createConversation();
    await send(client, uuid, 'original');
    await client.compactConversation(uuid, { instruction: 'summary' });
    await send(client, uuid, 'next');
    const body = String(request.mock.calls[1][1]?.body);
    expect(body).toContain('summary');
    expect(body).not.toContain('original');
    expect((await client.getConversation(uuid)).messages[0].content).toBe('original');
    const headless = client.temporary();
    const temp = await headless.createConversation();
    await send(headless, temp.uuid, 'headless');
    expect(String(request.mock.calls[2][1]?.body)).not.toContain('summary');
    expect(await new ThreadStore(directory).list()).toHaveLength(1);
    await client.switchTo(external('one', request), uuid, new ThreadStore(historyPath(root, 'B')));
    expect((await client.listConversations()).conversations).toEqual([]);
    await expect(send(client, uuid, 'oops')).rejects.toThrow('в этом проекте');
  });
});
