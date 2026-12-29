import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { planMetadataMutation, MetadataMutationOperation } from '../context/metadataMutator';
import { find1CEntities, normalize1CKind } from '../context/metadataParser';
import { componentPath } from '../project/active';
import { configurationFolders, xmlConfigurationRoot } from '../project/configuration';
import { describeProject, edtPath, edtSearch, source } from './edtWorkspace';
import { findObjectById, readObject } from './edtObject';
import { edtJson } from './edtJson';
import catalog from './edtCatalog.json';
import help from './edtMetadataHelp.json';
import type { RegisteredTool, ToolExecutionContext } from './registry';

const operations = new Map<string, MetadataMutationOperation>([
  ['addObjectAttribute', 'add_attribute'],
  ['addTabularSection', 'add_tabular_section'],
  ['addTabularSectionAttribute', 'add_tabular_section_attribute'],
  ['addEnumValue', 'add_enum_value'],
  ['addRegisterField', 'add_register_field'],
]);
const identifier = /^[\p{L}_][\p{L}\p{N}_]*$/u;
type Args = Record<string, unknown>;

// The enum order in FindMcpTool errors is also published in the tool schema.
const searchFields = catalog.find(tool => tool.name === '1C_Find')!.parameters.properties;
function searchValues(args: Args, key: 'in' | 'for' | 'scopes') {
  const input = args[key];
  if (input == null) return [];
  if (!Array.isArray(input)) throw Error('Expected an array for ' + key + '.');
  const allowed = /Valid values: ([a-z_, ]+)/.exec(searchFields[key]!.description)![1].trim().split(', ');
  const values = input.flatMap(value => {
    const text = String(value).trim();
    return text.startsWith('[') && text.endsWith(']')
      ? text.slice(1, -1).split(',').map(v => v.trim().replace(/["']/g, '')).filter(Boolean)
      : [String(value)];
  });
  const invalid = values.filter(value => !allowed.includes(value.toLowerCase()));
  if (invalid.length) throw Error('Invalid values for parameter `' + key + '`: ' + invalid.join(', ') +
    '. Valid values: ' + allowed.join(', ') + '.');
  return values.map(value => value.toLowerCase());
}

// A folder containing a loose BSL file is not necessarily an open 1C project.
async function configurationName(root: string) {
  const [project] = await describeProject(root);
  if (!project) return;
  if (project.natures.some(nature => nature.startsWith('com._1c.g5.v8.dt.core.V8'))) return project.name;
  if (await xmlConfigurationRoot(root)) return project.name;
  const files = ['src/Configuration/Configuration.mdo', 'Configuration/Configuration.mdo'];
  for (const file of files) {
    const target = await edtPath(root, file);
    if (await fs.stat(target).then(stat => stat.isFile(), () => false)) return project.name;
  }
}

async function moduleMatches(query: string, args: Args, ctx: ToolExecutionContext, project: string) {
  const { json } = await edtSearch({ search_query: query, regex: false, case_sensitive: args.match_case === true,
    max_count: 3000, file_path_patterns: ['**/*.bsl', '**/*.os'] }, ctx);
  const entries: Args[] = [];
  let path = '', text = '', offset = 0, line = 1;
  for (const hit of json.results) {
    ctx.signal?.throwIfAborted();
    if (path !== hit.path) {
      path = await edtPath(ctx.workspaceRoot!, hit.path);
      const stat = await fs.lstat(path);
      if (!stat.isFile() || stat.nlink > 1) throw Error('Нужен обычный файл проекта без ссылок.');
      text = (await source(path)).text.replace(/^\uFEFF/, '');
      line = 1;
      offset = 0;
    }
    while (line < Number(hit.line_number) && offset < text.length) {
      if (text[offset] === '\r') {
        if (text[offset + 1] === '\n') offset++;
        line++;
      } else if (text[offset] === '\n') line++;
      offset++;
    }
    const column = Number(hit.line_offset);
    entries.push({ path, fragment_offset: column, match_length: hit.length, file_offset: offset + column,
      line_number: line, text_fragment: hit.line_content, type: 'Text file', project_name: project });
  }
  return entries;
}

export async function edtMetadataLookup(name: string, args: Args, ctx: ToolExecutionContext) {
  const root = ctx.workspaceRoot;
  if (!root) throw Error('Нет выбранного проекта.');
  ctx.signal?.throwIfAborted();
  if (name === '1C_GetObject') {
    const id = args.object_id;
    if (id != null && !(typeof id === 'number' && Number.isSafeInteger(id)) &&
        !(typeof id === 'string' && /^-?\d{1,19}$/.test(id) && BigInt.asIntN(64, BigInt(id)) === BigInt(id))) {
      throw Error('Cannot deserialize arguments. Use this example: {\n  "project_name": "MyProject",\n  "object_id": 17239405821723\n}');
    }
    const configuration = await configurationName(root);
    const project = typeof args.project_name === 'string' && args.project_name.trim() ? args.project_name : configuration;
    if (!project) throw Error('Project name is required. No 1C project is open in the workspace.');
    if (id == null) throw Error('Object id is required.');
    if (configuration && project === configuration) {
      const object = await findObjectById(root, project, Number(id), ctx.signal);
      ctx.signal?.throwIfAborted();
      if (object) {
        const prefix = typeof args.project_name === 'string' && args.project_name.trim() ? ''
          : '`project_name` was not given; used the only applicable project "' + project + '".\n';
        return { status: 'ok' as const, content: prefix + edtJson(object) };
      }
    }
    throw Error(`Object not found: ${BigInt(String(id))} in project ${project}.`);
  }
  if (typeof args.search_query !== 'string' || !args.search_query.trim()) throw Error('`search_query` cannot be empty.');
  const explicit = Array.isArray(args.project_names) && args.project_names.find(p => typeof p === 'string' && p.trim());
  const project = explicit || await configurationName(root);
  if (!project) {
    throw Error('At least one project must be specified in `project_names`. No 1C project is open in the workspace.');
  }
  const areas = searchValues(args, 'in');
  searchValues(args, 'for');
  searchValues(args, 'scopes');
  const query = args.search_query.trim();
  const entries = !areas.length || areas.includes('modules') ? await moduleMatches(query, args, ctx, project) : [];
  if (!areas.length || areas.some(area => area !== 'modules')) {
    // Only a top-level hit with a validated descriptor can be opened by numeric id.
    const term = query.replace(/^\*|\*$/g, '');
    const matches = await find1CEntities(root, term, { scope: 'metadata', maxResults: 100 });
    for (const hit of matches) {
      ctx.signal?.throwIfAborted();
      const file = await edtPath(root, hit.relativePath);
      const stat = await fs.lstat(file).catch(() => undefined);
      if (!stat?.isFile() || stat.nlink > 1) continue;
      const value = hit.kind === 'object' ? hit.objectName : hit.itemName;
      const offset = args.match_case === true ? value.indexOf(term) : value.toLowerCase().indexOf(term.toLowerCase());
      if (offset >= 0) {
        const object = hit.kind === 'object' ? await readObject(root, project, hit.relativePath) : undefined;
        entries.push({ ...(object && { top_object_id: object.top_object_id, object_id: object.top_object_id }),
          value_offset: offset, match_length: term.length, property_value: value, type: 'Text in 1C model', project_name: project });
      }
    }
  }
  const start = Math.max(0, Number(args.first_index) || 0);
  const limit = Number(args.max_count) > 0 ? Number(args.max_count) : 16;
  const page = entries.slice(start, start + limit);
  let info = explicit ? '' : '`project_names` was not given; searched the only applicable project "' + project + '".\n';
  if (start + page.length < entries.length) {
    info += `Showing ${page.length} of ${entries.length} matches; pass first_index=${start + page.length} for the next page.\n`;
  }
  return { status: 'ok' as const, content: info + edtJson(page) };
}

function validateMetadata(args: Args, entry: typeof help[number]) {
  const allowed = ['operation', 'verify', ...entry.required_parameters, ...entry.optional_parameters];
  const errors = [];
  for (const key of entry.required_parameters) {
    const value = args[key];
    if (value == null || (typeof value === 'string' && !value.trim())) {
      errors.push('Missing required parameter `' + key + '` for operation `' + entry.operation + '`.');
    }
  }
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) errors.push('Unknown parameter `' + key + '` for operation `' + entry.operation +
      '`. Valid parameters: ' + allowed.join(', ') + '.');
  }
  if (!errors.length) return;
  const corrected = JSON.parse(entry.example);
  for (const key of allowed) if (Object.hasOwn(args, key)) corrected[key] = args[key];
  errors.push('Correct example for operation `' + entry.operation + '`: ' + entry.example);
  errors.push('Example using recognized arguments (replace any example values): ' + JSON.stringify(corrected));
  throw Error(errors.join('\n'));
}

export function readOnlyMetadata(args: Record<string, unknown>) {
  return args.operation === 'help' || args.dry_run === true;
}

export async function edtMetadata(args: Record<string, unknown>, ctx: ToolExecutionContext, tool: RegisteredTool) {
  const root = ctx.workspaceRoot;
  if (!root) throw new Error('Нет выбранного проекта.');
  if (Object.hasOwn(args, 'operations') && (!Array.isArray(args.operations) || !args.operations.length)) {
    throw Error('`operations` must be a non-empty array of operation objects, each holding the arguments of one call, ' +
      'for example {"operations":[{"operation":"addFormAttribute", ...}, {"operation":"addFormField", ...}]}.');
  }
  if (args.operation === 'help') {
    const topic = help.find(entry => entry.operation === args.topic);
    if (topic) return { status: 'ok' as const, content: JSON.stringify(topic, null, 2) };
    return { status: 'ok' as const, content: JSON.stringify({
      operations: [...operations.keys()], dry_run: true, batch: false,
      required: ['project_name', 'object_name', 'name'],
      note: 'Кент проверяет структуру XML. Валидатор EDT недоступен. Для реквизитов и полей укажите type.',
    }) };
  }
  const op = typeof args.operation === 'string' && operations.get(args.operation);
  if (!op) throw new Error('Операция 1C_EditMetadata не поддержана. Доступные операции перечислены в help.');
  validateMetadata(args, help.find(entry => entry.operation === args.operation)!);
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
  for (const base of new Set([...configurationFolders.map(dir => path.join(root, dir)), componentPath(root) ?? root])) {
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
