import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { digest, parallel, privateFile, relative, safe, slash } from '../project/model';
import type { ToolExecutionContext } from './registry';

const exec = promisify(execFile);
type Command = 'add' | 'commit';
type Reply = (code: number, out: string, err: string) => { status: 'ok' | 'error'; content: string };
type Git = (args: string[], env?: NodeJS.ProcessEnv) => Promise<string>;

export interface GitWritePolicy {
  staged: Map<string, string>;
  check(file?: string): void;
  review(command: Command, files: string[]): Promise<boolean>;
}

async function stat(file: string) {
  return fs.lstat(file).catch(e => {
    if (e.code !== 'ENOENT') throw e;
    return undefined;
  });
}

async function checkRepository(dir: string) {
  if (!(await stat(dir))?.isDirectory() || !(await stat(path.join(dir, 'objects')))?.isDirectory() ||
      await stat(path.join(dir, 'commondir')) || await stat(path.join(dir, 'objects/info/alternates'))) {
    throw Error('Недоступное хранилище Git.');
  }
  for (const part of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_LOG']) {
    if (await stat(path.join(dir, part))) throw Error('Сначала завершите текущую операцию Git в проекте.');
  }
  const head = (await fs.readFile(await safe(dir, 'HEAD'), 'utf8')).trim();
  if (!head.startsWith('ref: refs/heads/')) throw Error('Переключитесь на локальную ветку перед записью в Git.');
  const ref = relative(head.slice(5));
  // update-ref also appends to reflogs. Neither the files nor their parent
  // directories may redirect a write to a different repository.
  for (const target of [ref, 'logs/' + ref, 'logs/HEAD', 'index', 'HEAD', 'config', 'packed-refs']) {
    const file = await safe(dir, target);
    const entry = await stat(file);
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw Error('Недопустимый файл в .git.');
  }
  const objects = await fs.readdir(path.join(dir, 'objects'), { withFileTypes: true });
  if (objects.some(d => d.isSymbolicLink())) throw Error('Ссылки в хранилище Git запрещены.');
  return ref;
}

