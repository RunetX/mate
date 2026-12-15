import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Uri } from 'vscode';
import type { NaparnikClient } from '../src/api/client';
import type { SendMessageRequest, ToolContent } from '../src/api/types';
import type { TokenManager } from '../src/auth/tokenManager';
import { ChatController } from '../src/chat/chatController';
import { HostToWebviewMessage } from '../src/chat/protocol';
import type { DiffPreviewManager } from '../src/editor/diffPreview';
import { createCfReadTool } from '../src/tools/cfRead';
import { createCfWriteTools } from '../src/tools/cfWrite';
import { createEditTools } from '../src/tools/editTools';
import { EditRollbackStack, FileModificationTracker, ReadOnlyPathGuard } from '../src/tools/fileTracker';
import { ToolRegistry } from '../src/tools/registry';
import { createWorkspaceTools } from '../src/tools/workspaceTools';
import { Unwrapper } from '../src/unwrapper/engine';

const workspace = vi.hoisted(() => ({
  workspaceFolders: [{ uri: { fsPath: '' } }],
  openTextDocument: vi.fn(),
  getConfiguration: () => ({ get: (_name: string, fallback: unknown) => fallback, update: vi.fn() }),
}));
vi.mock('vscode', () => ({
  workspace,
  ConfigurationTarget: { Global: 1 },
  Uri: { file: (fsPath: string) => ({ fsPath, scheme: 'file' }) },
  window: { showTextDocument: vi.fn() },
}));

