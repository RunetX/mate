import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveWorkspacePath } from './pathSafety';
import { RegisteredTool, ToolExecutionContext } from './registry';
import type { ProjectStateService } from '../project/service';

const execFileAsync = promisify(execFile);

const MAX_OUTPUT_LINES = 500;
const MAX_OUTPUT_CHARS = 32_000;

const PURE_READ_ONLY_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'blame',
  'show',
  'rev-parse',
  'ls-files',
  'grep',
  'describe',
  'shortlog',
  'rev-list',
  'merge-base',
  'cat-file',
  'ls-remote',
  'show-branch',
]);

const ALLOWED_WRITE_SUBCOMMANDS = new Set([
  'add',
  'apply',
  'branch',
  'checkout',
  'cherry-pick',
  'clean',
  'commit',
  'config',
  'fetch',
  'init',
  'merge',
  'mv',
  'pull',
  'push',
  'rebase',
  'reflog',
  'remote',
  'reset',
  'restore',
  'revert',
  'rm',
  'stash',
  'switch',
  'tag',
]);

const FORBIDDEN_FLAGS = new Set([
  '-c',
  '--config-env',
  '--exec-path',
  '--git-dir',
  '--work-tree',
  '--upload-pack',
  '--receive-pack',
  '--ext-diff',
]);

function normalizeGitArgs(rawArgs: unknown): string[] {
  if (!Array.isArray(rawArgs)) {
    throw new Error('Параметр args должен быть массивом строк (например, ["status", "--short"]).');
  }
  const args = rawArgs.map((item) => String(item)).filter((item) => item.length > 0);
  if (args.length === 0) {
    throw new Error('Параметр args не может быть пустым — укажите подкоманду git.');
  }
  return args;
}

/**
 * Validates git CLI arguments against subcommand allowlist and dangerous global flags.
 */
export function validateGitArgs(args: string[]): void {
  if (args.length === 0) {
    throw new Error('Не указана подкоманда git.');
  }
  const subcommand = args[0];
  if (subcommand.startsWith('-')) {
    throw new Error(
      `Первым аргументом должна быть подкоманда git (например, "status", "diff", "log"), а не флаг "${subcommand}".`,
    );
  }
  if (!PURE_READ_ONLY_SUBCOMMANDS.has(subcommand) && !ALLOWED_WRITE_SUBCOMMANDS.has(subcommand)) {
    throw new Error(`Подкоманда git "${subcommand}" не входит в список разрешённых.`);
  }
  for (const arg of args) {
    const flagName = arg.split('=')[0];
    if (FORBIDDEN_FLAGS.has(flagName)) {
      throw new Error(`Флаг "${flagName}" запрещён из соображений безопасности.`);
    }
  }
}

/**
 * Determines whether a validated git command is strictly read-only (safe for auto-approval and `!tool()`).
 */
export function isGitArgsReadOnly(args: string[]): boolean {
  if (args.length === 0) {
    return false;
  }
  const [sub, ...rest] = args;
  if (PURE_READ_ONLY_SUBCOMMANDS.has(sub)) {
    return true;
  }
  if (sub === 'branch') {
    const mutating = new Set([
      '-d',
      '-D',
      '-m',
      '-M',
      '-c',
      '-C',
      '-f',
      '--delete',
      '--move',
      '--copy',
      '--force',
      '--set-upstream-to',
      '--unset-upstream',
      '--edit-description',
    ]);
    if (rest.some((a) => mutating.has(a.split('=')[0]))) {
      return false;
    }
    const readFlags = new Set([
      '-a',
      '--all',
      '-r',
      '--remotes',
      '-l',
      '--list',
      '-v',
      '-vv',
      '--verbose',
      '--show-current',
      '--merged',
      '--no-merged',
      '--contains',
    ]);
    // Read-only if no arguments or all non-flag arguments follow --list/--contains/--merged
    return rest.length === 0 || rest.every((a) => readFlags.has(a.split('=')[0]));
  }
  if (sub === 'tag') {
    if (rest.length === 0) {
      return true;
    }
    return rest.every(
      (a) => a === '-l' || a === '--list' || a.startsWith('-n') || a.startsWith('--sort='),
    );
  }
  if (sub === 'remote') {
    return rest.length === 0 || rest[0] === '-v' || rest[0] === 'show' || rest[0] === 'get-url';
  }
  if (sub === 'config') {
    const readFlags = new Set(['--get', '--get-all', '--list', '-l', '--show-origin']);
    return rest.some((a) => readFlags.has(a));
  }
  if (sub === 'reflog') {
    return rest.length === 0 || rest[0] === 'show';
  }
  if (sub === 'stash') {
    return rest[0] === 'list' || rest[0] === 'show';
  }
  return false;
}

export function truncateGitOutput(text: string): string {
  const lines = text.split(/\r?\n/);
  let clipped = text;
  let truncated = false;
  if (lines.length > MAX_OUTPUT_LINES) {
    clipped = lines.slice(0, MAX_OUTPUT_LINES).join('\n');
    truncated = true;
  }
  if (clipped.length > MAX_OUTPUT_CHARS) {
    clipped = clipped.slice(0, MAX_OUTPUT_CHARS);
    truncated = true;
  }
  if (truncated) {
    return `${clipped}\n... [вывод git усечён до лимита ${MAX_OUTPUT_LINES} строк / ${MAX_OUTPUT_CHARS} символов; уточните путь или диапазон]`;
  }
  return clipped;
}

