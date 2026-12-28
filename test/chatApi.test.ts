import { describe, expect, it, vi } from 'vitest';
import { extractUserMessageText, selectActiveBranchMessages } from '../src/api/chatApiHelpers';
import { NaparnikClient } from '../src/api/client';
import { ConversationMessage } from '../src/api/types';

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('chatApiHelpers', () => {
  it('extracts user text from both public_v1 strings and chat_api nested content objects', () => {
    expect(extractUserMessageText('Привет, Кент!')).toBe('Привет, Кент!');

    expect(
      extractUserMessageText({
        content: {
          instruction: 'Оптимизируй этот запрос',
          code: [
            {
              path: 'CommonModules/Отчеты/Module.bsl',
              content: 'Запрос = Новый Запрос;',
            },
          ],
        },
        tools: [],
      }),
    ).toBe(
      'Файл `CommonModules/Отчеты/Module.bsl`:\n```bsl\nЗапрос = Новый Запрос;\n```\n\nОптимизируй этот запрос',
    );
  });

  it('traces active branch when conversation has forked/regenerated branches', () => {
    const messages: ConversationMessage[] = [
      { uuid: 'u1', parent_uuid: null, role: 'user', content: 'Вопрос 1' },
      { uuid: 'a1-old', parent_uuid: 'u1', role: 'assistant', content: { content: 'Старый ответ' } },
      { uuid: 'a1-new', parent_uuid: 'u1', role: 'assistant', content: { content: 'Новый ответ' } },
      { uuid: 'u2', parent_uuid: 'a1-new', role: 'user', content: 'Вопрос 2' },
    ];

    const linear = selectActiveBranchMessages(messages, 'u2');
    expect(linear.map((m) => m.uuid)).toEqual(['u1', 'a1-new', 'u2']);
  });
});