function addOptions(rest: string[], prefix: string) {
  const args = [...rest];
  const update = args[0] === '-u' || args[0] === '--update';
  const all = args[0] === '-A' || args[0] === '--all';
  if (update || all) args.shift();
  if (args[0] === '--') args.shift();
  else if (args.some(a => a.startsWith('-'))) throw Error('Недопустимый параметр JGit add.');
  if (!args.length && !update && !all) throw Error('Укажите пути для JGit add или явно выберите «add .».');
  const paths = (args.length ? args : ['.']).map(arg => {
    const file = slash(arg).replace(/^\.\//, '').replace(/\/$/, '');
    if (file !== file.trim() || privateFile(file)) throw Error('Недопустимый путь JGit add.');
    return path.posix.join(prefix, relative(file, true));
  });
  return { paths, update };
}

async function checkedFile(tree: string, file: string, policy: GitWritePolicy) {
  if (relative(file) !== file || privateFile(file) || file.includes('\ufffd')) throw Error('Запрещённый путь JGit.');
  if (/^(?:\.env(?:\..+)?|\.git-credentials|id_(?:rsa|ed25519|ecdsa)|.+\.(?:key|p12|pfx|pem))$/i.test(path.basename(file)) &&
      !/^\.env\.(?:example|sample|template)$/i.test(path.basename(file))) {
    throw Error('В списке есть файл с возможными секретами. Выберите исходники явно и проверьте исключения Git.');
  }
  const full = await safe(tree, file);
  const entry = await stat(full);
  if (entry && (!entry.isFile() || entry.nlink !== 1)) throw Error('JGit разрешает только обычные файлы без ссылок.');
  policy.check(full);
}

// Unlike the model-facing Git output this list must never be truncated.
// The old/new object ids and modes distinguish a partially staged user edit
// from the exact version previously added by this turn.
async function staged(git: Git) {
  const raw = await git(['diff', '--cached', '--raw', '--no-abbrev', '-z', '--no-renames', '--no-ext-diff', '--no-textconv',
    '--ignore-submodules=none', '--']);
  const parts = raw.split('\0');
  const result = new Map<string, string>();
  for (let i = 0; i < parts.length - 1; i += 2) {
    if (!/^:(?:100644|100755|000000) (?:100644|100755|000000) [0-9a-f]+ [0-9a-f]+ [AMD]$/.test(parts[i]) ||
        !parts[i + 1] || parts[i + 1].includes('\ufffd')) {
      throw Error('В индексе Git есть конфликт, ссылка, подмодуль или неподдерживаемый путь.');
    }
    result.set(parts[i + 1], parts[i]);
  }
  return result;
}

// JGitAdd groups added, changed and removed files, iterating Java HashSets.
function addResult(entries: Map<string, string>, paths: string[], update: boolean) {
  const explicit = !paths.includes('.');
  const lines: string[] = [];
  for (const type of update ? ['M', 'D'] : ['A', 'M', 'D']) {
    const matches = [...entries].filter(([file, change]) => change.endsWith(type) &&
      (!explicit || paths.some(p => file === p || file.startsWith(p + '/')))).map(([file]) => file);
    let capacity = 16;
    while (matches.length > capacity * .75) capacity *= 2;
    const bucket = (file: string) => {
      let hash = 0;
      for (let i = 0; i < file.length; ++i) hash = (31 * hash + file.charCodeAt(i)) | 0;
      return (hash ^ (hash >>> 16)) & (capacity - 1);
    };
    matches.sort((a, b) => explicit && !update ? paths.indexOf(a) - paths.indexOf(b) : bucket(a) - bucket(b));
    for (const file of matches) lines.push((type === 'D' ? 'remove' : 'add') + " '" + file + "'\n");
  }
  return lines.join('') || 'nothing to stage\n';
}

async function settings(git: Git, env: NodeJS.ProcessEnv) {
  // Only "git config" reads the user's Git settings, including conditional
  // identities. Repository includes and drivers are rejected by readEnvironment.
  const config = { ...env };
  delete config.GIT_CONFIG_GLOBAL;
  delete config.GIT_CONFIG_NOSYSTEM;
  delete config.GIT_CONFIG_COUNT;
  const values = await git(['config', '--null', '--includes', '--get-regexp',
    '^(user\\.(name|email)|core\\.(hookspath|excludesfile|autocrlf|eol|safecrlf)|commit\\.gpgsign)$'], config).catch(e => {
    if (e.code !== 1) throw e;
    return '';
  });
  return new Map<string, string>(values.split('\0').filter(Boolean).map(row => {
    const pos = row.indexOf('\n');
    return pos === -1 ? [row, 'true'] : [row.slice(0, pos), row.slice(pos + 1)];
  }));
}

function applyAddSettings(fields: Map<string, string>, env: NodeJS.ProcessEnv) {
  for (const key of ['core.excludesfile', 'core.autocrlf', 'core.eol', 'core.safecrlf']) {
    if (!fields.has(key)) continue;
    const i = Number(env.GIT_CONFIG_COUNT);
    env['GIT_CONFIG_KEY_' + i] = key;
    env['GIT_CONFIG_VALUE_' + i] = fields.get(key);
    env.GIT_CONFIG_COUNT = String(i + 1);
  }
}

async function commitIdentity(fields: Map<string, string>, env: NodeJS.ProcessEnv, dir: string) {
  const name = fields.get('user.name'), email = fields.get('user.email');
  if (!name?.trim() || !email?.trim() || /[\r\n<>]/.test(name + email)) {
    throw Error('Задайте user.name и user.email в настройках Git для проекта или пользователя.');
  }
  const signed = fields.get('commit.gpgsign');
  if (signed !== undefined && !/^(0|off|false|no)$/i.test(signed)) throw Error('В Git настроена подпись коммитов. Выполните коммит в VS Code.');
  if (fields.has('core.hookspath') || (await stat(path.join(dir, 'hooks')))?.isSymbolicLink() ||
      (await fs.readdir(path.join(dir, 'hooks')).catch(e => {
        if (e.code !== 'ENOENT') throw e;
        return [] as string[];
      })).some(file => /^(pre-commit|prepare-commit-msg|commit-msg|post-commit|reference-transaction)$/i.test(file))) {
    throw Error('В проекте настроены хуки Git. Выполните коммит в VS Code, чтобы сохранить проверки проекта.');
  }
  Object.assign(env, { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email });
}

async function gitExecutable(root: string) {
  // On Windows spawning a bare "git" can select a git.exe in the checkout.
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, process.platform === 'win32' ? 'git.exe' : 'git');
    const real = await fs.realpath(file).catch(() => '');
    if (!real) continue;
    const rel = path.relative(root, real);
    if (path.isAbsolute(rel) || rel.startsWith('..' + path.sep)) return real;
  }
  throw Error('Установите Git в PATH вне рабочей области.');
}