// Trusted caller options only. Model arguments never populate the context.
export interface GitToolContext extends ToolExecutionContext {
  gitEnv?: NodeJS.ProcessEnv;
  gitResult?: (code: number, stdout: string, stderr: string) => { status: 'ok' | 'error'; content: string };
  /** A checked EDT index transaction, subject to the same project lock and refresh as other writes. */
  gitWrite?: (checkProject: () => void) => ReturnType<RegisteredTool['execute']>;
}

export function createGitTools(current?: (root:string)=>ProjectStateService|undefined): RegisteredTool[] {
  const gitTool: RegisteredTool = {
    readOnly: false,
    isReadOnlyArgs: (args) => {
      try {
        const parsed = normalizeGitArgs(args.args);
        validateGitArgs(parsed);
        return isGitArgsReadOnly(parsed);
      } catch {
        return false;
      }
    },
    definition: {
      name: 'git',
      description:
        'Выполняет одну команду Git в рабочем пространстве (status, diff, log, init, remote, add, commit и др.). Перед изменениями проверь состояние репозитория. Дождись результата вызова перед следующим шагом.',
      parameters: {
        type: 'object',
        properties: {
          args: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Массив аргументов без слова "git". Примеры для проверки, инициализации и просмотра привязок — ["status", "--short"], ["init"], ["remote", "-v"].',
          },
          working_directory: {
            type: 'string',
            description:
              'Относительный путь к подкаталогу репозитория внутри рабочего пространства (опционально; по умолчанию корень проекта)',
          },
        },
        required: ['args'],
      },
    },
    execute: async (rawArgs, ctx: GitToolContext) => {
      if (!ctx.workspaceRoot) {
        return { status: 'error', content: 'Рабочее пространство не открыто.' };
      }

      let gitArgs: string[];
      try {
        gitArgs = normalizeGitArgs(rawArgs.args);
        validateGitArgs(gitArgs);
      } catch (err) {
        return {
          status: 'error',
          content: err instanceof Error ? err.message : String(err),
        };
      }

      const relDir =
        typeof rawArgs.working_directory === 'string' ? rawArgs.working_directory.trim() : '';
      const cwd = relDir ? resolveWorkspacePath(ctx.workspaceRoot, relDir) : ctx.workspaceRoot;
      const project = current?.(ctx.workspaceRoot);
      const writing = !isGitArgsReadOnly(gitArgs);

      try {
        if (project && writing) {
          if (project.busy) throw new Error('Дождитесь завершения операции с базой');
          if (['checkout','switch','restore','reset','revert','merge','rebase','clean','pull','stash','rm','cherry-pick','apply'].includes(gitArgs[0])) {
            const state = await project.refresh(ctx.signal);
            if (state.dirty.length || state.changes.length || state.git?.conflicts ||
                state.interrupted || (state.probe && state.probe.pending !== false)) {
              throw new Error('Сначала согласуйте изменения проекта, базы и Git.');
            }
          }
        }
        if (writing && ctx.gitWrite) return await ctx.gitWrite(() => {
          if (project?.busy) throw Error('Дождитесь завершения операции с базой');
        });
        const fullArgs = ['-c', 'core.quotepath=false', ...gitArgs];
        const { stdout, stderr } = await execFileAsync('git', fullArgs, {
          cwd,
          encoding: 'utf8',
          maxBuffer: 4 * 1024 * 1024,
          timeout: 20_000,
          signal: ctx.signal,
          windowsHide: true,
          ...(ctx.gitEnv && { env: ctx.gitEnv }),
        });
        if (ctx.gitResult) return ctx.gitResult(0, stdout, stderr);

        const combined = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join('\n');
        return {
          status: 'ok',
          content: combined ? truncateGitOutput(combined) : '(пустой вывод git)',
        };
      } catch (err: unknown) {
        const execErr = err as NodeJS.ErrnoException & {
          stdout?: string;
          stderr?: string;
          code?: number | string;
        };
        if (execErr.code === 'ENOENT') {
          return {
            status: 'error',
            content: 'Утилита git не найдена в PATH. Установите Git для работы Git-инструментов.',
          };
        }
        if (ctx.gitResult && typeof execErr.code === 'number' && !ctx.signal?.aborted) {
          return ctx.gitResult(execErr.code, execErr.stdout ?? '', execErr.stderr ?? '');
        }
        const details = [execErr.stderr?.trim(), execErr.stdout?.trim()]
          .filter(Boolean)
          .join('\n');
        return {
          status: 'error',
          content: details || (err instanceof Error ? err.message : String(err)),
        };
      } finally {
        if (project && writing && !project.busy) {
          project.invalidate();
          void project.refresh().catch(() => {});
        }
      }
    },
  };

  return [gitTool];
}
