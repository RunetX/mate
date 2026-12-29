import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { edtGit, edtGitResult, getEdtGitDecision } from '../src/tools/edtGit';
import type { GitWritePolicy } from '../src/tools/edtGitWrite';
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

async function repository() {
  for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME']) vi.stubEnv(key, temp);
  const cli = async (...args: string[]) => (await git('git', ['-c', 'core.quotepath=false', ...args],
    { cwd: root, windowsHide: true })).stdout.trimEnd();
  await cli('init', '--template=', '-b', 'main');
  await fs.writeFile(path.join(temp, '.gitconfig'), '[user]\nname = Demo Author\nemail = test@example.invalid\n');
  const write = (file: string, text = 'initial\n') => fs.writeFile(path.join(root, file), text);
  const review = vi.fn<GitWritePolicy['review']>().mockResolvedValue(false);
  const check = vi.fn<GitWritePolicy['check']>();
  const policy: GitWritePolicy = { staged: new Map(), review, check };
  const [tool] = createGitTools();
  const invoke = (args: string[], working_directory = '.') =>
    edtGit({ args, working_directory }, { workspaceRoot: root }, tool, policy);
  const run = (...args: string[]) => invoke(args);
  const index = () => fs.readFile(path.join(root, '.git/index'));
  return { cli, write, run, invoke, index, review, check, policy };
}

it('stages explicit literal paths locally, honors ignores and updates tracked changes without adding other files', async () => {
  const { cli, write, run, invoke, review } = await repository();
  await fs.mkdir(path.join(root, '.kent'));
  await write('.kent/project.json');
  await write('data.1CD');
  await write('.gitignore', '*.tmp\n');
  await write('demo.tmp');
  await write('src/Module [1].bsl');
  await write('src/Module 1.bsl');
  await write('elsewhere.txt');
  expect((await invoke(['add', '--', 'Module [1].bsl'], 'src')).status).toBe('ok');
  expect(await cli('ls-files')).toBe('src/Module [1].bsl');
  await invoke(['add', '.'], 'src');
  expect(await cli('ls-files')).toBe('src/Module 1.bsl\nsrc/Module [1].bsl');
  expect(JSON.parse((await run('add', '-A')).content).exit_code).toBe(0);
  expect(await cli('ls-files')).toBe('.gitignore\nelsewhere.txt\nsrc/Module 1.bsl\nsrc/Module [1].bsl');
  expect(JSON.parse((await run('commit', '-m', 'First')).content).exit_code).toBe(0);
  expect(await cli('log', '-1', '--format=%an <%ae>')).toBe('Demo Author <test@example.invalid>');
  await fs.unlink(path.join(root, 'elsewhere.txt'));
  await write('src/Module 1.bsl', 'new\n');
  await write('untracked.bsl');
  const result = await run('add', '--update');
  expect(JSON.parse(result.content).std_out).toBe("add 'src/Module 1.bsl'\nremove 'elsewhere.txt'\n");
  const message = 'Updated\n\nSecond line';
  expect(JSON.parse((await run('commit', '-m', message)).content).std_out).toContain(message);
  expect(await cli('rev-list', '--count', 'HEAD')).toBe('2');
  expect(await cli('log', '-1', '--format=%B')).toBe(message);
  expect((await cli('status', '--porcelain')).split('\n').sort()).toEqual(['?? .kent/', '?? data.1CD', '?? untracked.bsl']);
  expect(review).not.toHaveBeenCalled();
}, 15000);

it('rejects unsupported flags and paths before changing the working tree, index or branch', async () => {
  const { cli, write, run } = await repository();
  await write('src/file');
  for (const args of [
    ['add'], ['add', '../src'], ['add', ':(top)src'], ['add', '.kent/user'], ['add', '.git/config'], ['add', 'base.1cd'],
    ['add', '-f', 'src'], ['add', '--pathspec-from-file=outside'], ['add', '--', 'C:/outside'],
    ['commit', '-a', '-m', 'x'], ['commit', '-m', 'x', '--amend'], ['commit', '--no-verify', '-m', 'x'],
    ['commit', '-F', 'src/file'], ['commit', '--author', 'other', '-m', 'x'], ['commit', '-m', '  '],
  ]) {
    expect((await run(...args)).status, args.join(' ')).toBe('error');
  }
  expect(await cli('ls-files')).toBe('');
  expect(await cli('branch', '--list')).toBe('');
  expect(await fs.readFile(path.join(root, 'src/file'), 'utf8')).toBe('initial\n');
});