async function prepareAdd(git: Git, tree: string, temp: string, options: ReturnType<typeof addOptions>,
  exclusions: string[], policy: GitWritePolicy) {
  const { paths, update } = options;
  const missing: string[] = [];
  for (const file of paths) await safe(tree, file);
  const raw = await git(['-c', 'status.branch=false', '-c', 'status.showStash=false',
    'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all',
    '--ignore-submodules=all', '--', ...paths.map(p => p === '.' ? '.' : ':(literal)' + p), ...exclusions]);
  const entries = raw.split('\0').filter(Boolean);
  const files: string[] = [];
  for (const item of entries) {
    const name = item.slice(3);
    if (item.startsWith('??') ? !update : item[1] !== ' ') files.push(name);
  }
  for (const file of paths) {
    if (!(await stat(path.join(tree, file))) && !entries.some(row => row.slice(3) === file || row.slice(3).startsWith(file + '/'))) {
      missing.push("fatal: pathspec '" + file + "' did not match any files\n");
    }
  }
  if (missing.length) return missing.join('');
  if (!files.length) return;
  await parallel([...files], async file => checkedFile(tree, file, policy));
  // A clean filter (including LFS) would either run a program or turn a
  // pointer into a full binary. Neither is appropriate for automatic staging.
  for (let start = 0; start < files.length; start += 64) {
    const attrs = await git(['check-attr', '-z', 'filter', '--', ...files.slice(start, start + 64)]);
    if (attrs.split('\0').some((v, i) => i % 3 === 2 && v !== 'unspecified' && v !== 'unset')) {
      throw Error('Для файлов настроен фильтр Git. Подготовьте их в VS Code.');
    }
  }
  const list = path.join(temp, 'paths');
  await fs.writeFile(list, files.map(f => ':(literal)' + f + '\0').join(''), { flag: 'wx' });
  policy.check();
  await git(['add', '--pathspec-from-file=' + list, '--pathspec-file-nul']);
}

interface WriteRequest {
  base: NodeJS.ProcessEnv & { GIT_DIR: string; GIT_WORK_TREE: string };
  ctx: ToolExecutionContext;
  exclusions: string[];
  reply: Reply;
  policy: GitWritePolicy;
  cwd: string;
}

