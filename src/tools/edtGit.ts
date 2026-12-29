import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ToolContent } from '../api/types';
import { privateFile, relative, slash } from '../project/model';
import { edtPath } from './edtWorkspace';
import { writeGit, type GitWritePolicy } from './edtGitWrite';
import { type GitToolContext, isGitArgsReadOnly, truncateGitOutput, validateGitArgs } from './gitTools';
import type { RegisteredTool, ToolExecutionContext } from './registry';

type GitResponse = { exit_code: number; std_out?: string; std_err: string };
type Args = Record<string, unknown>;

// The browser's permission classifier (index.43aaebaf, module kuzBw) has
// its own subcommand list. Passing this check never grants execution.
const webCommands = new Set([
  'blame', 'describe', 'diff', 'fetch', 'grep', 'log', 'ls-files', 'ls-remote', 'reflog', 'rev-parse',
  'shortlog', 'show', 'show-branch', 'status', 'add', 'checkout', 'clone', 'commit', 'init', 'mv', 'switch',
  'apply', 'cherry-pick', 'merge', 'pull', 'push', 'rebase', 'revert', 'reset', 'clean', 'rm', 'restore',
  'config', 'branch', 'stash', 'tag', 'remote',
]);

export function getEdtGitDecision(raw: string, ru: boolean): 'ask' | { denial: string } | undefined {
  let args: unknown;
  try { args = JSON.parse(raw)?.args; } catch { return 'ask'; }
  const command = Array.isArray(args) && typeof args[0] === 'string' ? args[0].trim() : '';
  if (!command) return 'ask';
  if (webCommands.has(command)) return;
  return { denial: ru
    ? 'Инструмент "JGit" не поддерживает команду "' + command + '": её нет среди поддерживаемых git-команд, поэтому подтверждение не запрашивалось — такой вызов всё равно завершился бы ошибкой. Используй одну из команд, перечисленных в разделе Supported Commands описания инструмента JGit. Команд "help", "--help" и "-h" у инструмента нет.'
    : 'The "JGit" tool does not support the command "' + command + '": it is not among the supported git commands, so no confirmation was requested — the call would have failed anyway. Use one of the commands listed under Supported Commands in the JGit tool description. The tool has no "help", "--help" or "-h" command.' };
}

function reply(code: number, stdout: string | undefined, stderr: string) {
  const data: GitResponse = { exit_code: code, std_out: stdout === undefined ? undefined : truncateGitOutput(stdout),
    std_err: truncateGitOutput(stderr) };
  // In JGitMcpTool.call a command failure is a successful tool call. Only
  // dispatch failures (such as an absent command) omit std_out and set error.
  return { status: stdout === undefined ? 'error' as const : 'ok' as const, content: JSON.stringify(data, null, 2) };
}

// Porcelain v2 uses NUL delimiters and fixed fields, so file names containing
// spaces, tabs and newlines need no parsing or unquoting.
function statusText(raw: string) {
  const records = raw.split('\0');
  const header = (name: string) => records.find(s => s.startsWith('# branch.' + name + ' '))?.slice(10 + name.length);
  const branch = header('head');
  const upstream = header('upstream');
  const [ahead, behind] = (header('ab') ?? '').split(' ').map(n => Math.abs(Number(n)));
  let text = 'On branch ' + (branch === '(detached)' ? header('oid') : branch) + '\n';
  if (upstream && Number.isFinite(behind)) {
    const ref = 'refs/remotes/' + upstream;
    if (!ahead && !behind) text += "Your branch is up to date with '" + ref + "'.\n";
    else if (ahead && behind) text += "Your branch and '" + ref + "' have diverged,\nand have " +
      ahead + ' and ' + behind + ' different commits each, respectively.\n';
    else text += "Your branch is " + (ahead ? 'ahead of' : 'behind') + " '" + ref + "' by " + (ahead || behind) + ' commit(s).\n';
  }
  const added: string[] = [], staged: string[] = [], removed: string[] = [];
  const other: string[] = [], modified: string[] = [], missing: string[] = [], conflicts: string[] = [];
  for (const item of records) {
    if (item.startsWith('? ')) other.push('  ' + item.slice(2));
    if (item.startsWith('u ')) conflicts.push('  ' + item.slice(2, 4) + ' ' + item.split(' ').slice(10).join(' '));
    if (!item.startsWith('1 ')) continue;
    const file = item.split(' ').slice(8).join(' ');
    if (item[2] === 'A') added.push('  new file:   ' + file);
    if (item[2] === 'M' || item[2] === 'T') staged.push('  modified:   ' + file);
    if (item[2] === 'D') removed.push('  deleted:    ' + file);
    if (item[3] === 'M' || item[3] === 'T') modified.push('  modified:   ' + file);
    if (item[3] === 'D') missing.push('  deleted:    ' + file);
  }
  const pending = [...added, ...staged, ...removed];
  const changes = [...modified, ...missing];
  if (!pending.length && !other.length && !changes.length && !conflicts.length) return text + '\nnothing to commit, working tree clean\n';
  if (conflicts.length) text += '\nUnmerged paths:\n' + conflicts.join('\n') + '\n';
  if (pending.length) text += '\nChanges to be committed:\n' + pending.join('\n') + '\n';
  if (other.length) text += '\nUntracked files:\n' + other.join('\n') + '\n';
  if (changes.length) text += '\nChanges not staged for commit:\n' + changes.join('\n') + '\n';
  if (!pending.length) text += '\nno changes added to commit (use "git add" and/or "git commit -a")\n';
  return text;
}

