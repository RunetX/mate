import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { DiffPreviewManager } from '../editor/diffPreview';
import { replaceContent } from './contentReplacer';
import { EditRollbackStack, FileModificationTracker, ReadOnlyPathGuard } from './fileTracker';
import { resolveWorkspacePath } from './pathSafety';
import { RegisteredTool, ToolExecutionContext, ToolExecutionMeta } from './registry';

export interface EditToolsDeps {
  diffPreview: DiffPreviewManager;
  fileTracker: FileModificationTracker;
  rollbackStack: EditRollbackStack;
  readOnlyGuard: ReadOnlyPathGuard;
}

async function applyFullFileWrite(
  deps: EditToolsDeps,
  workspaceRoot: string,
  relPath: string,
  proposedContent: string,
  description: string,
  autoApprove = false,
  validate?: ToolExecutionContext['validateWrite'],
): Promise<{ status: 'ok' | 'rejected' | 'error'; content: string; meta?: ToolExecutionMeta }> {
  const fullPath = resolveWorkspacePath(workspaceRoot, relPath);
  deps.readOnlyGuard.assertWritable(workspaceRoot, fullPath);

  const targetUri = vscode.Uri.file(fullPath);

  let originalContent = '';
  let fileExists = true;
  try {
    originalContent = await fs.readFile(fullPath, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      fileExists = false;
    } else {
      throw err;
    }
  }

  if (fileExists) {
    const check = deps.fileTracker.checkNotModifiedExternally(fullPath, originalContent);
    if (!check.ok) {
      return { status: 'error', content: check.reason };
    }
  }

  // The XML importer requires UTF-8 BOM for BSL modules, including new files.
  // Normalize before the preview so that the approved text, disk and rollback agree.
  const relative = path.relative(workspaceRoot, fullPath).replace(/\\/g, '/');
  if (/(?:^|\/)Ext\/(?:Form\/)?[^/]+\.bsl$/i.test(relative)) {
    proposedContent = '\uFEFF' + proposedContent.replace(/^\uFEFF+/, '').replace(/\r?\n/g, '\r\n');
  } else if (originalContent.startsWith('\uFEFF') && !proposedContent.startsWith('\uFEFF')) {
    proposedContent = '\uFEFF' + proposedContent;
  }

  if (!autoApprove) {
    const approved = await deps.diffPreview.previewAndConfirm({
      targetUri,
      originalContent,
      proposedContent,
      title: `Кент — ${description} (${relPath})`,
      applyLabel: fileExists ? 'Применить изменения' : 'Создать файл',
    });

    if (!approved) {
      return {
        status: 'rejected',
        content: `Пользователь отклонил изменения в файле ${relPath}.`,
      };
    }
  }

  if (validate) {
    deps.readOnlyGuard.assertWritable(workspaceRoot, fullPath);
    await validate(fullPath, fileExists ? originalContent : undefined);
  }
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, proposedContent, validate && !fileExists ? { flag: 'wx' } : 'utf8');

  const rbEntry = deps.rollbackStack.push({
    fullPath,
    relativePath: relPath,
    operation: fileExists ? 'edit' : 'create',
    description,
    existedBefore: fileExists,
    previousContent: fileExists ? originalContent : undefined,
    newContent: proposedContent,
  });
  await deps.fileTracker.recordWrite(fullPath, proposedContent);

  const doc = await vscode.workspace.openTextDocument(targetUri);
  await vscode.window.showTextDocument(doc, { preview: false });

  return {
    status: 'ok',
    content: fileExists
      ? `Изменения успешно применены к файлу ${relPath}.`
      : `Файл ${relPath} успешно создан.`,
    meta: {
      filePath: relPath,
      startLine: 1,
      rollbackId: rbEntry.id,
      hasDiff: true,
    },
  };
}