// Work on a private index. Never hold the user's index lock during a prompt.
// Install only a validated index, or advance the checked branch to the exact
// reviewed tree with an expected old object id. Never modify working files.
export async function writeGit(cmd: Command, args: string[], { base, ctx, exclusions, reply, policy, cwd }: WriteRequest) {
  const dir = base.GIT_DIR, tree = base.GIT_WORK_TREE;
  const options = cmd === 'add' ? addOptions(args, slash(path.relative(tree, cwd))) : undefined;
  if (cmd === 'commit') {
    if (!args.length) return reply(1, '', 'fatal: no commit message specified\n');
    if (args.length === 1 && args[0] === '-m') return reply(1, '', "error: switch `m' requires a value\n");
    if (args.length !== 2 || args[0] !== '-m' || !args[1].trim() || args[1].includes('\0')) {
      throw Error('JGit поддерживает commit -m «сообщение» для подготовленных изменений. Сначала выполните add.');
    }
  }
  const ref = await checkRepository(dir);
  const config = path.join(dir, 'config');
  const originalConfig = await fs.readFile(config);
  const exe = await gitExecutable(ctx.workspaceRoot!);
  const index = path.join(dir, 'index');
  const readIndex = async () => await stat(index) ? fs.readFile(index) : Buffer.alloc(0);
  const original = await readIndex();
  const temp = await fs.mkdtemp(path.join(dir, 'kent-'));
  const tempId = await fs.lstat(temp, { bigint: true });
  const isTemp = async () => {
    const current = await fs.lstat(temp, { bigint: true }).catch(() => undefined);
    return current?.isDirectory() && current.ino === tempId.ino && current.dev === tempId.dev;
  };
  const copy = path.join(temp, 'index');
  const env: NodeJS.ProcessEnv = { ...base, GIT_INDEX_FILE: copy, GIT_NO_REPLACE_OBJECTS: '1' };
  const git: Git = async (args, override) => {
    ctx.signal?.throwIfAborted();
    const result = await exec(exe, ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0', '-c', 'core.splitIndex=false',
      ...args], { cwd: tree, env: override ?? env, windowsHide: true, timeout: 20_000, maxBuffer: 8 * 1024 * 1024, signal: ctx.signal });
    return result.stdout;
  };
  const tip = () => git(['rev-parse', '--verify', '--quiet', ref]).then(s => s.trim(), e => {
    if (e.code !== 1) throw e;
    return '';
  });
  try {
    if (original.length) await fs.writeFile(copy, original, { flag: 'wx' });
    if (options) applyAddSettings(await settings(git, env), env);
    const head = await tip();
    const before = await staged(git);
    if (options) {
      const error = await prepareAdd(git, tree, temp, options, exclusions, policy);
      if (error) return reply(1, '', error);
    } else if (!before.size) return reply(1, '', 'No changes');
    const after = options ? await staged(git) : before;
    const changed = [...new Set([...after.keys(), ...before.keys()])].filter(f => after.get(f) !== before.get(f));
    const files = options ? changed : [...before.keys()];
    await parallel([...files], async file => checkedFile(tree, file, policy));
    const existing = files.filter(f => before.has(f) && before.get(f) !== policy.staged.get(path.join(tree, f)));
    if (existing.length) {
      const snapshot = digest(await fs.readFile(copy));
      if (!await policy.review(cmd, existing)) {
        return { status: 'rejected' as const, content: 'Отменено. Ранее подготовленные изменения сохранены.' };
      }
      ctx.signal?.throwIfAborted();
      policy.check();
      await safe(ctx.workspaceRoot!, path.relative(ctx.workspaceRoot!, tree) || '.');
      if (!await isTemp() || await checkRepository(dir) !== ref || (await stat(copy))?.isSymbolicLink() ||
          !(await fs.readFile(config)).equals(originalConfig) || digest(await fs.readFile(copy)) !== snapshot) {
        throw Error('Настройки или индекс Git изменились во время подтверждения.');
      }
      await parallel([...files], async file => checkedFile(tree, file, policy));
    }
    if (!options) await commitIdentity(await settings(git, env), env, dir);
    const lock = await fs.open(index + '.lock', 'wx').catch(e => {
      if (e.code === 'EEXIST') throw Error('Индекс Git занят. Дождитесь завершения другой операции.');
      throw e;
    });
    let installed = false;
    try {
      if (await checkRepository(dir) !== ref || await tip() !== head || !(await readIndex()).equals(original)) {
        throw Error('Ветка или индекс Git изменились. Заново проверьте статус проекта.');
      }
      for (const file of files) policy.check(path.join(tree, file));
      policy.check();
      ctx.signal?.throwIfAborted();
      if (options) {
        if (changed.length) {
          await lock.writeFile(await fs.readFile(copy));
          await lock.close();
          policy.check();
          ctx.signal?.throwIfAborted();
          await fs.rename(index + '.lock', index);
          installed = true;
          for (const file of changed) {
            const key = path.join(tree, file);
            if (after.has(file)) policy.staged.set(key, after.get(file)!);
            else policy.staged.delete(key);
          }
        }
        // A pre-existing index can also contain entries hidden by the
        // workspace exclusions. Do not echo them in a broad add receipt.
        for (const file of after.keys()) {
          try { relative(file); } catch { after.delete(file); }
          if (privateFile(file)) after.delete(file);
        }
        return reply(0, addResult(after, options.paths, options.update), '');
      }
      const treeId = (await git(['write-tree'])).trim();
      const id = (await git(['-c', 'commit.gpgSign=false', 'commit-tree', treeId, ...head ? ['-p', head] : [], '-m', args[1]])).trim();
      policy.check();
      await git(['update-ref', '--no-deref', '-m', 'commit: ' + args[1].split(/\r?\n/)[0], ref, id, head || '0'.repeat(id.length)]);
      for (const file of files) policy.staged.delete(path.join(tree, file));
      return reply(0, '[' + ref.slice('refs/heads/'.length) + ' ' + id.slice(0, 7) + '] ' + args[1] + '\n', '');
    } finally {
      await lock.close();
      if (!installed) await fs.unlink(index + '.lock');
    }
  } finally {
    if (await isTemp()) await fs.rm(temp, { recursive: true, force: true });
  }
}