// A Git pathspec can override the working directory and the interpretation
// of globs. Only emit our own magic, including exclusions for broad queries.
const exclusions = ['.git', '.kent', '.vscode', 'node_modules'].flatMap(name => [name, name + '/**'])
  .concat('*.1cd', '*.1cd.kent-journal')
  .map(name => ':(top,exclude,glob,icase)**/' + name);

function projectPathspec(raw: string) {
  const file = slash(raw);
  if (file === '.') return file;
  relative(file.replace(/[?*]/g, '_'));
  if (file !== file.trim() || privateFile(file)) throw Error('Недопустимый путь JGit.');
  return file;
}

function revision(value: string) {
  return /^[\w][\w./-]*(?:[~^]\d*)*$/.test(value) && !value.includes('..') && !value.includes('//');
}

function diffCommand(cmd: 'diff' | 'show', args: string[], paths: string[]) {
  const flags = [cmd, '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=all'];
  const refs: string[] = [];
  for (const arg of args) {
    if (/^(?:-p|-U\d{1,4}|--(?:stat|numstat|shortstat|summary|name-only|name-status|patch|no-patch|unified=\d{1,4}|no-renames|ignore-all-space|ignore-space-change|ignore-blank-lines))$/.test(arg) ||
        (cmd === 'diff' && /^(--cached|--staged)$/.test(arg)) ||
        (cmd === 'show' && /^(--oneline|--pretty=(short|medium|full|fuller|oneline))$/.test(arg))) {
      flags.push(arg);
    } else {
      // Force commit parsing before "--". Bare blobs could otherwise
      // bypass the path exclusions in both show and diff.
      const range = cmd === 'diff' ? arg.split(/(\.{2,3})/) : [arg];
      if (range.length > 3 || !revision(range[0]) || (range.length === 3 && !revision(range[2]))) {
        throw Error('Недопустимые аргументы JGit ' + cmd + '.');
      }
      refs.push(range[0] + '^{commit}' + (range.length === 3 ? range[1] + range[2] + '^{commit}' : ''));
    }
  }
  if (refs.length > (cmd === 'diff' ? 2 : 1)) throw Error('Слишком много ревизий JGit.');
  return [...flags, ...refs, '--', ...paths, ...exclusions];
}