describe('NaparnikClient chat_api/v1 & auto mode', () => {
  it('lists and merges EDT chat_api dialogs (including folders) and public_v1 dialogs in auto mode', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;

      if (url.includes('/chat_api/v1/conversations/folders')) {
        expect(headers.Authorization).toBe('my-raw-key');
        expect(headers['Session-Id']).toBe('');
        return makeJsonResponse({
          folders: [
            {
              uuid: 'folder-1',
              title: 'Зарплата',
              ui_group: 'folder',
              create_time: '2026-01-01T00:00:00Z',
              last_activity: '2026-01-01T00:00:00Z',
            },
          ],
          chats: [
            {
              uuid: 'edt-in-folder',
              title: 'Расчёт отпускных',
              skill_name: 'custom',
              parent_uuid: 'folder-1',
              create_time: '2026-06-01T10:00:00Z',
              last_activity: '2026-06-02T12:00:00Z',
            },
          ],
        });
      }

      if (url.includes('/chat_api/v1/conversations/')) {
        expect(headers.Authorization).toBe('my-raw-key');
        return makeJsonResponse({
          conversations: [
            {
              uuid: 'edt-main',
              title: 'Диалог из EDT',
              skill_name: 'custom',
              create_time: '2026-06-05T10:00:00Z',
              last_activity: '2026-06-05T15:00:00Z',
            },
            {
              uuid: 'subagent-1',
              title: 'Внутренний субагент',
              is_subagent: true,
              create_time: '2026-06-06T10:00:00Z',
              last_activity: '2026-06-06T10:00:00Z',
            },
          ],
        });
      }

      if (url.includes('/public/v1/conversations')) {
        expect(headers.Authorization).toBe('Bearer my-raw-key');
        return makeJsonResponse({
          conversations: [
            {
              uuid: 'pub-1',
              title: 'Старый диалог Public API',
              skill_name: 'public_api',
              create_time: '2026-06-03T10:00:00Z',
              last_activity: '2026-06-03T10:00:00Z',
            },
          ],
        });
      }

      return makeJsonResponse({}, 404);
    });

    const client = new NaparnikClient({
      getBaseUrl: () => 'https://code.1c.ai',
      getToken: async () => 'my-raw-key',
      getApiMode: () => 'auto',
      getUiLanguage: () => 'ru',
      fetchImpl: mockFetch,
    });

    const res = await client.listConversations(100, 0);
    expect(res.conversations.map((c) => c.uuid)).toEqual([
      'edt-main',
      'pub-1',
      'edt-in-folder',
    ]);
    expect(res.conversations[0].source).toBe('chat_api');
    expect(res.conversations[1].source).toBe('public_v1');
    expect(res.conversations[2].folder_title).toBe('Зарплата');
  });

  it('sends chat_api/v1 nested instruction payload and raw Authorization header on streamMessage', async () => {
    const sseBody =
      'data: {"uuid":"m-user","parent_uuid":null,"role":"user","finished":true,"content":null,"content_delta":null}\n\n' +
      'data: {"uuid":"m-asst","parent_uuid":"m-user","role":"assistant","finished":false,"content":null,"content_delta":{"content":"Готово"}}\n\n' +
      'data: {"uuid":"m-asst","parent_uuid":"m-user","role":"assistant","finished":true,"content":{"content":"Готово"}}\n\n';

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(sseBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );

    const client = new NaparnikClient({
      getBaseUrl: () => 'https://code.1c.ai',
      getToken: async () => 'tok-xyz',
      getApiMode: () => 'chat_api',
      fetchImpl: mockFetch,
    });

    const events = [];
    for await (const ev of client.streamMessage(
      'edt-conv-1',
      {
        parent_uuid: 'prev-msg',
        role: 'user',
        content: 'Проверь модуль',
        tools: [{ name: 'read_file', description: 'Read file', parameters: {} }],
      },
      undefined,
      'chat_api',
    )) {
      events.push(ev);
    }

    expect(events.some((e) => e.type === 'assistant_final' && e.content === 'Готово')).toBe(true);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://code.1c.ai/chat_api/v1/conversations/edt-conv-1/messages');
    expect((init?.headers as Record<string, string>).Authorization).toBe('tok-xyz');
    expect(JSON.parse(String(init?.body))).toEqual({
      parent_uuid: 'prev-msg',
      role: 'user',
      content: {
        content: { instruction: 'Проверь модуль' },
        send_method: 'text', plan_view: 'chat', auto_memory_enabled: true,
        tools: [{ name: 'read_file', description: 'Read file', parameters: {} }],
      },
    });
  });

  it('loads archived dialogs from /chat_api/v1/conversations/archived', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      makeJsonResponse({
        conversations: [
          {
            uuid: 'arch-1',
            title: 'Архивный диалог',
            create_time: '2026-01-10T10:00:00Z',
            last_activity: '2026-01-11T10:00:00Z',
          },
        ],
      }),
    );

    const client = new NaparnikClient({
      getBaseUrl: () => 'https://code.1c.ai',
      getToken: async () => 'tok-xyz',
      getApiMode: () => 'auto',
      fetchImpl: mockFetch,
    });

    const archived = await client.listArchivedConversations();
    expect(archived).toHaveLength(1);
    expect(archived[0].uuid).toBe('arch-1');
    expect(archived[0].ui_group).toBe('archived');
    expect(archived[0].source).toBe('chat_api');
  });

  it('sends server-side regenerate payload and like feedback to /chat_api/v1', async () => {
    const sseBody =
      'data: {"uuid":"m-asst-2","parent_uuid":"m-user","role":"assistant","finished":true,"content":{"content":"Новый вариант"}}\n\n';
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(sseBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
      )
      .mockResolvedValueOnce(makeJsonResponse({ ok: true }));

    const client = new NaparnikClient({
      getBaseUrl: () => 'https://code.1c.ai',
      getToken: async () => 'tok-xyz',
      getApiMode: () => 'chat_api',
      fetchImpl: mockFetch,
    });

    const events = [];
    for await (const ev of client.streamMessage(
      'conv-1',
      { parent_uuid: 'm-user', regenerate: true },
      undefined,
      'chat_api',
    )) {
      events.push(ev);
    }

    expect(events[0]).toMatchObject({ type: 'assistant_final', content: 'Новый вариант' });
    expect(JSON.parse(String(mockFetch.mock.calls[0][1]?.body))).toEqual({
      parent_uuid: 'm-user',
      regenerate: true,
    });

    await client.likeMessage('conv-1', 'm-asst-2', 1);
    expect(String(mockFetch.mock.calls[1][0])).toBe(
      'https://code.1c.ai/chat_api/v1/feedbacks/conv-1/m-asst-2/like',
    );
    expect(JSON.parse(String(mockFetch.mock.calls[1][1]?.body))).toEqual({ score: 1 });
  });
});