it('requires permission before replacing a partially staged file or committing previous work', async () => {
  const { cli, write, run, review, index } = await repository();
  await write('manual');
  await cli('add', 'manual');
  await write('manual', 'unstaged\n');
  const start = await index();
  expect((await run('add', '.')).status).toBe('rejected');
  expect(review).toHaveBeenCalledWith('add', ['manual']);
  expect(await index()).toEqual(start);
  await write('kent');
  await run('add', 'kent');
  const combined = await index();
  expect((await run('commit', '-m', 'attempt')).status).toBe('rejected');
  expect(review).toHaveBeenLastCalledWith('commit', ['manual']);
  expect(await index()).toEqual(combined);
  expect(await cli('branch', '--list')).toBe('');
  review.mockResolvedValueOnce(true);
  expect((await run('commit', '-m', 'approved')).status).toBe('ok');
  expect(await cli('show', 'HEAD:manual')).toBe('initial');
  expect(await fs.readFile(path.join(root, 'manual'), 'utf8')).toBe('unstaged\n');
});

it('protects changes staged during approval and rechecks write permission after the prompt', async () => {
  const { cli, write, run, review, index, check } = await repository();
  await write('manual');
  await cli('add', 'manual');
  review.mockImplementationOnce(async () => {
    await write('other');
    await cli('add', 'other');
    return true;
  });
  expect((await run('commit', '-m', 'late')).content).toMatch(/индекс Git изменились/);
  const latest = await index();
  review.mockImplementationOnce(async () => {
    check.mockImplementation(() => { throw Error('readonly'); });
    return true;
  });
  expect((await run('commit', '-m', 'late')).content).toContain('readonly');
  expect(await cli('branch', '--list')).toBe('');
  expect(await index()).toEqual(latest);
  expect(await cli('ls-files')).toBe('manual\nother');
  expect((await fs.readdir(path.join(root, '.git'))).filter(f => f === 'index.lock' || f.startsWith('kent-'))).toEqual([]);
});

it('checks every path including private files staged outside Kent and refuses links or a filter', async () => {
  const { cli, write, run, review, check } = await repository();
  await write('src/test');
  await fs.link(path.join(root, 'src/test'), path.join(root, 'src/hardlink'));
  expect((await run('add', '.')).content).toMatch(/ссылок/);
  await fs.unlink(path.join(root, 'src/hardlink'));
  await write('.gitattributes', 'src/* filter=lfs\n');
  expect((await run('add', 'src')).content).toMatch(/фильтр/);
  await fs.unlink(path.join(root, '.gitattributes'));
  await write('.env.local');
  expect((await run('add', '-A')).content).toMatch(/секретами/);
  await fs.unlink(path.join(root, '.env.local'));
  check.mockImplementation(file => {
    if (file?.endsWith('test')) throw Error('read-only');
  });
  expect((await run('add', '.')).content).toMatch(/read-only/);
  expect(await cli('ls-files')).toBe('');
  await write('db.1cd');
  await cli('add', 'db.1cd');
  expect((await run('commit', '-m', 'unsafe')).content).toMatch(/путь/);
  expect(review).not.toHaveBeenCalled();
  expect(await cli('branch', '--list')).toBe('');
});

it('preserves other Git operations, policy hooks, signing and locks', async () => {
  const { cli, write, run, index } = await repository();
  await write('src/file');
  await run('add', '.');
  const start = await index();
  const commit = () => run('commit', '-m', 'test');
  await write('.git/index.lock', 'busy');
  expect((await commit()).content).toMatch(/занят/);
  expect(await fs.readFile(path.join(root, '.git/index.lock'), 'utf8')).toBe('busy');
  await fs.unlink(path.join(root, '.git/index.lock'));
  await write('.git/MERGE_HEAD');
  expect((await commit()).content).toMatch(/операцию Git/);
  await fs.unlink(path.join(root, '.git/MERGE_HEAD'));
  await fs.mkdir(path.join(root, '.git/hooks'));
  await write('.git/hooks/pre-commit', '#!/bin/sh\nexit 1\n');
  expect((await commit()).content).toMatch(/хуки/);
  await fs.unlink(path.join(root, '.git/hooks/pre-commit'));
  await fs.appendFile(path.join(root, '.git/config'), '[commit]\n\tgpgSign\n');
  expect((await commit()).content).toMatch(/подпись/);
  expect(await index()).toEqual(start);
  expect(await cli('branch', '--list')).toBe('');
});

it('reads global ignores, line endings and conditional commit policy without enabling global drivers', async () => {
  const { cli, write, run } = await repository();
  await fs.writeFile(path.join(temp, 'ignored'), 'personal.ini\n');
  await fs.writeFile(path.join(temp, 'rules'), '[core]\nexcludesFile = ~/ignored\nautocrlf = true\n[commit]\ngpgSign = true\n');
  await fs.appendFile(path.join(temp, '.gitconfig'), '[include]\npath = rules\n');
  await write('personal.ini');
  await write('src/Module.bsl', 'test\r\nline\r\n');
  expect((await run('add', '.')).status).toBe('ok');
  expect(await cli('ls-files')).toBe('src/Module.bsl');
  expect(await cli('show', ':src/Module.bsl')).toBe('test\nline');
  expect((await run('commit', '-m', 'test')).content).toMatch(/подпись/);
  expect(await cli('branch', '--list')).toBe('');
});