// Translate only supported read options. Never forward arbitrary Git flags
// from JGit to native options that open files, start pagers or write output.
function readCommand(cmd: string, args: string[]) {
  const unsupported = () => { throw Error('Недопустимые аргументы JGit ' + cmd + '.'); };
  const separator = args.indexOf('--');
  const paths = separator < 0 ? [] : args.slice(separator + 1).map(projectPathspec);
  if (separator >= 0) {
    if (!['grep', 'log', 'ls-files', 'diff', 'show', 'blame'].includes(cmd)) unsupported();
    args = args.slice(0, separator);
  }
  switch (cmd) {
    case 'status':
      // The installed handler always returns its long status, even with --short.
      return ['status', '--porcelain=v2', '-z', '--branch', '--no-renames', '--untracked-files=all',
        '--ignore-submodules=all', '--', ...exclusions];
    case 'diff':
    case 'show':
      return diffCommand(cmd, args, paths);
    case 'branch':
      if (args.some(a => !/^(-[arlv]|-vv|--(all|remotes|list|verbose|show-current|merged|no-merged|contains))$/.test(a))) unsupported();
      return [cmd, ...args];
    case 'tag':
      if (args.some(a => !/^(-l|--list|-n\d*)$/.test(a))) unsupported();
      return [cmd, ...args];
    case 'describe':
    case 'show-branch':
      if (args.some(a => !revision(a) && !/^(--all|--tags|--always|--long|--contains|--list|--remotes)$/.test(a))) unsupported();
      return [cmd, ...args];
    case 'shortlog':
      if (args.some(a => !/^(-[sne]+|--(summary|numbered|email|all))$/.test(a))) unsupported();
      // Without an explicit revision Git reads stdin on an empty repository.
      return [cmd, ...args, 'HEAD'];
    case 'remote':
      if (args.length) unsupported();
      return [cmd];
    case 'stash':
      if (args.length !== 1 || args[0] !== 'list') unsupported();
      return [cmd, 'list'];
    case 'reflog':
      if (args.length && (args[0] !== 'show' || args.length > 2 || (args.length === 2 && !revision(args[1])))) unsupported();
      return [cmd, 'show', ...args.slice(1)];
    case 'blame': {
      const file = paths.length ? paths[0] : projectPathspec(args.pop() ?? '');
      if (paths.length > 1 || /[*?]/.test(file) || args.some(a => !revision(a) && !/^(-[lew]|--(line-porcelain|porcelain))$/.test(a))) unsupported();
      return [cmd, '--no-textconv', ...args, '--', file];
    }
    case 'ls-files':
      if (args.some(a => !/^(-[dmos]|--(cached|deleted|modified|others|stage))$/.test(a))) unsupported();
      if (args.includes('-s') || args.includes('--stage')) return ['ls-files', '--full-name', '--stage', '--abbrev=7', '--', ...paths, ...exclusions];
      return ['ls-files', '--full-name', ...args, ...(args.includes('-o') || args.includes('--others') ? ['--exclude-standard'] : []), '--', ...paths, ...exclusions];
    case 'rev-parse':
      if (args.some(a => !revision(a) && !/^--(abbrev-ref|verify|show-toplevel|is-inside-work-tree|short(=\d+)?)$/.test(a))) unsupported();
      return ['rev-parse', ...args];
    case 'grep': {
      const flags = ['grep', '--full-name', '--no-color', '--no-textconv', '-I', '-E'];
      let lines = true;
      const words: string[] = [];
      for (const arg of args) {
        if (arg === '-h' || arg === '--no-line-number') lines = false;
        else if (arg === '-n' || arg === '--line-number') lines = true;
        else if (/^(-[ilw]|--(ignore-case|files-with-matches|count|word-regexp))$/.test(arg)) flags.push(arg);
        else if (arg.startsWith('-')) unsupported();
        else words.push(arg);
      }
      if (!words.length) return [];
      flags.push(lines ? '-n' : '--no-line-number');
      return [...flags, '-e', ...words.slice(0, 2), '--', ...words.slice(2).map(projectPathspec), ...paths, ...exclusions];
    }
    case 'log': {
      const flags = ['log', '--no-color', '--no-ext-diff', '--no-textconv', '--abbrev=7', '-n10'];
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (/^(--(author|grep|since|until)|-n)$/.test(arg) && i + 1 < args.length) {
          const value = args[++i];
          if (arg === '-n' && !/^\d+$/.test(value)) unsupported();
          flags.push(arg + (arg === '-n' ? '' : '=') + value);
        } else if (/^(--(oneline|reverse|all|patch)|--(author|grep|since|until)=.*|-p|-n\d+)$/.test(arg)) flags.push(arg);
        else unsupported();
      }
      if (!args.includes('--oneline')) flags.push('--date=format-local:%Y-%m-%d %H:%M:%S', '--format=commit %H%nAuthor: %an <%ae>%nDate:   %cd%n%n    %B');
      return paths.length || flags.includes('-p') || flags.includes('--patch') ? [...flags, '--', ...paths, ...exclusions] : flags;
    }
    default: throw Error('Команда JGit ' + cmd + ' недоступна в пределах проекта.');
  }
}

