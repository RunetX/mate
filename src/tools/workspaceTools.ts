import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { formatDiagnostics } from '../context/editorContext';
import { formatProject1CSummary, inspect1CWorkspace } from '../context/workspaceContext';
import { isContainer } from '../unwrapper/engine';
import { privateFile } from '../project/model';
import { FileModificationTracker } from './fileTracker';
import { resolveWorkspacePath } from './pathSafety';
import { RegisteredTool } from './registry';

const IGNORED_DIRS = new Set([
  '.git',
  '.kent',
  'node_modules',
  'dist',
  'out',
  '.vscode',
  '.idea',
  'build',
]);

async function walkFiles(
  dir: string,
  root: string,
  maxFiles: number,
  results: string[],
  maxDepth: number,
  currentDepth = 0,
): Promise<void> {
  if (results.length >= maxFiles || currentDepth > maxDepth) {
    return;
  }
  const entries = await fs.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name, 'ru'));

  for (const entry of entries) {
    if (results.length >= maxFiles) {
      return;
    }
    if (IGNORED_DIRS.has(entry.name) || privateFile(entry.name)) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    const relPath = path.relative(root, fullPath).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      results.push(`${relPath}/`);
      await walkFiles(fullPath, root, maxFiles, results, maxDepth, currentDepth + 1);
    } else {
      results.push(relPath);
    }
  }
}

