import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThreadStore } from '../src/api/history';
import { ModelRouter } from '../src/api/modelRouter';
import { naparnikConnection, NaparnikProvider } from '../src/api/provider';
import type { AssistantMessageContent, SendMessageRequest } from '../src/api/types';
import type { TokenManager } from '../src/auth/tokenManager';
import { ChatController } from '../src/chat/chatController';
import type { ChatStateSnapshot } from '../src/chat/protocol';
import type { DiffPreviewManager } from '../src/editor/diffPreview';
import { createGitTools } from '../src/tools/gitTools';
import { ToolRegistry } from '../src/tools/registry';

const settings = vi.hoisted(() => ({ root: '', max: 2, enabled: true }));
vi.mock('vscode', () => ({
  commands: {},
  window: {},
  workspace: {
    get workspaceFolders() { return [{ uri: { fsPath: settings.root } }]; },
    getConfiguration: () => ({
      get: (key: string, fallback: unknown) =>
        key === 'chat.maxAutoContinues' ? settings.max : key === 'enableTools' ? settings.enabled : fallback,
    }),
  },
}));

beforeEach(async () => {
  settings.root = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-git-chat-'));
  settings.max = 2;
  settings.enabled = true;
});
afterEach(async () => {
  await fs.rm(settings.root, { recursive: true, force: true });
});

const stalled = 'Сначала добавлю удалённый репозиторий, затем создам .gitignore.\n\n<tool_code>\n\n</tool_code>';
function git(id: string, ...args: string[]) {
  return { id, function: { name: 'git', arguments: JSON.stringify({ args }) } };
}

function chat(...replies: (string | AssistantMessageContent)[]) {
  return chatFor('public_v1', ...replies);
}

function chatFor(source: 'chat_api' | 'public_v1', ...replies: (string | AssistantMessageContent)[]) {
  const requests: SendMessageRequest[] = [];
  const registry = new ToolRegistry();
  const [tool] = createGitTools();
  const execute = vi.spyOn(tool, 'execute');
  registry.register(tool);
  const provider = new NaparnikProvider(naparnikConnection('https://example.test'), {
    getApiMode: () => source,
    getToken: async () => 'test',
    fetchImpl: async (url, init) => {
      if (!String(url).endsWith('/messages')) {
        return Response.json({ uuid: 'chat', conversations: [], title: 'Git' });
      }
      const i = requests.length;
      const reply = replies[i - 1];
      if (!reply) throw new Error('Лишний запрос');
      const payload = JSON.parse(String(init?.body));
      const content = typeof reply === 'string' ? { content: reply } : reply;
      const packets = [
        { uuid: 'u' + i, role: payload.role || 'user', finished: true },
        { uuid: 'a' + i, parent_uuid: 'u' + i, role: 'assistant', content, finished: true },
      ];
      return new Response(packets.map(p => 'data: ' + JSON.stringify(p) + '\n\n').join(''));
    },
  });
  const router = new ModelRouter(provider, new ThreadStore());
  const stream = provider.streamMessage.bind(provider);
  vi.spyOn(provider, 'streamMessage').mockImplementation((id, req, signal, source) => {
    requests.push(req);
    return stream(id, req, signal, source);
  });
  const tokens = { onDidChangeToken: vi.fn(), hasToken: async () => true } as unknown as TokenManager;
  const controller = new ChatController(router, tokens, registry, {} as DiffPreviewManager);
  const approvals: string[][] = [];
  let state!: ChatStateSnapshot;
  controller.attachWebview(msg => {
    if (msg.type !== 'state') return;
    state = msg.state;
    const approval = state.pendingApproval;
    if (!approval) return;
    approvals.push(JSON.parse(approval.arguments).args);
    void controller.handleWebviewMessage({
      type: 'resolveToolApproval', requestId: approval.requestId, approved: true,
    });
  });
  return { controller, requests, approvals, execute, state: () => state };
}

it('после git init продолжает ту же ветку с пустым tool_code и подтверждает только настоящие вызовы', async () => {
  const remote = ['remote', 'add', 'origin', '../local.git'];
  const c = chat(
    { tool_calls: [git('init', 'init')] },
    stalled,
    { content: stalled, tool_calls: [git('add', ...remote)] },
    'Готово.',
  );
  await c.controller.sendPromptFromCommand('Создай репозиторий и добавь origin ../local.git');
  expect(c.state().error).toBeNull();
  expect(c.requests.map(r => r.role)).toEqual(['user', 'tool', 'user', 'tool']);
  expect(c.requests[2]).toMatchObject({
    parent_uuid: 'a2', tools: c.requests[0].tools, mode: 'build', content: expect.stringContaining('tool_calls'),
  });
  expect(c.requests[3].content).toMatchObject([{ tool_call_id: 'add', status: 'ok' }]);
  expect(c.approvals).toEqual([['init'], remote]);
  expect(c.execute).toHaveBeenCalledTimes(2);
  expect(await fs.readFile(path.join(settings.root, '.git/config'), 'utf8')).toContain('../local.git');
  expect(c.state().messages.at(-1)?.content).toBe('Готово.');
});

it.each([0, 1, 2])('ограничивает повторы настройкой %i и объясняет остановку', async max => {
  settings.max = max;
  const c = chat(stalled, stalled, stalled);
  await c.controller.sendPromptFromCommand('Создай репозиторий');
  expect(c.requests).toHaveLength(max + 1);
  expect(c.state()).toMatchObject({
    error: expect.stringContaining('tool_code'), isStreaming: false, pendingApproval: null, canRetryError: false,
  });
  expect(c.execute).not.toHaveBeenCalled();
});

