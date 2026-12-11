import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  find1CEntities,
  format1CObjectDetails,
  inspect1CObject,
} from '../context/metadataParser';
import { resolveWorkspacePath } from './pathSafety';
import { RegisteredTool } from './registry';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  '.vscode',
  '.idea',
  'build',
]);

function globToRegex(pattern: string): RegExp {
  const norm = pattern.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  let out = '^';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out, 'i');
}

export async function findFilesByGlob(
  workspaceRoot: string,
  pattern: string,
  subPath = '',
  maxFiles = 32,
): Promise<string[]> {
  const startDir = resolveWorkspacePath(workspaceRoot, subPath);
  const regex = globToRegex(pattern);
  const results: string[] = [];
  const cap = Math.max(1, Math.min(200, maxFiles));

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (results.length >= cap || depth > 10) {
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    for (const entry of entries) {
      if (results.length >= cap) {
        return;
      }
      if (IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else {
        const rel = path.relative(workspaceRoot, full).replace(/\\/g, '/');
        if (regex.test(rel) || regex.test(entry.name)) {
          results.push(rel);
        }
      }
    }
  };

  await walk(startDir, 0);
  return results;
}

export function createOneCTools(): RegisteredTool[] {
  const getObjectTool: RegisteredTool = {
    readOnly: true,
    definition: {
      name: '1c_get_object',
      description:
        'Возвращает структурированное описание объекта метаданных 1С (реквизиты, типы, табличные части, измерения/ресурсы регистров, значения перечислений, формы, макеты и пути к модулям .bsl) по формату EDT (.mdo) или Конфигуратора (.xml).',
      parameters: {
        type: 'object',
        properties: {
          object_name: {
            type: 'string',
            description:
              'Имя объекта метаданных, например "Справочник.Номенклатура", "Documents.ЗаказПокупателя" или "ОбщегоНазначения"',
          },
        },
        required: ['object_name'],
      },
    },
    execute: async (args, ctx) => {
      if (!ctx.workspaceRoot) {
        return { status: 'error', content: 'Рабочее пространство не открыто.' };
      }
      const query = String(args.object_name ?? '').trim();
      if (!query) {
        return { status: 'error', content: 'Не указан параметр object_name.' };
      }
      const details = await inspect1CObject(ctx.workspaceRoot, query);
      if (!details) {
        return {
          status: 'ok',
          content: `Объект метаданных "${query}" не найден в рабочем пространстве. Проверьте имя через get_1c_metadata или 1c_find.`,
        };
      }
      return {
        status: 'ok',
        content: format1CObjectDetails(details),
      };
    },
  };

  const findTool: RegisteredTool = {
    readOnly: true,
    definition: {
      name: '1c_find',
      description:
        'Ищет объекты метаданных 1С, реквизиты, табличные части, измерения/ресурсы, значения перечислений и объявления процедур/функций BSL по подстроке имени.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Подстрока для поиска (без учёта регистра)',
          },
          scope: {
            type: 'string',
            enum: ['all', 'metadata', 'methods'],
            description: 'Область поиска: all (по умолчанию), metadata (только метаданные) или methods (только процедуры/функции BSL)',
          },
          kind: {
            type: 'string',
            description:
              'Фильтр по виду метаданных (например, "Справочники", "Documents", "CommonModules") — опционально',
          },
          max_results: {
            type: 'integer',
            description: 'Максимум результатов (по умолчанию 25, максимум 100)',
          },
        },
        required: ['query'],
      },
    },
    execute: async (args, ctx) => {
      if (!ctx.workspaceRoot) {
        return { status: 'error', content: 'Рабочее пространство не открыто.' };
      }
      const query = String(args.query ?? '').trim();
      if (!query) {
        return { status: 'error', content: 'Пустой поисковый запрос query.' };
      }
      const rawScope = String(args.scope ?? 'all');
      const scope =
        rawScope === 'metadata' || rawScope === 'methods' ? rawScope : 'all';
      const kindFilter = typeof args.kind === 'string' && args.kind.trim() ? args.kind.trim() : undefined;
      const maxResults = Number(args.max_results) || 25;

      const matches = await find1CEntities(ctx.workspaceRoot, query, {
        scope,
        kindFilter,
        maxResults,
      });

      if (matches.length === 0) {
        return {
          status: 'ok',
          content: `По запросу "${query}" в метаданных и методах 1С ничего не найдено.`,
        };
      }

      const lines = matches.map((m) => {
        const loc = m.line ? `${m.relativePath}:${m.line}` : m.relativePath;
        const extra = m.detail ? ` — ${m.detail}` : '';
        return `[${m.kind}] ${m.objectName} :: ${m.itemName} (${loc})${extra}`;
      });
      return {
        status: 'ok',
        content: `Найдено ${matches.length}:\n${lines.join('\n')}`,
      };
    },
  };

  const globFilesTool: RegisteredTool = {
    readOnly: true,
    definition: {
      name: 'glob_files',
      description:
        'Ищет файлы в рабочем пространстве по glob-шаблону (например, "**/*.bsl", "src/Documents/**/ObjectModule.bsl"). По умолчанию возвращает до 32 файлов.',
      parameters: {
        type: 'object',
        properties: {
          pattern: {
            type: 'string',
            description: 'Glob-шаблон пути или имени файла',
          },
          path: {
            type: 'string',
            description: 'Подкаталог для ограничения поиска (опционально)',
          },
          max_files: {
            type: 'integer',
            description: 'Максимум возвращаемых файлов (по умолчанию 32, максимум 200)',
          },
        },
        required: ['pattern'],
      },
    },
    execute: async (args, ctx) => {
      if (!ctx.workspaceRoot) {
        return { status: 'error', content: 'Рабочее пространство не открыто.' };
      }
      const pattern = String(args.pattern ?? '').trim();
      if (!pattern) {
        return { status: 'error', content: 'Не указан glob-шаблон pattern.' };
      }
      const subPath = typeof args.path === 'string' ? args.path : '';
      const maxFiles = Number(args.max_files) || 32;
      const found = await findFilesByGlob(ctx.workspaceRoot, pattern, subPath, maxFiles);
      return {
        status: 'ok',
        content:
          found.length > 0
            ? found.join('\n')
            : `Файлы по шаблону "${pattern}" не найдены.`,
      };
    },
  };

  return [getObjectTool, findTool, globFilesTool];
}
