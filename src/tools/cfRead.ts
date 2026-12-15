import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { isContainer, readActions, ReadAction, Unwrapper } from '../unwrapper/engine';
import { resolveWorkspacePath } from './pathSafety';
import { RegisteredTool } from './registry';

export async function resolveContainer(root: string, file: unknown): Promise<string> {
  if (typeof file !== 'string' || !isContainer(file) || path.isAbsolute(file) || file.includes(':')) {
    throw new Error('Укажите путь к файлу .cf, .cfe или .epf внутри проекта. Для папок используйте list_files, для XML и BSL — read_file.');
  }
  const candidate = resolveWorkspacePath(root, file);
  const [base, actual] = await Promise.all([fs.realpath(root), fs.realpath(candidate)]);
  const relative = path.relative(base, actual);
  if (relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) {
    throw new Error('Ссылка ведёт за пределы рабочего пространства.');
  }
  if (!isContainer(actual) || !(await fs.stat(actual)).isFile()) {
    throw new Error('Требуется файл .cf, .cfe или .epf.');
  }
  return actual;
}

export function createCfReadTool(engine: Unwrapper): RegisteredTool {
  return {
    readOnly: true,
    definition: {
      name: 'cf_read',
      description:
        'Читает двоичные .cf, .cfe и .epf через Развертку без выгрузки на диск. ' +
        'info — сводка, tree — дерево метаданных с записями модулей в квадратных скобках, ' +
        'search — поиск в коде, module — текст модуля, verify — проверка контейнера. ' +
        'Для выгруженных исходников используйте list_files, read_file и search_text.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Путь относительно корня проекта' },
          action: { type: 'string', enum: readActions, default: 'info' },
          query: { type: 'string', description: 'Текст для search' },
          entry: { type: 'string', description: 'Для module укажите идентификатор из tree без скобок' },
          offset: { type: 'integer', minimum: 0, description: 'Смещение для продолжения длинного вывода' },
        },
        required: ['path'],
        additionalProperties: false,
      },
    },
    execute: async (args, ctx) => {
      if (!ctx.workspaceRoot) throw new Error('Откройте папку проекта.');
      const action = (args.action ?? 'info') as ReadAction;
      if (!readActions.includes(action)) throw new Error('Разрешены только операции чтения Развертки.');
      const file = await resolveContainer(ctx.workspaceRoot, args.path);
      const value = action === 'module' ? args.entry : args.query;
      const offset = args.offset ?? 0;
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
        throw new Error('Смещение должно быть целым неотрицательным числом.');
      }
      const content = await engine.read(file, action, typeof value === 'string' ? value : undefined, {
        signal: ctx.signal,
        timeoutMs: 19_000,
        limit: 32_000,
        offset,
      });
      return { status: 'ok', content };
    },
  };
}