function gitEnvironment(workTree: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const empty = process.platform === 'win32' ? 'NUL' : '/dev/null';
  return {
    ...env, LC_ALL: 'C', GIT_DIR: path.join(workTree, '.git'), GIT_WORK_TREE: workTree, GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_COUNT: '4',
    GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: empty,
    GIT_CONFIG_KEY_2: 'log.showSignature', GIT_CONFIG_VALUE_2: 'false',
    GIT_CONFIG_KEY_3: 'submodule.recurse', GIT_CONFIG_VALUE_3: 'false',
    GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
  };
}

// Stop discovery at the selected root, including when the selected folder
// itself is nested inside another checkout. Don't follow linked worktrees,
// common dirs or shared object stores into a different repository.
async function readEnvironment(root: string, cwd: string, init: boolean) {
  const stat = async (file: string) => fs.lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  let workTree = cwd;
  while (true) {
    const dir = path.join(workTree, '.git');
    const entry = await stat(dir);
    if (init) {
      if (entry) throw Error('Повторная инициализация .git запрещена.');
      return gitEnvironment(cwd);
    }
    if (entry) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw Error('Недоступный каталог .git.');
      for (const part of ['objects', 'objects/info', 'refs', 'HEAD', 'index', 'config']) {
        if ((await stat(path.join(dir, part)))?.isSymbolicLink()) throw Error('Ссылки в .git запрещены.');
      }
      if (await stat(path.join(dir, 'commondir')) || await stat(path.join(dir, 'objects/info/alternates'))) {
        throw Error('Общее хранилище Git недоступно.');
      }
      // Git may invoke clean filters while inspecting working tree files.
      // Do not load extra config files or native drivers from the checkout.
      const config = path.join(dir, 'config');
      if (await stat(path.join(dir, 'config.worktree')) || (await stat(config) &&
          /\[\s*(?:include(?:if)?|filter)\b/i.test(await fs.readFile(config, 'utf8')))) {
        throw Error('Внешние настройки и фильтры Git недоступны.');
      }
      return gitEnvironment(workTree);
    }
    if (!path.relative(root, workTree) || workTree === path.dirname(workTree)) return;
    workTree = path.dirname(workTree);
  }
}

function commandResult(cmd: string, rest: string[], code: number, stdout: string, stderr: string) {
  if (cmd === 'log' && code && /does not have any commits yet/.test(stderr)) {
    return reply(1, '', 'No HEAD exists and no explicit starting revision was specified');
  }
  if (cmd === 'rev-parse') {
    const rev = rest.find(a => !a.startsWith('-'));
    if (!rev && !stdout) return reply(1, '', 'fatal: no revision specified');
    if (code && stderr.trim() === 'fatal: Needed a single revision') return reply(128, '', "fatal: bad revision '" + rev + "'");
    if (code && !rest.includes('--verify') && stderr.includes('unknown revision or path')) return reply(0, stdout, '');
  }
  return reply(code, cmd === 'status' && !code ? statusText(stdout) : stdout, stderr.trimEnd());
}

const noProject = 'No working directory specified and no active project found.';

