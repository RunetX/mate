import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { DiffPreviewManager } from '../editor/diffPreview';
import { resolveWorkspacePath } from './pathSafety';
import { RegisteredTool } from './registry';

export function createEditTools(diffPreview: DiffPreviewManager): RegisteredTool[] {
  const proposeEditTool: RegisteredTool = {
    readOnly: false,
    definition: {
      name: 'propose_edit',
      description:
        'Предлагает создать новый файл или заменить содержимое существующего файла в рабочем пространстве. Пользователю открывается diff для подтверждения.',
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

      const fullPath = resolveWorkspacePath(ctx.workspaceRoot, relPath);
      const targetUri = vscode.Uri.file(fullPath);

      let originalContent = '';
      let fileExists = true;
      try {
        originalContent = await fs.readFile(fullPath, 'utf8');
      } catch {
        fileExists = false;
      }

      const approved = await diffPreview.previewAndConfirm({
        targetUri,
        originalContent,
        proposedContent,
        title: `1С:Напарник — ${description} (${relPath})`,
        applyLabel: fileExists ? 'Применить изменения' : 'Создать файл',
      });

      if (!approved) {
        return {
          status: 'rejected',
          content: `Пользователь отклонил изменения в файле ${relPath}.`,
        };
      }

      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, proposedContent, 'utf8');

      // Open or refresh the modified document in editor
      const doc = await vscode.workspace.openTextDocument(targetUri);
      await vscode.window.showTextDocument(doc, { preview: false });

      return {
        status: 'ok',
        content: fileExists
          ? `Изменения успешно применены к файлу ${relPath}.`
          : `Файл ${relPath} успешно создан.`,
      };
    },
  };

  return [proposeEditTool];
}
