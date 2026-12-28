import * as path from 'node:path';
import { planMetadataMutation, MetadataMutationOperation } from '../context/metadataMutator';
import { normalize1CKind } from '../context/metadataParser';
import { componentPath } from '../project/active';
import { edtPath } from './edtWorkspace';
import type { RegisteredTool, ToolExecutionContext } from './registry';

const operations = new Map<string, MetadataMutationOperation>([
  ['addObjectAttribute', 'add_attribute'],
  ['addTabularSection', 'add_tabular_section'],
  ['addTabularSectionAttribute', 'add_tabular_section_attribute'],
  ['addEnumValue', 'add_enum_value'],
  ['addRegisterField', 'add_register_field'],
]);
const identifier = /^[\p{L}_][\p{L}\p{N}_]*$/u;

export function readOnlyMetadata(args: Record<string, unknown>) {
  return args.operation === 'help' || args.dry_run === true;
}

export async function edtMetadata(args: Record<string, unknown>, ctx: ToolExecutionContext, tool: RegisteredTool) {
  const root = ctx.workspaceRoot;
  if (!root) throw new Error('Нет выбранного проекта.');
  if (args.operation === 'help') {
    return { status: 'ok' as const, content: JSON.stringify({
      operations: [...operations.keys()], dry_run: true, batch: false,
      required: ['project_name', 'object_name', 'name'],
      note: 'Кент проверяет структуру XML. Валидатор EDT недоступен. Для реквизитов и полей укажите type.',
    }) };
  }
  const op = typeof args.operation === 'string' && operations.get(args.operation);
  if (!op) throw new Error('Операция 1C_EditMetadata не поддержана. Доступные операции перечислены в help.');
  const typed = op !== 'add_enum_value' && op !== 'add_tabular_section';
  const fields = new Set(['operation', 'name', 'project_name', 'object_name', 'title', 'dry_run', 'verify']);
  if (typed) for (const key of ['type', 'precision', 'length']) fields.add(key);
  if (op === 'add_register_field') fields.add('field_kind');
  for (const key of Object.keys(args)) {
    if (!fields.has(key)) throw new Error('Неподдержанный параметр операции ' + key);
  }
  if (args.verify !== undefined && args.verify !== false) throw new Error('Нативный валидатор EDT недоступен.');
  if (typeof args.project_name !== 'string' || !args.project_name || typeof args.object_name !== 'string' ||
      typeof args.name !== 'string' || !identifier.test(args.name) ||
      (args.dry_run !== undefined && typeof args.dry_run !== 'boolean') ||
      (args.title !== undefined && typeof args.title !== 'string')) throw new Error('Проверьте проект, объект и параметры изменения.');
  const parts = args.object_name.split('.');
  const kind = normalize1CKind(parts[0]);
  if (typeof kind !== 'string' || parts.length !== (op === 'add_tabular_section_attribute' ? 3 : 2) ||
      !parts.every(s => identifier.test(s))) throw new Error('Укажите полное имя объекта метаданных.');
  if (op === 'add_enum_value' && kind !== 'Enums') throw new Error('Требуется перечисление.');
  if (op === 'add_register_field' && (!kind.endsWith('Registers') ||
      (args.field_kind !== 'dimension' && args.field_kind !== 'resource'))) throw new Error('Укажите вид поля регистра.');
  if (typed && (typeof args.type !== 'string' ||
      !/^(?:String|Number|Boolean|Date|[A-Za-z]+Ref\.[\p{L}_][\p{L}\p{N}_]*)$/u.test(args.type))) throw new Error('Недопустимый тип.');
  const { length, precision } = args;
  if ((length !== undefined && (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 1 ||
      (args.type !== 'String' && args.type !== 'Number'))) ||
      (precision !== undefined && (typeof precision !== 'number' || !Number.isSafeInteger(precision) ||
      args.type !== 'Number' || precision < 0 || precision > Number(length ?? 15)))) throw new Error('Неверные параметры типа.');
  const objectName = parts[0] + '.' + parts[1];
  // Check both formats before the metadata reader opens the selected object.
  for (const base of new Set([root, path.join(root, 'src'), path.join(root, 'src/cf'), componentPath(root) ?? root])) {
    const dir = path.join(base, kind, parts[1]);
    await edtPath(root, dir + '.xml');
    await edtPath(root, path.join(dir, parts[1] + '.mdo'));
  }
  ctx.signal?.throwIfAborted();
  if (args.dry_run === true) {
    const plan = await planMetadataMutation(root, { operation: op, objectName, name: args.name, tabularSection: parts[2],
      synonym: args.title, valueType: args.type as string | undefined, length, precision,
      fieldKind: args.field_kind as 'dimension' | 'resource' | undefined });
    await edtPath(root, plan.targetFullPath);
    return { status: 'ok' as const, content: JSON.stringify({ dry_run: true, path: plan.targetRelativePath, summary: plan.summary }) };
  }
  return tool.execute({ operation: op, object_name: objectName, name: args.name, tabular_section: parts[2],
    synonym: args.title, value_type: args.type, length, precision, field_kind: args.field_kind }, {
    ...ctx, validateWrite: async (file, expected) => {
      await ctx.validateWrite?.(file, expected);
      await edtPath(root, file);
      ctx.signal?.throwIfAborted();
    },
  });
}
