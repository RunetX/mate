import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { edtGit, edtGitResult, getEdtGitDecision } from '../src/tools/edtGit';
import { createGitTools, type GitToolContext } from '../src/tools/gitTools';

vi.mock('vscode', () => ({}));

const git = promisify(execFile);
let temp: string, root: string;

beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-edt-git-'));
  root = path.join(temp, 'Demo');
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  // The containing repository deliberately belongs to a different workspace.
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) vi.stubEnv(key, undefined);
  vi.stubEnv('GIT_CONFIG_GLOBAL', process.platform === 'win32' ? 'NUL' : '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  await git('git', ['init', '--template=', '-b', 'outer'], { cwd: temp, windowsHide: true });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(temp, { recursive: true, force: true });
});

it('distinguishes missing subcommands from unsupported ones before asking the user', () => {
  for (const args of [[], ['  '], [false], undefined]) {
    expect(getEdtGitDecision(JSON.stringify({ args }), true)).toBe('ask');
  }
  expect(getEdtGitDecision('{"args":[" status "]}', true)).toBeUndefined();
  expect(getEdtGitDecision('{"args":["--help"]}', true)).toMatchObject({
    denial: expect.stringContaining('не поддерживает команду "--help"'),
  });
  expect(getEdtGitDecision('{"args":["cat-file"]}', false)).toMatchObject({
    denial: expect.stringContaining('does not support the command "cat-file"'),
  });
});

it('does not discover a parent checkout or follow a .git pointer outside the selected root', async () => {
  const [tool] = createGitTools();
  const execute = vi.spyOn(tool, 'execute');
  const request = { args: ['status'], working_directory: 'src' };
  const ctx = { workspaceRoot: root };
  const result = await edtGit(request, ctx, tool);
  expect(JSON.parse(result.content)).toMatchObject({ exit_code: 128, std_out: '' });
  await fs.writeFile(path.join(root, '.git'), 'gitdir: ../.git\n');
  await expect(edtGit(request, ctx, tool)).rejects.toThrow(/\.git/);
  await expect(edtGit({ ...request, working_directory: '..' }, ctx, tool)).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
});

it('pins read-only Git execution to the local repository and preserves existing tool restrictions', async () => {
  const [tool] = createGitTools();
  const execute = vi.spyOn(tool, 'execute');
  const ctx = { workspaceRoot: root };
  const result = await edtGit({ args: ['init', '-b', 'local'] }, ctx, tool);
  expect(result.status).toBe('ok');
  expect(execute).toHaveBeenCalledWith({ args: ['init', '--template=', '-b', 'local'], working_directory: '' },
    expect.objectContaining({ gitEnv: expect.objectContaining({ GIT_DIR: path.join(root, '.git'), GIT_WORK_TREE: root }) }));
  expect(JSON.parse(result.content).exit_code).toBe(0);
  vi.stubEnv('GIT_DIR', path.join(temp, '.git'));
  vi.stubEnv('GIT_WORK_TREE', temp);
  vi.stubEnv('GIT_COMMON_DIR', path.join(temp, '.git'));
  const status = await edtGit({ args: ['status'], working_directory: path.join(root, 'src') }, ctx, tool);
  expect(JSON.parse(status.content).std_out).toBe('On branch local\n\nnothing to commit, working tree clean\n');
  await expect(edtGit({ args: ['status', '--git-dir=' + temp] }, ctx, tool)).rejects.toThrow();
  await expect(edtGit({ args: ['log', '--output=file'] }, ctx, tool)).rejects.toThrow();
  await expect(edtGit({ args: ['grep', '-f', 'outside'] }, ctx, tool)).rejects.toThrow();
  expect(execute).toHaveBeenCalledTimes(2);
});

it('keeps init local and refuses commands with unrestricted paths, writes or remote access before dispatch', async () => {
  const [tool] = createGitTools();
  const ctx = { workspaceRoot: root };
  vi.stubEnv('GIT_DIR', path.join(temp, '.git'));
  vi.stubEnv('GIT_WORK_TREE', temp);
  vi.stubEnv('GIT_COMMON_DIR', path.join(temp, '.git'));
  const original = await fs.readFile(path.join(temp, '.git/HEAD'), 'utf8');
  const created = await edtGit({ args: ['init', '-b', 'demo'] }, ctx, tool);
  expect(JSON.parse(created.content).exit_code).toBe(0);
  expect(await fs.readFile(path.join(root, '.git/HEAD'), 'utf8')).toContain('refs/heads/demo');
  expect(await fs.readFile(path.join(temp, '.git/HEAD'), 'utf8')).toBe(original);
  const execute = vi.spyOn(tool, 'execute').mockImplementation(async () => { throw Error('unexpected dispatch'); });
  for (const args of [
    ['init'], ['init', '..'], ['init', '--separate-git-dir=../another'], ['init', '-b', '../private'],
    ['reset', '--hard'], ['checkout', 'main'], ['apply', '../elsewhere'], ['branch', 'new-branch'],
    ['remote', 'show', 'origin'], ['ls-remote', 'origin'], ['fetch'], ['config', '--list', '--file', '../other'],
    ['diff', '--no-index', 'src', '..'], ['diff', '--output=result'], ['diff', '--', '../src'],
    ['show', '--output=result'], ['show', '--textconv'], ['show', 'HEAD:private'], ['show', '--', ':(top)src'],
    ['blame', '--contents', '../example'], ['grep', 'test', '--', '.kent/data'], ['log', '-p', '--', '../file'],
  ]) {
    await expect(edtGit({ args }, ctx, tool), args.join(' ')).rejects.toThrow(/JGit|\.git|путь/i);
  }
  expect(execute).not.toHaveBeenCalled();
});