it('продолжение сохраняет план и не разрешает запись', async () => {
  const c = chat(stalled, { tool_calls: [git('init', 'init')] }, 'Нужен режим исполнения.');
  c.controller.setWorkMode('plan');
  await c.controller.sendPromptFromCommand('Создай репозиторий');
  expect(c.requests[1].mode).toBe('plan');
  expect(c.requests[2].content).toMatchObject([{ status: 'rejected' }]);
  expect(c.approvals).toEqual([]);
  expect(c.execute).not.toHaveBeenCalled();
});

it('после «Заново» продолжает новую ветку с прежним списком инструментов', async () => {
  const c = chatFor('chat_api', 'Ответ.', {
    content: stalled,
    tool_calls: [{ id: 'init', function: { name: 'JGit', arguments: '{"args":["init"]}' } }],
  }, 'Готово.');
  await c.controller.sendSkillPrompt({ prompt: 'Создай репозиторий', allowedTools: ['git'] });
  await c.controller.regenerateMessage('a1');
  expect(c.state().error).toBeNull();
  expect(c.requests[1]).toMatchObject({ parent_uuid: 'u1', regenerate: true });
  expect(c.requests[0].tools?.map(t => t.name)).toEqual(['JGit']);
  expect(c.requests[2]).toMatchObject({ parent_uuid: 'a2', role: 'tool', content: [{ tool_call_id: 'init' }] });
  expect(c.approvals).toEqual([['init']]);
  expect(c.state().messages.map(m => m.id)).not.toContain('a1');
});

it.each([stalled, '<tool_calls>[{"name":"JGit"}]</tool_calls>', 'Обычный ответ.'])(
  'talks завершает текстовый ответ без скрытой реплики — %s', async text => {
    const c = chatFor('chat_api', text);
    await c.controller.sendPromptFromCommand('Создай репозиторий');
    expect(c.requests).toHaveLength(1);
    expect(c.state().error).toBeNull();
    expect(c.state().messages.at(-1)?.content).toBe(text);
    expect(c.execute).not.toHaveBeenCalled();
  },
);

it('после остановки генерации не отправляет запрос на продолжение', async () => {
  const c = chatFor('chat_api', stalled);
  c.controller.attachWebview(msg => {
    if (msg.type === 'state' && msg.state.isStreaming && msg.state.messages.at(-1)?.content === stalled) {
      c.controller.cancelGeneration();
    }
  });
  await c.controller.sendPromptFromCommand('Создай репозиторий');
  expect(c.requests).toHaveLength(1);
  expect(c.execute).not.toHaveBeenCalled();
});

it('не запрашивает недоступные инструменты и не исполняет напечатанные команды', async () => {
  const c = chatFor('chat_api', stalled, stalled, '<tool_code>git init</tool_code>');
  await c.controller.sendSkillPrompt({ prompt: 'Сводка', allowedTools: [] });
  expect(c.requests).toHaveLength(1);
  settings.enabled = false;
  await c.controller.sendPromptFromCommand('Создай репозиторий');
  expect(c.requests).toHaveLength(2);
  settings.enabled = true;
  await c.controller.sendPromptFromCommand('Пример');
  expect(c.requests).toHaveLength(3);
  expect(c.execute).not.toHaveBeenCalled();
  expect(c.state().error).toBeNull();
});

it('останавливает противоречивую группу talks до исполнения первой команды', async () => {
  const c = chatFor('chat_api', { tool_calls: [
    { id: 'one', function: { name: 'JGit', arguments: '{"args":["init"]}' } },
    { id: 'one', function: { name: 'JGit', arguments: '{"args":["status"]}' } },
  ] });
  await c.controller.sendPromptFromCommand('Создай репозиторий');
  expect(c.state().error).toContain('ID вызова');
  expect(c.execute).not.toHaveBeenCalled();
  expect(c.requests).toHaveLength(1);
});

it('не выполняет повторно уже завершённую команду talks с тем же id', async () => {
  const call = { id: 'git1', function: { name: 'JGit', arguments: '{"args":["init"]}' } };
  const c = chatFor('chat_api', { tool_calls: [call] }, { tool_calls: [call] }, 'Ок');
  await c.controller.sendPromptFromCommand('Создай репозиторий');
  expect(c.state().error).toBeNull();
  expect(c.execute).toHaveBeenCalledTimes(1);
  expect(c.approvals).toEqual([['init']]);
  expect(c.requests.map(r => r.role)).toEqual(['user', 'tool', 'tool']);
  expect(c.requests[1].content).toEqual(c.requests[2].content);
  expect(c.requests[2].parent_uuid).toBe('a2');
});

it.each(['plan', 'restricted', 'unknown'] as const)('запрещает недоступное действие в talks (%s)', async mode => {
  const call = { id: 'git1', function: { name: mode === 'unknown' ? 'git' : 'JGit', arguments: '{"args":["init"]}' } };
  const c = chatFor('chat_api', { tool_calls: [call] }, 'Ок');
  if (mode === 'plan') c.controller.setWorkMode('plan');
  if (mode === 'restricted') await c.controller.sendSkillPrompt({ prompt: 'Пример', allowedTools: [] });
  else await c.controller.sendPromptFromCommand('Пример');
  expect(c.state().error).toBeNull();
  expect(c.requests[1]).toMatchObject({ role: 'tool', content: [{ tool_call_id: 'git1', status: 'rejected' }] });
  expect(c.approvals).toEqual([]);
  expect(c.execute).not.toHaveBeenCalled();
});