export function createEditTools(deps: EditToolsDeps): RegisteredTool[] {
  const editFileTool: RegisteredTool = {
    readOnly: false,
    selfConfirming: true,
    definition: {
      name: 'edit_file',
      description:
        'Точечно заменяет фрагмент текста old_text на new_text в существующем файле (с каскадным сопоставлением, сохранением BOM/CRLF и предпросмотром в vscode.diff). Предпочтительный инструмент для редактирования существующих модулей .bsl/.os.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Относительный путь к существующему файлу от корня рабочего пространства',
          },
          old_text: {
            type: 'string',
            description: 'Точный фрагмент текста в файле, который нужно заменить (с достаточным контекстом для однозначности)',
          },
          new_text: {
            type: 'string',
            description: 'Новый текст, который заменит old_text',
          },
          replace_all: {
            type: 'boolean',
            description: 'Заменить все вхождения old_text в файле (по умолчанию false — требуется однозначное совпадение)',
          },
          description: {
            type: 'string',
            description: 'Краткое описание вносимых изменений',
          },
        },
        required: ['path', 'old_text', 'new_text'],
      },
    },
    execute: async (args, ctx) => {
      if (!ctx.workspaceRoot) {
        return { status: 'error', content: 'Рабочее пространство не открыто.' };
      }
      const relPath = String(args.path ?? '');
      const oldText = String(args.old_text ?? '');
      const newText = String(args.new_text ?? '');
      const replaceAll = Boolean(args.replace_all);
      const description =
        typeof args.description === 'string' && args.description.trim()
          ? args.description.trim()
          : `Точечная правка ${relPath}`;

      const fullPath = resolveWorkspacePath(ctx.workspaceRoot, relPath);
      deps.readOnlyGuard.assertWritable(ctx.workspaceRoot, fullPath);

      let originalContent: string;
      try {
        originalContent = await fs.readFile(fullPath, 'utf8');
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return {
            status: 'error',
            content: `Файл "${relPath}" не найден. Для создания нового файла используйте write_file.`,
          };
        }
        throw err;
      }

      const check = deps.fileTracker.checkNotModifiedExternally(fullPath, originalContent);
      if (!check.ok) {
        return { status: 'error', content: check.reason };
      }

      const replaceResult = replaceContent(originalContent, oldText, newText, replaceAll);
      if (!replaceResult.ok) {
        return {
          status: 'error',
          content: replaceResult.error ?? 'Не удалось выполнить замену фрагмента.',
        };
      }

      const targetUri = vscode.Uri.file(fullPath);
      if (!ctx.autoApprove) {
        const approved = await deps.diffPreview.previewAndConfirm({
          targetUri,
          originalContent,
          proposedContent: replaceResult.newContent,
          title: `Кент — ${description} (${relPath})`,
          applyLabel: 'Применить правку',
        });

        if (!approved) {
          return {
            status: 'rejected',
            content: `Пользователь отклонил правку файла ${relPath}.`,
          };
        }
      }

      if (ctx.validateWrite) {
        deps.readOnlyGuard.assertWritable(ctx.workspaceRoot, fullPath);
        await ctx.validateWrite(fullPath, originalContent);
      }
      await fs.writeFile(fullPath, replaceResult.newContent, 'utf8');
      const rbEntry = deps.rollbackStack.push({
        fullPath,
        relativePath: relPath,
        operation: 'edit',
        description,
        existedBefore: true,
        previousContent: originalContent,
        newContent: replaceResult.newContent,
      });
      await deps.fileTracker.recordWrite(fullPath, replaceResult.newContent);

      const doc = await vscode.workspace.openTextDocument(targetUri);
      await vscode.window.showTextDocument(doc, { preview: false });

      const rangeInfo =
        replaceResult.startLine && replaceResult.endLine
          ? ` (строки ${replaceResult.startLine}-${replaceResult.endLine})`
          : '';
      return {
        status: 'ok',
        content: `Правка применена к ${relPath}${rangeInfo}: замен ${replaceResult.replacedCount}, стратегия ${replaceResult.strategy ?? 'simple'}.`,
        meta: {
          filePath: relPath,
          startLine: replaceResult.startLine,
          endLine: replaceResult.endLine,
          rollbackId: rbEntry.id,
          hasDiff: true,
        },
      };
    },
  };

  const writeFileTool: RegisteredTool = {
    readOnly: false,
    selfConfirming: true,
    definition: {
      name: 'write_file',
      description:
        'Создаёт новый файл или полностью перезаписывает существующий файл в рабочем пространстве после предпросмотра в vscode.diff. Для частичных изменений существующих файлов используйте edit_file.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Относительный путь к файлу от корня рабочего пространства',
          },
          content: {
            type: 'string',
            description: 'Полное содержимое файла',
          },
          description: {
            type: 'string',
            description: 'Краткое описание создания или изменения файла',
          },
        },
        required: ['path', 'content'],
      },
    },
    execute: async (args, ctx) => {
      if (!ctx.workspaceRoot) {
        return { status: 'error', content: 'Рабочее пространство не открыто.' };
      }
      const relPath = String(args.path ?? '');
      const proposedContent = String(args.content ?? '');
      const description =
        typeof args.description === 'string' && args.description.trim()
          ? args.description.trim()
          : `Запись файла ${relPath}`;

      return applyFullFileWrite(
        deps,
        ctx.workspaceRoot,
        relPath,
        proposedContent,
        description,
        Boolean(ctx.autoApprove),
        ctx.validateWrite,
      );
    },
  };

  const deleteFileTool: RegisteredTool = {
    readOnly: false,
    selfConfirming: true,
    definition: {
      name: 'delete_file',
      description:
        'Удаляет существующий файл в рабочем пространстве после явного подтверждения пользователя (с возможностью отката через команду отката последней AI-правки).',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Относительный путь к удаляемому файлу',
          },
          description: {
            type: 'string',
            description: 'Причина удаления файла',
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
      const description =
        typeof args.description === 'string' && args.description.trim()
          ? args.description.trim()
          : `Удаление файла ${relPath}`;

      const fullPath = resolveWorkspacePath(ctx.workspaceRoot, relPath);
      deps.readOnlyGuard.assertWritable(ctx.workspaceRoot, fullPath);

      let stat;
      try {
        stat = await fs.stat(fullPath);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return { status: 'error', content: `Файл "${relPath}" не существует.` };
        }
        throw err;
      }

      if (stat.isDirectory()) {
        return {
          status: 'error',
          content: `"${relPath}" является каталогом. Инструмент delete_file удаляет только отдельные файлы.`,
        };
      }

      const previousContent = await fs.readFile(fullPath, 'utf8');
      const check = deps.fileTracker.checkNotModifiedExternally(fullPath, previousContent);
      if (!check.ok) {
        return { status: 'error', content: check.reason };
      }

      if (!ctx.autoApprove) {
        const choice = await vscode.window.showWarningMessage(
          `Кент запрашивает удаление файла "${relPath}" (${description}).`,
          { modal: true },
          'Удалить файл',
        );
        if (choice !== 'Удалить файл') {
          return {
            status: 'rejected',
            content: `Пользователь отклонил удаление файла ${relPath}.`,
          };
        }
      }

      if (ctx.validateWrite) {
        deps.readOnlyGuard.assertWritable(ctx.workspaceRoot, fullPath);
        await ctx.validateWrite(fullPath, previousContent);
      }
      await fs.unlink(fullPath);
      const rbEntry = deps.rollbackStack.push({
        fullPath,
        relativePath: relPath,
        operation: 'delete',
        description,
        existedBefore: true,
        previousContent,
        newContent: '',
      });
      deps.fileTracker.forget(fullPath);

      return {
        status: 'ok',
        content: `Файл ${relPath} удалён (можно восстановить кнопкой «Откатить» в чате или командой отката последней AI-правки).`,
        meta: {
          filePath: relPath,
          rollbackId: rbEntry.id,
          hasDiff: true,
        },
      };
    },
  };

  // Kept for backward compatibility with prompts/sessions expecting propose_edit
  const proposeEditTool: RegisteredTool = {
    readOnly: false,
    selfConfirming: true,
    definition: {
      name: 'propose_edit',
      description:
        'Предлагает создать новый файл или полностью заменить содержимое существующего файла после предпросмотра в vscode.diff (для точечных правок существующих файлов предпочтительнее edit_file).',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Относительный путь к файлу от корня рабочего пространства',
          },
          content: {
            type: 'string',
            description: 'Полное новое содержимое файла',
          },
          description: {
            type: 'string',
            description: 'Краткое описание вносимых изменений',
          },
        },
        required: ['path', 'content'],
      },
    },
    execute: async (args, ctx) => {
      if (!ctx.workspaceRoot) {
        return { status: 'error', content: 'Рабочее пространство не открыто.' };
      }
      const relPath = String(args.path ?? '');
      const proposedContent = String(args.content ?? '');
      const description =
        typeof args.description === 'string' && args.description.trim()
          ? args.description.trim()
          : `Правка файла ${relPath}`;

      return applyFullFileWrite(
        deps,
        ctx.workspaceRoot,
        relPath,
        proposedContent,
        description,
        Boolean(ctx.autoApprove),
        ctx.validateWrite,
      );
    },
  };

  return [editFileTool, writeFileTool, deleteFileTool, proposeEditTool];
}
