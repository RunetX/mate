import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatProject1CSummary, inspect1CWorkspace } from '../src/context/workspaceContext';
import { resolveWorkspacePath } from '../src/tools/pathSafety';
import { ToolRegistry } from '../src/tools/registry';

describe('Path safety & ToolRegistry', () => {
  it('blocks path traversal outside workspace root', () => {
    const root = path.resolve('h:/Prj/demo-1c');
    expect(resolveWorkspacePath(root, 'src/CommonModules/Test/Module.bsl')).toBe(
      path.join(root, 'src', 'CommonModules', 'Test', 'Module.bsl'),
    );
    expect(() => resolveWorkspacePath(root, '../../etc/passwd')).toThrowError(/за пределы/);
  });

  it('executes registered client tools and handles invalid JSON arguments gracefully', async () => {
    const registry = new ToolRegistry();
    registry.register({
      readOnly: true,
      definition: {
        name: 'echo_tool',
        description: 'Echoes input',
        parameters: { type: 'object', properties: { msg: { type: 'string' } } },
      },
      execute: async (args) => ({
        status: 'ok',
        content: `Echo: ${String(args.msg)}`,
      }),
    });

    const okResult = await registry.executeToolCall(
      { id: 'c1', function: { name: 'echo_tool', arguments: '{"msg":"Привет 1С"}' } },
      { workspaceRoot: undefined },
    );
    expect(okResult).toEqual({
      tool_call_id: 'c1',
      status: 'ok',
      content: 'Echo: Привет 1С',
    });

    const badJson = await registry.executeToolCall(
      { id: 'c2', function: { name: 'echo_tool', arguments: '{broken' } },
      { workspaceRoot: undefined },
    );
    expect(badJson.status).toBe('error');
  });

  it('forwards autoApprove flag in ToolExecutionContext to self-confirming tools', async () => {
    const registry = new ToolRegistry();
    let receivedAutoApprove: boolean | undefined;
    registry.register({
      readOnly: false,
      selfConfirming: true,
      definition: {
        name: 'mock_write',
        description: 'Mock write tool',
        parameters: { type: 'object', properties: {} },
      },
      execute: async (_args, ctx) => {
        receivedAutoApprove = ctx.autoApprove;
        return { status: 'ok', content: 'written' };
      },
    });

    const res = await registry.executeToolCallWithMeta(
      { id: 'c3', function: { name: 'mock_write', arguments: '{}' } },
      { workspaceRoot: undefined, autoApprove: true },
    );
    expect(res.toolContent.status).toBe('ok');
    expect(receivedAutoApprove).toBe(true);
  });
});

describe('1C workspace metadata inspector', () => {
  it('detects EDT project structure with Configuration.mdo and metadata folders', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'naparnik-edt-'));
    try {
      await fs.mkdir(path.join(tmpDir, 'src', 'Configuration'), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, 'src', 'Configuration', 'Configuration.mdo'),
        '<mdclass:Configuration><name>МояКонфигурация</name></mdclass:Configuration>',
        'utf8',
      );
      await fs.mkdir(path.join(tmpDir, 'src', 'CommonModules', 'ОбщегоНазначения'), {
        recursive: true,
      });
      await fs.mkdir(path.join(tmpDir, 'src', 'Catalogs', 'Номенклатура'), {
        recursive: true,
      });

      const summary = await inspect1CWorkspace(tmpDir);
      expect(summary.type).toBe('edt');
      expect(summary.configurationName).toBe('МояКонфигурация');
      expect(summary.metadataKinds['CommonModules']).toEqual(['ОбщегоНазначения']);
      expect(summary.metadataKinds['Catalogs']).toEqual(['Номенклатура']);
      expect(summary.totalObjects).toBe(2);

      const formatted = formatProject1CSummary(summary);
      expect(formatted).toContain('1C:EDT');
      expect(formatted).toContain('МояКонфигурация');
      expect(formatted).toContain('ОбщегоНазначения');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
