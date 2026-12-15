import { describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleProvider } from '../src/api/openai';
import { Connection, naparnikConnection, normalizeUrl } from '../src/api/provider';
import { credentialKey } from '../src/auth/credentials';
import { ModelRouter } from '../src/api/modelRouter';
import { ThreadStore } from '../src/api/history';
import type { StreamEvent } from '../src/api/sse';

const profile: Connection = {
  id: 'profile-a', kind: 'openai', name: 'Test', model: 'test-v1',
  baseUrl: 'https://example.test/v1', streaming: true, tools: true,
};
const getKey = async () => 'test-key';
const tool = { name: 'read', description: 'File', parameters: { type: 'object' } };
const packet = (message: object) => Response.json({ choices: [{ message }] });
const events = (...choices: object[]) => new Response(choices.map(c =>
  'data: ' + JSON.stringify({ choices: [c] }) + '\r\n\r\n').join('') + 'data: [DONE]\n\n',
{ headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
async function consume(stream: AsyncIterable<StreamEvent>) {
  const result = [];
  for await (const ev of stream) result.push(ev);
  return result;
}

describe('connection security', () => {
  it('retains the original secret only for the default native URL and scopes every other key', () => {
    expect(credentialKey(naparnikConnection('https://CODE.1c.ai:443/'))).toBe('mate1c.apiKey');
    expect(credentialKey(naparnikConnection(profile.baseUrl))).not.toBe('mate1c.apiKey');
    expect(credentialKey(profile)).not.toBe(credentialKey({ ...profile, id: 'b' }));
    expect(credentialKey(profile)).not.toBe(credentialKey({ ...profile, baseUrl: profile.baseUrl + '/tenant' }));
    expect(credentialKey(profile)).toBe(credentialKey({ ...profile, name: 'renamed' }));
  });

  it.each(['file:///c:/', 'https://token@host/', 'https://host/?key=abc', 'https://host/#key', 'host'])(
    'rejects invalid or secret-bearing URLs %s', url => expect(() => normalizeUrl(url)).toThrow());
});

describe('Chat Completions transport', () => {
  it('sends only the correct profile, merges SSE function calls and pairs tool results by id', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(events(
        { delta: { content: 'Чи', tool_calls: [{ index: 0, id: 'a', function: { name: 're', arguments: '{"file":' } }] } },
        { delta: { content: 'таю', tool_calls: [{ index: 0, function: { name: 'ad', arguments: '"one"}' } }] } },
        { delta: {}, finish_reason: 'tool_calls' },
      ))
      .mockResolvedValueOnce(packet({ content: 'Готово' }));
    const client = new ModelRouter(new OpenAICompatibleProvider(profile, getKey, request), new ThreadStore());
    const { uuid } = await client.createConversation();
    const result = await consume(client.streamMessage(uuid, { parent_uuid: null, content: 'start', tools: [tool] }));
    expect(result.at(-1)).toMatchObject({ type: 'assistant_final', content: 'Читаю',
      toolCalls: [{ id: 'a', function: { name: 'read', arguments: '{"file":"one"}' } }] });
    await consume(client.streamMessage(uuid, { parent_uuid: null, role: 'tool',
      content: [{ status: 'ok', tool_call_id: 'a', content: 'file data' }] }));
    const [url, init] = request.mock.calls[1];
    expect(url).toBe('https://example.test/v1/chat/completions');
    expect(init).toMatchObject({ redirect: 'error', headers: { Authorization: 'Bearer test-key' } });
    expect(JSON.parse(String(init!.body))).toEqual({
      model: 'test-v1', stream: true, tools: [{ type: 'function', function: tool }],
      messages: [
        { role: 'user', content: 'start' },
        { role: 'assistant', content: 'Читаю', tool_calls: [
          { type: 'function', id: 'a', function: { name: 'read', arguments: '{"file":"one"}' } },
        ] },
        { role: 'tool', tool_call_id: 'a', content: 'file data' },
      ],
    });
  });

  it('recognizes plain JSON, unavailable streaming and tools without running any real operation', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('', { status: 422 }))
      .mockResolvedValueOnce(packet({ content: 'OK' })).mockResolvedValueOnce(new Response('tools', { status: 400 }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'abc' }] }));
    const provider = new OpenAICompatibleProvider(profile, getKey, request);
    expect(await provider.validateConnection()).toEqual({ streaming: false, tools: false });
    expect(request.mock.calls.slice(0, 3).map(([, init]) => JSON.parse(String(init!.body)).stream)).toEqual([true, false, false]);
    expect(await provider.listModels()).toEqual(['abc']);
    expect(request.mock.calls[3][0]).toBe(profile.baseUrl + '/models');
  });

  it('allows rechecking a previously text-only profile', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(packet({ content: 'OK' }))
      .mockResolvedValueOnce(packet({ tool_calls: [{ function: { name: 'kent_ping' } }] }));
    const provider = new OpenAICompatibleProvider({ ...profile, tools: false }, getKey, request);
    expect(await provider.validateConnection()).toEqual({ streaming: false, tools: true });
    expect(String(request.mock.calls[1][1]?.body)).toContain('"name":"kent_ping"');
  });

  it('rejects unexpected calls in text mode and never sends tools or a partial call', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(packet({ tool_calls: [{ id: '1', function: { name: 'read', arguments: '{}' } }] }))
      .mockResolvedValueOnce(events({ delta: { content: 'unfinished' } }));
    const provider = new OpenAICompatibleProvider({ ...profile, tools: false }, getKey, request);
    await expect(consume(provider.streamMessage('', { parent_uuid: null, content: 'a', tools: [tool] })))
      .rejects.toThrow('вызов инструмента');
    expect(String(request.mock.calls[0][1]?.body)).not.toContain('tools');
    await expect(provider.completeOnce('abc')).rejects.toThrow('прерван');
  });

  it.each([401, 429, 413, 500])('reports %s without reflecting provider secrets or falling back', async status => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response('secret original prompt token', { status }));
    const provider = new OpenAICompatibleProvider(profile, getKey, request);
    const result = await provider.completeOnce('abc').catch(e => String(e));
    expect(result).toContain('HTTP ' + status);
    expect(result).not.toContain('secret');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not echo invalid credentials or malformed response data in error messages', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('invalid-secret-reply'));
    const invalid = new OpenAICompatibleProvider(profile, async () => 'test-key\nsecret', request);
    await expect(invalid.completeOnce('abc')).rejects.toThrow('Недопустимые символы');
    expect(request).not.toHaveBeenCalled();
    const provider = new OpenAICompatibleProvider(profile, getKey, request);
    await expect(provider.completeOnce('abc')).rejects.toThrow('Сервис вернул некорректный ответ Chat Completions.');
  });

  it('cancels active and pending headless operations and never calls the newly selected profile', async () => {
    const other = vi.fn<typeof fetch>();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const client = new ModelRouter(new OpenAICompatibleProvider(profile, getKey, (_, init) => {
      started();
      return new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    }), new ThreadStore());
    const headless = client.temporary();
    const pending = headless.completeOnce('example');
    await ready;
    await client.switchTo(new OpenAICompatibleProvider({ ...profile, id: 'other' }, getKey, other));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await expect(headless.completeOnce('again')).rejects.toMatchObject({ name: 'AbortError' });
    expect(other).not.toHaveBeenCalled();
  });
});