export async function edtGit(input: Args, ctx: ToolExecutionContext, tool: RegisteredTool, policy?: GitWritePolicy) {
  const root = ctx.workspaceRoot;
  if (!root) {
    const cwd = input.working_directory;
    const command = Array.isArray(input.args) ? input.args[0] : undefined;
    if ((cwd == null || (typeof cwd === 'string' && !cwd.trim())) && command !== 'clone' && command !== 'init') {
      throw Error(noProject);
    }
    throw Error('Нет выбранного проекта.');
  }
  const cwd = input.working_directory ? await edtPath(root, input.working_directory, true) : root;
  const args = input.args;
  if (!args || Array.isArray(args) && !args.length) return reply(1, undefined, 'No Git command specified.');
  if (!Array.isArray(args) || !args.every(a => typeof a === 'string' && a.length)) throw Error('Ожидается массив непустых строк.');
  const [cmd, ...rest] = args;
  try { validateGitArgs([cmd]); }
  catch {
    return reply(1, undefined, "jgit: '" + cmd + "' is not a jgit command. See 'jgit --help'.");
  }
  validateGitArgs(args);
  const working_directory = path.relative(root, cwd);
  // The browser's approval does not authorize arbitrary native Git options,
  // external paths or network access. Init may only create cwd/.git.
  let command: string[];
  if (cmd === 'add' || cmd === 'commit') {
    policy?.check();
    const env = await readEnvironment(root, cwd, false);
    if (!env) return reply(128, '', 'fatal: not a git repository (or any of the parent directories): .git');
    const options: GitToolContext = { ...ctx, gitEnv: env, gitResult: reply, gitWrite: checkProject =>
      writeGit(cmd, rest, {
        base: env, ctx, exclusions, reply, cwd,
        policy: {
          staged: policy?.staged ?? new Map(),
          check(file) { checkProject(); policy?.check(file); },
          review: policy?.review ?? (async () => false),
        },
      }) };
    return tool.execute({ args, working_directory }, options);
  } else if (cmd === 'init') {
    if (rest.length && (rest.length !== 2 || rest[0] !== '-b' || !/^[\w][\w.-]*$/.test(rest[1]))) {
      throw Error('JGit init поддерживает только создание репозитория в выбранном каталоге и параметр -b.');
    }
    command = ['init', '--template=', ...rest];
  } else {
    if (!isGitArgsReadOnly(args)) throw Error('Невозможно безопасно ограничить изменения JGit ' + cmd + ' выбранным проектом.');
    command = readCommand(cmd, rest);
  }
  const gitEnv = await readEnvironment(root, cwd, cmd === 'init');
  if (!gitEnv) return reply(128, '', 'fatal: not a git repository (or any of the parent directories): .git');
  const options: GitToolContext = { ...ctx, gitEnv };
  if (cmd === 'init') policy?.check();
  if (!command.length) return reply(1, '', 'fatal: missing <pattern>');
  if (cmd === 'grep') {
    // JGit prefixes revision hits with the resolved object id, even for HEAD.
    const index = command.indexOf('-e') + 2;
    const rev = command[index];
    if (rev !== '--') {
      if (!revision(rev)) throw Error('Недопустимая ревизия JGit grep.');
      const resolve = ['rev-parse', '--verify', rev + '^{commit}'];
      const id = await tool.execute({ args: resolve, working_directory }, options);
      if (id.status === 'rejected') return id;
      if (id.status !== 'ok' || !/^[a-f0-9]{40,64}$/.test(id.content)) {
        return reply(128, '', "fatal: bad revision '" + rev + "'");
      }
      command[index] = id.content;
    }
  }
  options.gitResult = (code, out, err) => commandResult(cmd, rest, code, out, err);
  return tool.execute({ args: command, working_directory }, options);
}

export function edtGitResult(result: ToolContent, raw: string, durationMs: number, ru: boolean): ToolContent {
  const details: Record<string, unknown> = { auto_call: true, duration_ms: durationMs };
  const output: ToolContent = { ...result, role: 'tool', durationMs, details };
  if (result.status === 'error' && result.content === noProject) {
    details.hide_after = true;
    details.response_markdown = ru ? 'Попробуем другой способ ...' : "Let's try another way ...";
    return output;
  }
  let data: GitResponse;
  try { data = JSON.parse(result.content ?? ''); } catch { return output; }
  if (!data || typeof data.exit_code !== 'number' || typeof data.std_err !== 'string') return output;
  const cmd = JSON.parse(raw.trim() || '{}').args?.[0] ?? '';
  if (result.status === 'error') {
    details.response_markdown = (ru ? 'Ошибка: ' : 'Failed: ') + data.std_err.replace(/[\\\x60*_#[\](){}+.!-]/g, '\\$&');
  } else {
    let md = ru ? 'Команда Git ' + cmd + ' выполнена' : 'Git command ' + cmd + ' executed';
    for (const [label, value] of [[ru ? 'Вывод' : 'Output', data.std_out], [ru ? 'Ошибки' : 'Errors', data.std_err]]) {
      if (value) md += '\n\n' + label + ':\n\x60\x60\x60\n' + value + '\n\x60\x60\x60';
    }
    details.response_markdown = md;
  }
  return output;
}
