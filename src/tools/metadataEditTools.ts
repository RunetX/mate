import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  MetadataMutationOperation,
  planMetadataMutation,
} from '../context/metadataMutator';
import { EditToolsDeps } from './editTools';
import { RegisteredTool } from './registry';

const ALLOWED_OPERATIONS = new Set<MetadataMutationOperation>([
  'add_attribute',
  'add_tabular_section',
  'add_tabular_section_attribute',
  'add_enum_value',
  'add_register_field',
  'add_module',
]);

export function createMetadataEditTools(deps: EditToolsDeps): RegisteredTool[] {
  const editMetadataTool: RegisteredTool = {
    readOnly: false,
    selfConfirming: true,
    definition: {
      name: '1c_edit_metadata',
      description:
        'Валидируемая мутация метаданных 1С (формат EDT .mdo и Конфигуратор .xml) с генерацией UUID, проверкой дубликатов/баланса XML, предпросмотром в vscode.diff и поддержкой отката. Операции: add_attribute, add_tabular_section, add_tabular_section_attribute, add_enum_value, add_register_field, add_module.',
      parameters: {
        type: 'object',
        properties: {
          operation: {
            type: 'string',
            enum: [
              'add_attribute',
              'add_tabular_section',
              'add_tabular_section_attribute',
              'add_enum_value',
              'add_register_field',
              'add_module',
            ],
            description: 'Тип операции изменения метаданных',
          },
          object_name: {
            type: 'string',
            description: 'Имя объекта метаданных, например "Справочник.Номенклатура" или "Documents.ЗаказПокупателя"',
          },
          name: {
            type: 'string',
            description: 'Имя нового элемента (реквизита, ТЧ, значения перечисления, поля регистра или файла модуля, например ObjectModule.bsl)',
          },
          synonym: {
            type: 'string',
            description: 'Синоним (опционально; по умолчанию генерируется из имени)',
          },
          comment: {
            type: 'string',
            description: 'Комментарий к элементу (опционально)',
          },
          value_type: {
            type: 'string',
            description: 'Тип значения 1С (String, Number, Boolean, Date, CatalogRef.Имя и др., по умолчанию String)',
          },
          length: {
            type: 'integer',
            description: 'Длина строки или разрядность числа (опционально)',
          },
          precision: {
            type: 'integer',
            description: 'Точность (знаков после запятой) для типа Number (опционально)',
          },
          tabular_section: {
            type: 'string',
            description: 'Имя табличной части (обязательно для add_tabular_section_attribute)',
          },
          field_kind: {
            type: 'string',
            enum: ['dimension', 'resource'],
            description: 'Вид поля регистра для add_register_field (dimension или resource)',
          },
          module_content: {
            type: 'string',
            description: 'Начальный код BSL для add_module (опционально)',
          },
        },
        required: ['operation', 'object_name', 'name'],
      },
    },
    execute: async (args, ctx) => {
      if (!ctx.workspaceRoot) {
        return { status: 'error', content: 'Рабочее пространство не открыто.' };
      }

      const op = String(args.operation ?? '') as MetadataMutationOperation;
      if (!ALLOWED_OPERATIONS.has(op)) {
        return {
          status: 'error',
          content: `Неизвестная операция "${op}". Доступны: ${[...ALLOWED_OPERATIONS].join(', ')}.`,
        };
      }

      const plan = await planMetadataMutation(ctx.workspaceRoot, {
        operation: op,
        objectName: String(args.object_name ?? ''),
        name: String(args.name ?? ''),
        synonym: typeof args.synonym === 'string' ? args.synonym : undefined,
        comment: typeof args.comment === 'string' ? args.comment : undefined,
        valueType: typeof args.value_type === 'string' ? args.value_type : undefined,
        length: args.length !== undefined ? Number(args.length) : undefined,
        precision: args.precision !== undefined ? Number(args.precision) : undefined,
        tabularSection: typeof args.tabular_section === 'string' ? args.tabular_section : undefined,
        fieldKind: args.field_kind === 'resource' ? 'resource' : 'dimension',
        moduleContent: typeof args.module_content === 'string' ? args.module_content : undefined,
      });

      deps.readOnlyGuard.assertWritable(ctx.workspaceRoot, plan.targetFullPath);
      if (plan.existedBefore) {
        const check = deps.fileTracker.checkNotModifiedExternally(
          plan.targetFullPath,
          plan.originalContent,
        );
        if (!check.ok) {
          return { status: 'error', content: check.reason };
        }
      }

      const targetUri = vscode.Uri.file(plan.targetFullPath);
      if (!ctx.autoApprove) {
        const approved = await deps.diffPreview.previewAndConfirm({
          targetUri,
          originalContent: plan.originalContent,
          proposedContent: plan.proposedContent,
          title: `Кент — ${plan.summary} (${plan.targetRelativePath})`,
          applyLabel: plan.existedBefore ? 'Применить изменение метаданных' : 'Создать модуль',
        });

        if (!approved) {
          return {
            status: 'rejected',
            content: `Пользователь отклонил изменение метаданных: ${plan.summary}.`,
          };
        }
      }

      if (ctx.validateWrite) {
        deps.readOnlyGuard.assertWritable(ctx.workspaceRoot, plan.targetFullPath);
        await ctx.validateWrite(plan.targetFullPath, plan.existedBefore ? plan.originalContent : undefined);
        if (plan.existedBefore && await fs.readFile(plan.targetFullPath, 'utf8') !== plan.originalContent) {
          throw new Error('Файл изменён с момента подготовки правки.');
        }
        ctx.signal?.throwIfAborted();
      }
      await fs.mkdir(path.dirname(plan.targetFullPath), { recursive: true });
      await fs.writeFile(plan.targetFullPath, plan.proposedContent, ctx.validateWrite && !plan.existedBefore ? { flag: 'wx' } : 'utf8');

      const rbEntry = deps.rollbackStack.push({
        fullPath: plan.targetFullPath,
        relativePath: plan.targetRelativePath,
        operation: plan.existedBefore ? 'edit' : 'create',
        description: plan.summary,
        existedBefore: plan.existedBefore,
        previousContent: plan.existedBefore ? plan.originalContent : undefined,
        newContent: plan.proposedContent,
      });
      await deps.fileTracker.recordWrite(plan.targetFullPath, plan.proposedContent);

      const doc = await vscode.workspace.openTextDocument(targetUri);
      await vscode.window.showTextDocument(doc, { preview: false });

      return {
        status: 'ok',
        content: `Выполнено: ${plan.summary} (${plan.targetRelativePath}${plan.uuid ? `, uuid: ${plan.uuid}` : ''}).`,
        meta: {
          filePath: plan.targetRelativePath,
          startLine: 1,
          rollbackId: rbEntry.id,
          hasDiff: true,
        },
      };
    },
  };

  return [editMetadataTool];
}
