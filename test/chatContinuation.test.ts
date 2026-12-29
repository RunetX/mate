import { execFileSync } from 'node:child_process';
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
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) vi.stubEnv(key, undefined);
  for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME']) vi.stubEnv(key, settings.root);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  settings.max = 2;
  settings.enabled = true;
});
afterEach(async () => {
  vi.unstubAllEnvs();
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
  const posts: { url: string; method?: string; body: unknown }[] = [];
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
      posts.push({ url: String(url), method: init?.method, body: payload });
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
  const decline = new Set<string>();
  let state!: ChatStateSnapshot;
  controller.attachWebview(msg => {
    if (msg.type !== 'state') return;
    state = msg.state;
    const approval = state.pendingApproval;
    if (!approval) return;
    approvals.push(JSON.parse(approval.arguments).args);
    void controller.handleWebviewMessage({
      type: 'resolveToolApproval', requestId: approval.requestId, approved: !decline.has(approval.toolCallId),
    });
  });
  return { controller, requests, posts, approvals, decline, execute, state: () => state };
}

const moduleFile = 'Модуль 1С.bsl';
const commitMessage = 'NPL-754: запись в истории';
const addArgs = ['add', moduleFile];
const commitArgs = ['commit', '-m', commitMessage];
function jgit(args: string[]) {
  return { id: args[0], function: { name: 'JGit', arguments: JSON.stringify({ args }) } };
}

function localGit(...args: string[]) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args],
    { cwd: settings.root, windowsHide: true, encoding: 'utf8' }).trimEnd();
}

async function prepareRepository() {
  localGit('init', '--template=', '-b', 'main');
  localGit('config', '--local', 'user.name', 'Demo Author');
  localGit('config', '--local', 'user.email', 'demo@example.invalid');
  await fs.writeFile(path.join(settings.root, moduleFile), '// TRACE_COMMIT_754\n');
  await fs.writeFile(path.join(settings.root, 'other.txt'), 'not selected');
}

it.each(['auto', 'changes'] as const)('talks выполняет JGit add и commit один раз и возвращает оба результата (%s)', async mode => {
  await prepareRepository();
  const commit = { tool_calls: [jgit(commitArgs)] };
  const c = chatFor('chat_api', { tool_calls: [jgit(addArgs)] }, commit, commit, 'Готово.');
  await c.controller.setToolApprovalMode(mode);
  await c.controller.sendPromptFromCommand('Закоммить модуль');

  expect(c.state().error).toBeNull();
  expect(c.approvals).toEqual(mode === 'auto' ? [] : [addArgs, commitArgs]);
  expect(c.execute).toHaveBeenCalledTimes(2);
  expect(localGit('rev-list', '--count', 'HEAD')).toBe('1');
  expect(localGit('ls-tree', '-r', '--name-only', 'HEAD')).toBe(moduleFile);
  expect(localGit('show', 'HEAD:' + moduleFile)).toBe('// TRACE_COMMIT_754');
  expect(localGit('log', '-1', '--format=%an <%ae> %s')).toBe('Demo Author <demo@example.invalid> ' + commitMessage);
  expect(localGit('status', '--porcelain')).toBe('?? other.txt');

  const short = localGit('rev-parse', 'HEAD').slice(0, 7);
  const receipt = (id: string, output: string) => ({
    tool_call_id: id, status: 'ok', content: JSON.stringify({ exit_code: 0, std_out: output, std_err: '' }, null, 2),
    details: { response_markdown: expect.stringContaining(output) },
  });
  const added = receipt('add', "add '" + moduleFile + "'\n");
  const committed = receipt('commit', '[main ' + short + '] ' + commitMessage + '\n');
  expect(c.posts.map(p => p.body)).toMatchObject([
    { role: 'user', parent_uuid: null },
    { role: 'tool', parent_uuid: 'a1', content: [added] },
    { role: 'tool', parent_uuid: 'a2', content: [committed] },
    { role: 'tool', parent_uuid: 'a3', content: [committed] },
  ]);
  for (const post of c.posts) {
    expect(post.method).toBe('POST');
    expect(post.url).toBe('https://example.test/chat_api/v1/conversations/chat/messages');
  }
  expect(c.state().messages.at(-1)?.content).toBe('Готово.');
});

it.each(['readonly', 'plan'] as const)('talks не разрешает JGit add и commit в режиме %s', async mode => {
  await prepareRepository();
  const c = chatFor('chat_api', { tool_calls: [jgit(addArgs), jgit(commitArgs)] }, 'Без изменений.');
  await c.controller.setToolApprovalMode(mode === 'plan' ? 'auto' : mode);
  if (mode === 'plan') c.controller.setWorkMode('plan');
  await c.controller.sendPromptFromCommand('Закоммить модуль');
  expect(c.posts[1].body).toMatchObject({ role: 'tool', content: [
    { tool_call_id: 'add', status: 'rejected' }, { tool_call_id: 'commit', status: 'rejected' },
  ] });
  expect(c.execute).not.toHaveBeenCalled();
  expect(c.approvals).toEqual([]);
  expect(localGit('ls-files')).toBe('');
  expect(localGit('branch', '--list')).toBe('');
});

it('отказ от JGit commit сохраняет индекс и останавливает генерацию в talks', async () => {
  await prepareRepository();
  const c = chatFor('chat_api', { tool_calls: [jgit(addArgs)] }, { tool_calls: [jgit(commitArgs)] }, 'Лишний ответ.');
  c.decline.add('commit');
  await c.controller.setToolApprovalMode('changes');
  await c.controller.sendPromptFromCommand('Закоммить модуль');
  expect(c.approvals).toEqual([addArgs, commitArgs]);
  expect(c.execute).toHaveBeenCalledTimes(1);
  expect(c.posts[2].body).toMatchObject({ role: 'tool', parent_uuid: 'a2', no_generate: true,
    content: [{ tool_call_id: 'commit', status: 'rejected' }] });
  expect(c.state().messages.at(-1)?.content).not.toBe('Лишний ответ.');
  expect(localGit('ls-files')).toBe(moduleFile);
  expect(localGit('branch', '--list')).toBe('');
});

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