it.each([
  ['approve', 1, 'ok'],
  ['deny', 1, 'rejected'],
  ['plan', 0, 'rejected'],
  ['readonly', 0, 'rejected'],
  ['switch-to-plan', 1, 'rejected'],
  ['restricted-skill', 0, 'rejected'],
  ['auto', 0, 'ok'],
] as const)('enforces chat permissions for cf_new_epf (%s)', async (mode, requests, status) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-approval-'));
  try {
    workspace.workspaceFolders[0].uri.fsPath = root;
    const engine = new Unwrapper(() => 'unused');
    const build = vi.spyOn(engine, 'buildFile').mockResolvedValue();
    const registry = new ToolRegistry();
    for (const tool of createCfWriteTools(engine, new ReadOnlyPathGuard([]))) registry.register(tool);
    const tokens = { onDidChangeToken: vi.fn(), hasToken: async () => true } as unknown as TokenManager;
    const args = JSON.stringify({ name: 'Тест', output: 'new.epf' });
    const call = { id: 'create', function: { name: 'cf_new_epf', arguments: args } };
    const results: ToolContent[] = [];
    const client = {
      createConversation: async () => ({ uuid: 'chat', source: 'chat_api' }),
      listConversations: async () => [],
      generateTitle: async () => ({ title: 'Тест' }),
      getContextTokens: async () => null,
      async *streamMessage(_: string, request: SendMessageRequest) {
        if (request.role === 'tool') {
          results.push(...request.content as ToolContent[]);
          yield { type: 'assistant_final', uuid: 'end', content: 'Готово.', toolCalls: [] };
        } else {
          yield { type: 'assistant_final', uuid: 'turn', parentUuid: 'prompt', content: '', toolCalls: [call] };
        }
      },
    } as unknown as NaparnikClient;
    const controller = new ChatController(client, tokens, registry, {} as DiffPreviewManager);
    if (mode === 'auto' || mode === 'readonly') await controller.setToolApprovalMode(mode);
    if (mode === 'plan') controller.setWorkMode('plan');
    const approvals: string[] = [];
    controller.attachWebview(msg => {
      if (msg.type !== 'state' || !msg.state.pendingApproval) return;
      const approval = msg.state.pendingApproval;
      if (mode === 'switch-to-plan' && msg.state.workMode !== 'plan') {
        controller.setWorkMode('plan');
        return;
      }
      approvals.push(approval.name + approval.arguments);
      void controller.handleWebviewMessage({
        type: 'resolveToolApproval', requestId: approval.requestId, approved: mode !== 'deny',
      });
    });
    if (mode === 'restricted-skill') {
      await controller.sendSkillPrompt({ prompt: 'Тест', allowedTools: ['cf_read'] });
      await controller.retryLastMessage();
      await controller.regenerateMessage('turn');
    } else {
      await controller.sendPromptFromCommand('Тест');
    }
    expect(results.map(r => r.status)).toEqual(Array(mode === 'restricted-skill' ? 3 : 1).fill(status));
    expect(approvals).toEqual(Array(requests).fill('cf_new_epf' + args));
    expect(build).toHaveBeenCalledTimes(status === 'ok' ? 1 : 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

const bundled = path.resolve('dist/bin/win32-x64/cf-unwrapper.exe');
const binary = process.env.CF_UNWRAPPER_EXE || (process.platform === 'win32' && existsSync(bundled) ? bundled : '');

it.skipIf(!binary)('builds and checks an EPF from model-written BSL without a BOM, then edits a copy', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-bsl-'));
  try {
    const engine = new Unwrapper(() => binary);
    const registry = new ToolRegistry();
    const guard = new ReadOnlyPathGuard([]);
    const stack = new EditRollbackStack();
    const tracker = new FileModificationTracker();
    registry.register(createCfReadTool(engine));
    for (const tool of createCfWriteTools(engine, guard)) registry.register(tool);
    for (const tool of createEditTools({
      diffPreview: {} as DiffPreviewManager, fileTracker: tracker, rollbackStack: stack, readOnlyGuard: guard,
    })) registry.register(tool);
    const run = async (name: string, args: Record<string, unknown>) => {
      const result = await registry.executeToolCall(
        { id: name, function: { name, arguments: JSON.stringify(args) } },
        { workspaceRoot: root, autoApprove: true },
      );
      expect(result.status, result.content ?? name).toBe('ok');
      return result.content;
    };
    await run('cf_new_epf', { name: 'ПробаКента', output: 'Empty.epf' });
    await run('cf_export', { path: 'Empty.epf', output: 'src' });
    const module = 'src/ПробаКента/Ext/ObjectModule.bsl';
    const content = 'Функция ПроверкаКента() Экспорт\n\tВозврат 42;\nКонецФункции\n';
    await run('write_file', { path: module, content });
    const written = await fs.readFile(path.join(root, module), 'utf8');
    expect(written).toBe('\uFEFF' + content.replace(/\n/g, '\r\n'));
    expect(stack.peek()?.newContent).toBe(written);
    await run('cf_import', { path: 'src/ПробаКента.xml', output: 'Original.epf' });
    const original = await fs.readFile(path.join(root, 'Original.epf'));
    await run('cf_export', { path: 'Original.epf', output: 'edit' });
    await run('edit_file', { path: 'edit/ПробаКента/Ext/ObjectModule.bsl', old_text: 'Возврат 42;', new_text: 'Возврат 43;' });
    await run('cf_import', { path: 'edit/ПробаКента.xml', output: 'Result.epf' });
    expect(await run('cf_read', { path: 'Result.epf', action: 'verify' })).toContain('совпало записей');
    expect(await run('cf_read', { path: 'Result.epf', action: 'search', query: 'Возврат 43' })).toContain('Возврат 43;');
    expect(await fs.readFile(path.join(root, 'Original.epf'))).toEqual(original);
    await run('write_file', { path: 'plain.bsl', content });
    expect(await fs.readFile(path.join(root, 'plain.bsl'), 'utf8')).toEqual(content);
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

it('attaches a container summary from Explorer and @ without ever falling back to binary text', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-chat-'));
  try {
    workspace.workspaceFolders[0].uri.fsPath = root;
    const file = path.join(root, 'Большая.cf');
    await fs.writeFile(file, Buffer.alloc(600 * 1024, 0xab));
    await fs.writeFile(path.join(root, 'Module.bsl'), 'Сообщить(42);');
    const engine = new Unwrapper(() => 'unused');
    const read = vi.spyOn(engine, 'read').mockResolvedValue('Конфигурация Тест');
    const registry = new ToolRegistry();
    registry.register(createCfReadTool(engine));
    for (const tool of createWorkspaceTools()) registry.register(tool);
    const tokens = { onDidChangeToken: vi.fn() } as unknown as TokenManager;
    const controller = new ChatController({} as NaparnikClient, tokens, registry, {} as DiffPreviewManager);
    const messages: HostToWebviewMessage[] = [];
    controller.attachWebview(msg => messages.push(msg));
    await controller.addFilesToChat([{ scheme: 'file', fsPath: file } as Uri]);
    const mention = { type: 'attachWorkspaceFile', path: 'Большая.cf' } as const;
    await controller.handleWebviewMessage(mention);
    expect(messages).toHaveLength(2);
    for (const msg of messages) {
      expect(msg).toMatchObject({
        type: 'attachmentAdded',
        attachment: {
          label: 'Сводка · Большая.cf',
          content: 'Сводка Развертки по файлу `Большая.cf`\n```text\nКонфигурация Тест\n```',
        },
      });
    }
    read.mockRejectedValueOnce(new Error('CLI unavailable'));
    await controller.handleWebviewMessage(mention);
    expect(messages.at(-1)).toMatchObject({ type: 'toast', level: 'error' });
    const raw = await registry.executeReadOnlyDirect('read_file', { path: mention.path }, { workspaceRoot: root });
    expect(raw.status).toBe('error');
    expect(raw.content).toContain('cf_read');
    await controller.handleWebviewMessage({ type: 'attachWorkspaceFile', path: 'Module.bsl' });
    expect(messages.at(-1)).toMatchObject({ attachment: { content: expect.stringContaining('Сообщить(42);') } });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