export function createWorkspaceTools(fileTracker?: FileModificationTracker): RegisteredTool[] {
  const readFileTool: RegisteredTool = {
    readOnly: true,
    definition: {
      name: 'read_file',
      description:
        'Читает содержимое файла в текущем рабочем пространстве. Можно указать диапазон строк start_line..end_line (1-based, по умолчанию до 1000 строк, максимум 2000).',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Относительный путь к файлу от корня рабочего пространства',
          },
          start_line: {
            type: 'integer',
            description: 'Начальная строка (1-based, опционально)',
          },
          end_line: {
            type: 'integer',
            description: 'Конечная строка (1-based, включительно, опционально)',
          },
        },
        required: ['path'],
      },
    },
    execute: async (args, ctx) => {
      if (!ctx.workspaceRoot) {
        return { status: 'error', content: 'Рабочее пространство не открыто.' };
      }
      const relPath = String(args.path ?? '');
      const fullPath = resolveWorkspacePath(ctx.workspaceRoot, relPath);
      if (isContainer(fullPath)) {
        return { status: 'error', content: 'Для двоичного контейнера используйте cf_read с тем же path.' };
      }
      const raw = await fs.readFile(fullPath, 'utf8');
      await fileTracker?.recordRead(fullPath, raw);
      const lines = raw.split(/\r?\n/);

      const start = Math.max(1, Number(args.start_line) || 1);
      const requestedEnd = Number(args.end_line) || start + 999;
      const end = Math.min(lines.length, Math.min(requestedEnd, start + 1999));

      const slice = lines
        .slice(start - 1, end)
        .map((line, idx) => `${start + idx}: ${line}`)
        .join('\n');

      const suffix =
        end < lines.length
          ? `\n... (показаны строки ${start}-${end} из ${lines.length})`
          : '';
      return { status: 'ok', content: `Файл: ${relPath}\n${slice}${suffix}` };
    },
  };

  const listFilesTool: RegisteredTool = {
    readOnly: true,
    definition: {
      name: 'list_files',
      description: 'Возвращает список файлов и каталогов в рабочем пространстве (или указанной подпапке).',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Относительный путь каталога (по умолчанию корень проекта)',
          },
          max_depth: {
            type: 'integer',
            description: 'Максимальная глубина обхода (по умолчанию 3)',
          },
        },
      },
    },
    execute: async (args, ctx) => {
      if (!ctx.workspaceRoot) {
        return { status: 'error', content: 'Рабочее пространство не открыто.' };
      }
      const relPath = typeof args.path === 'string' ? args.path : '';
      const targetDir = resolveWorkspacePath(ctx.workspaceRoot, relPath);
      const maxDepth = Math.max(1, Math.min(6, Number(args.max_depth) || 3));
      const items: string[] = [];
      await walkFiles(targetDir, ctx.workspaceRoot, 250, items, maxDepth);
      return {
        status: 'ok',
        content: items.length > 0 ? items.join('\n') : 'Каталог пуст.',
      };
    },
  };

  const searchTextTool: RegisteredTool = {
    readOnly: true,
    definition: {
      name: 'search_text',
      description: 'Ищет подстроку (без учёта регистра) в файлах рабочего пространства (.bsl, .os, .xml, .mdo и др.).',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Искомая строка',
          },
          path: {
            type: 'string',
            description: 'Относительный путь каталога для ограничения поиска (опционально)',
          },
          extension: {
            type: 'string',
            description: 'Фильтр по расширению, например ".bsl" (опционально)',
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
        return { status: 'error', content: 'Пустой поисковый запрос.' };
      }
      const queryLower = query.toLowerCase();
      const relPath = typeof args.path === 'string' ? args.path : '';
      const extFilter = typeof args.extension === 'string' ? args.extension.toLowerCase() : '';
      const startDir = resolveWorkspacePath(ctx.workspaceRoot, relPath);

      const matches: string[] = [];
      const maxMatches = 80;
      const maxFilesScanned = 800;
      let filesScanned = 0;

      const scan = async (dir: string): Promise<void> => {
        if (matches.length >= maxMatches || filesScanned >= maxFilesScanned) {
          return;
        }
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (matches.length >= maxMatches || filesScanned >= maxFilesScanned) {
            return;
          }
          if (IGNORED_DIRS.has(entry.name)) {
            continue;
          }
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            await scan(full);
          } else {
            if (privateFile(full) || isContainer(full) || (extFilter && !entry.name.toLowerCase().endsWith(extFilter))) {
              continue;
            }
            filesScanned += 1;
            try {
              const stat = await fs.stat(full);
              if (stat.size > 512 * 1024) {
                continue;
              }
              const text = await fs.readFile(full, 'utf8');
              if (text.includes('\0')) {
                continue;
              }
              const lines = text.split(/\r?\n/);
              const rel = path.relative(ctx.workspaceRoot!, full).replace(/\\/g, '/');
              for (let i = 0; i < lines.length; i++) {
                if (lines[i].toLowerCase().includes(queryLower)) {
                  matches.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
                  if (matches.length >= maxMatches) {
                    return;
                  }
                }
              }
            } catch {
              // Skip unreadable file
            }
          }
        }
      };

      await scan(startDir);
      return {
        status: 'ok',
        content:
          matches.length > 0
            ? matches.join('\n')
            : `Совпадений для "${query}" не найдено.`,
      };
    },
  };

  const getDiagnosticsTool: RegisteredTool = {
    readOnly: true,
    definition: {
      name: 'get_diagnostics',
      description:
        'Возвращает текущие ошибки и предупреждения редактора VS Code (включая диагностики BSL Language Server).',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Относительный путь конкретного файла (опционально; если не указан — по всему проекту)',
          },
        },
      },
    },
    execute: async (args, ctx) => {
      if (typeof args.path === 'string' && args.path.trim() && ctx.workspaceRoot) {
        const fullPath = resolveWorkspacePath(ctx.workspaceRoot, args.path);
        const uri = vscode.Uri.file(fullPath);
        const diags = vscode.languages.getDiagnostics(uri);
        return {
          status: 'ok',
          content: formatDiagnostics([[uri, diags]]),
        };
      }
      const all = vscode.languages.getDiagnostics();
      return {
        status: 'ok',
        content: formatDiagnostics(all, 60),
      };
    },
  };

  const get1cMetadataTool: RegisteredTool = {
    readOnly: true,
    definition: {
      name: 'get_1c_metadata',
      description:
        'Определяет структуру проекта 1С (EDT *.mdo, выгрузка Конфигуратора *.xml или OneScript) и возвращает список объектов метаданных.',
      parameters: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            description:
              'Опциональный фильтр вида метаданных (например: CommonModules, Catalogs, Documents, InformationRegisters)',
          },
        },
      },
    },
    execute: async (args, ctx) => {
      if (!ctx.workspaceRoot) {
        return { status: 'error', content: 'Рабочее пространство не открыто.' };
      }
      const summary = await inspect1CWorkspace(ctx.workspaceRoot);
      const filterKind = typeof args.kind === 'string' ? args.kind.trim() : undefined;
      return {
        status: 'ok',
        content: formatProject1CSummary(summary, filterKind),
      };
    },
  };

  return [
    readFileTool,
    listFilesTool,
    searchTextTool,
    getDiagnosticsTool,
    get1cMetadataTool,
  ];
}