it('reports diff, show and local read commands through the JGit result and Markdown envelope', async () => {
  const [tool] = createGitTools();
  const ctx = { workspaceRoot: root };
  await edtGit({ args: ['init', '-b', 'test'] }, ctx, tool);
  await fs.mkdir(path.join(root, '.kent'));
  await fs.writeFile(path.join(root, '.kent/private'), 'private');
  await fs.writeFile(path.join(root, 'src/Test.bsl'), '// public');
  for (const [args, code] of [
    [['diff', '--stat', '--', 'src/*.bsl'], 0], [['diff', '--cached'], 0], [['show', '--stat', 'HEAD'], 128],
    [['blame', '--', 'src/Test.bsl'], 128], [['remote'], 0], [['stash', 'list'], 0], [['shortlog', '--all'], 128],
    [['branch', '--show-current'], 0], [['tag', '--list'], 0], [['grep', 'absent'], 1], [['status'], 0], [['ls-files', '-o'], 0],
  ] as const) {
    const result = await edtGit({ args }, ctx, tool);
    const data = JSON.parse(result.content);
    expect(data, args.join(' ')).toMatchObject({ exit_code: code, std_out: expect.any(String), std_err: expect.any(String) });
    expect(result.status).toBe('ok');
    const message = edtGitResult({ ...result, tool_call_id: 'test' }, JSON.stringify({ args }), 5, true);
    expect(message.details?.response_markdown).toContain('Команда Git ' + args[0] + ' выполнена');
    if (args[0] === 'status' || args[0] === 'ls-files') {
      expect(data.std_out).toContain('src/Test.bsl');
      expect(data.std_out).not.toContain('.kent');
    }
  }
});

it('accepts only commit revisions for commands that could otherwise print a blob without applying exclusions', async () => {
  const [tool] = createGitTools();
  await fs.mkdir(path.join(root, '.git'));
  const commands: string[][] = [];
  tool.execute = async ({ args }, ctx: GitToolContext) => {
    commands.push(args as string[]);
    return ctx.gitResult ? ctx.gitResult(0, 'example\n', '') : { status: 'ok', content: 'a'.repeat(40) };
  };
  for (const args of [['diff', 'main...topic'], ['show', 'HEAD~1'], ['grep', 'pattern', 'HEAD']]) {
    await edtGit({ args }, { workspaceRoot: root }, tool);
  }
  expect(commands[0]).toContain('main^{commit}...topic^{commit}');
  expect(commands[1]).toContain('HEAD~1^{commit}');
  expect(commands[2]).toEqual(['rev-parse', '--verify', 'HEAD^{commit}']);
  expect(commands[3]).toContain('a'.repeat(40));
  for (const cmd of [commands[0], commands[1], commands[3]]) {
    expect(cmd).toContain('--no-textconv');
    expect(cmd).toContain(':(top,exclude,glob,icase)**/.kent/**');
  }
});

it('stops before running Git when the local repository references another config or a filter', async () => {
  const [tool] = createGitTools();
  const ctx = { workspaceRoot: root };
  await fs.mkdir(path.join(root, '.git'));
  const execute = vi.spyOn(tool, 'execute');
  for (const section of ['[include]', '[includeIf "gitdir:example/"]', '[filter "example"]']) {
    await fs.writeFile(path.join(root, '.git/config'), section);
    await expect(edtGit({ args: ['diff'] }, ctx, tool)).rejects.toThrow(/настройки/);
  }
  expect(execute).not.toHaveBeenCalled();
});

it('does not report a clean worktree when the only record is an unresolved merge', async () => {
  await fs.mkdir(path.join(root, '.git'));
  const [tool] = createGitTools();
  const raw = '# branch.head main\0u UU N... 100644 100644 100644 100644 aa bb cc src/A B.bsl\0';
  tool.execute = async (_, ctx: GitToolContext) => ctx.gitResult!(0, raw, '');
  const result = await edtGit({ args: ['status'] }, { workspaceRoot: root }, tool);
  const message = edtGitResult({ ...result, tool_call_id: 'test' }, '{"args":["status"]}', 7, false);
  expect(JSON.parse(result.content).std_out).toContain('UU src/A B.bsl');
  expect(message.details?.response_markdown).toContain('Git command status executed');
  expect(message.details?.response_markdown).not.toContain('working tree clean');
});
