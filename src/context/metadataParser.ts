import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { componentPath } from '../project/active';
import { inspect1CWorkspace, Project1CType } from './workspaceContext';

export interface MetadataAttributeInfo {
  name: string;
  synonym?: string;
  types: string[];
}

export interface MetadataTabularSectionInfo {
  name: string;
  synonym?: string;
  attributes: MetadataAttributeInfo[];
}

export interface MetadataModuleRef {
  name: string;
  relativePath: string;
}

export interface MetadataObjectDetails {
  kind: string;
  name: string;
  synonym?: string;
  comment?: string;
  format: Project1CType;
  relativePath: string;
  flags: Record<string, boolean>;
  attributes: MetadataAttributeInfo[];
  tabularSections: MetadataTabularSectionInfo[];
  dimensions: MetadataAttributeInfo[];
  resources: MetadataAttributeInfo[];
  enumValues: Array<{ name: string; synonym?: string }>;
  forms: string[];
  templates: string[];
  commands: string[];
  modules: MetadataModuleRef[];
}

export interface Find1CMatch {
  kind: 'object' | 'attribute' | 'tabular_section' | 'dimension' | 'resource' | 'enum_value' | 'method';
  objectName: string;
  itemName: string;
  relativePath: string;
  line?: number;
  detail?: string;
}

const KIND_ALIASES: Record<string, string> = {
  commonmodules: 'CommonModules',
  commonmodule: 'CommonModules',
  общиемодули: 'CommonModules',
  общиймодуль: 'CommonModules',
  catalogs: 'Catalogs',
  catalog: 'Catalogs',
  справочники: 'Catalogs',
  справочник: 'Catalogs',
  documents: 'Documents',
  document: 'Documents',
  документы: 'Documents',
  документ: 'Documents',
  documentjournals: 'DocumentJournals',
  documentjournal: 'DocumentJournals',
  журналыдокументов: 'DocumentJournals',
  журналдокументов: 'DocumentJournals',
  enums: 'Enums',
  enum: 'Enums',
  перечисления: 'Enums',
  перечисление: 'Enums',
  reports: 'Reports',
  report: 'Reports',
  отчеты: 'Reports',
  отчет: 'Reports',
  dataprocessors: 'DataProcessors',
  dataprocessor: 'DataProcessors',
  обработки: 'DataProcessors',
  обработка: 'DataProcessors',
  informationregisters: 'InformationRegisters',
  informationregister: 'InformationRegisters',
  регистрысведений: 'InformationRegisters',
  регистрсведений: 'InformationRegisters',
  accumulationregisters: 'AccumulationRegisters',
  accumulationregister: 'AccumulationRegisters',
  регистрынакопления: 'AccumulationRegisters',
  регистрнакопления: 'AccumulationRegisters',
  accountingregisters: 'AccountingRegisters',
  accountingregister: 'AccountingRegisters',
  регистрыбухгалтерии: 'AccountingRegisters',
  регистрбухгалтерии: 'AccountingRegisters',
  calculationregisters: 'CalculationRegisters',
  calculationregister: 'CalculationRegisters',
  регистрырасчета: 'CalculationRegisters',
  регистррасчета: 'CalculationRegisters',
  businessprocesses: 'BusinessProcesses',
  businessprocess: 'BusinessProcesses',
  бизнеспроцессы: 'BusinessProcesses',
  бизнеспроцесс: 'BusinessProcesses',
  tasks: 'Tasks',
  task: 'Tasks',
  задачи: 'Tasks',
  задача: 'Tasks',
  exchangeplans: 'ExchangePlans',
  exchangeplan: 'ExchangePlans',
  планыобмена: 'ExchangePlans',
  планобмена: 'ExchangePlans',
  constants: 'Constants',
  constant: 'Constants',
  константы: 'Constants',
  константа: 'Constants',
  subsystems: 'Subsystems',
  subsystem: 'Subsystems',
  подсистемы: 'Subsystems',
  подсистема: 'Subsystems',
  roles: 'Roles',
  role: 'Roles',
  роли: 'Roles',
  роль: 'Roles',
  httpservices: 'HTTPServices',
  httpservice: 'HTTPServices',
  httpсервисы: 'HTTPServices',
  httpсервис: 'HTTPServices',
  webservices: 'WebServices',
  webservice: 'WebServices',
  webсервисы: 'WebServices',
  webсервис: 'WebServices',
  scheduledjobs: 'ScheduledJobs',
  scheduledjob: 'ScheduledJobs',
  регламентныезадания: 'ScheduledJobs',
  регламентноезадание: 'ScheduledJobs',
  eventsubscriptions: 'EventSubscriptions',
  eventsubscription: 'EventSubscriptions',
  подпискинасобытия: 'EventSubscriptions',
  подписканасобытия: 'EventSubscriptions',
  commonforms: 'CommonForms',
  commonform: 'CommonForms',
  общиеформы: 'CommonForms',
  общаяформа: 'CommonForms',
  commoncommands: 'CommonCommands',
  commoncommand: 'CommonCommands',
  общиекоманды: 'CommonCommands',
  общаякоманда: 'CommonCommands',
  definedtypes: 'DefinedTypes',
  definedtype: 'DefinedTypes',
  определяемыетипы: 'DefinedTypes',
  определяемыйтип: 'DefinedTypes',
  sessionparameters: 'SessionParameters',
  sessionparameter: 'SessionParameters',
  параметрысеанса: 'SessionParameters',
  параметрсеанса: 'SessionParameters',
  functionaloptions: 'FunctionalOptions',
  functionaloption: 'FunctionalOptions',
  функциональныеопции: 'FunctionalOptions',
  функциональнаяопция: 'FunctionalOptions',
  chartsofcharacteristictypes: 'ChartsOfCharacteristicTypes',
  chartofcharacteristictypes: 'ChartsOfCharacteristicTypes',
  планывидовхарактеристик: 'ChartsOfCharacteristicTypes',
  планвидовхарактеристик: 'ChartsOfCharacteristicTypes',
  chartsofaccounts: 'ChartsOfAccounts',
  chartofaccounts: 'ChartsOfAccounts',
  планысчетов: 'ChartsOfAccounts',
  плансчетов: 'ChartsOfAccounts',
  chartsofcalculationtypes: 'ChartsOfCalculationTypes',
  chartofcalculationtypes: 'ChartsOfCalculationTypes',
  планывидоврасчета: 'ChartsOfCalculationTypes',
  планвидоврасчета: 'ChartsOfCalculationTypes',
};

export function normalize1CKind(rawKind: string): string | undefined {
  return KIND_ALIASES[rawKind.trim().toLowerCase()];
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function resolveMetadataRoot(
  workspaceRoot: string,
): Promise<{ type: Project1CType; searchRoot: string }> {
  const active = componentPath(workspaceRoot);
  if (active && await fileExists(path.join(active, 'Configuration.xml'))) {
    return {type:'configurator',searchRoot:active};
  }
  const candidates: Array<{ check: string; type: Project1CType; root: string }> = [
    {
      check: path.join(workspaceRoot, 'src', 'Configuration', 'Configuration.mdo'),
      type: 'edt',
      root: path.join(workspaceRoot, 'src'),
    },
    {
      check: path.join(workspaceRoot, 'Configuration', 'Configuration.mdo'),
      type: 'edt',
      root: workspaceRoot,
    },
    {
      check: path.join(workspaceRoot, 'Configuration.xml'),
      type: 'configurator',
      root: workspaceRoot,
    },
    {
      check: path.join(workspaceRoot, 'src', 'cf', 'Configuration.xml'),
      type: 'configurator',
      root: path.join(workspaceRoot, 'src', 'cf'),
    },
  ];
  for (const c of candidates) {
    if (await fileExists(c.check)) {
      return { type: c.type, searchRoot: c.root };
    }
  }
  const summary = await inspect1CWorkspace(workspaceRoot, 1);
  return { type: summary.type, searchRoot: workspaceRoot };
}

function extractFirstTag(xml: string, tagName: string): string | undefined {
  const re = new RegExp(`<${tagName}\\b[^>]*>([^<]+)</${tagName}>`, 'i');
  const m = xml.match(re);
  return m?.[1]?.trim();
}

function extractSynonym(xml: string): string | undefined {
  // EDT: <synonym><key>ru</key><value>Номенклатура</value></synonym>
  const edtMatch = xml.match(
    /<synonym\b[^>]*>[\s\S]*?<value[^>]*>([^<]+)<\/value>[\s\S]*?<\/synonym>/i,
  );
  if (edtMatch?.[1]) {
    return edtMatch[1].trim();
  }
  // Configurator XML: <Synonym><v8:item><v8:lang>ru</v8:lang><v8:content>Номенклатура</v8:content></v8:item></Synonym>
  const cfMatch = xml.match(
    /<Synonym\b[^>]*>[\s\S]*?<[^>]*content[^>]*>([^<]+)<\/[^>]*content>[\s\S]*?<\/Synonym>/i,
  );
  return cfMatch?.[1]?.trim();
}

function extractTypes(blockXml: string): string[] {
  const types: string[] = [];
  // EDT: <types>String</types> or <types>CatalogRef.Организации</types>
  for (const m of blockXml.matchAll(/<types\b[^>]*>([^<]+)<\/types>/gi)) {
    const val = m[1].trim();
    if (val && !types.includes(val)) {
      types.push(val);
    }
  }
  // Configurator: <v8:Type>xs:string</v8:Type> or <v8:Type>cfg:CatalogRef.Организации</v8:Type>
  for (const m of blockXml.matchAll(/<(?:[a-z0-9_]+:)?Type\b[^>]*>([^<]+)<\/(?:[a-z0-9_]+:)?Type>/gi)) {
    const val = m[1].trim();
    if (val && !types.includes(val)) {
      types.push(val);
    }
  }
  return types;
}

function extractBlocks(xml: string, tagName: string): string[] {
  const results: string[] = [];
  const openRe = new RegExp(`<${tagName}\\b[^>]*>`, 'gi');
  const closeTag = `</${tagName}>`;
  const closeTagLower = closeTag.toLowerCase();
  const xmlLower = xml.toLowerCase();

  let match: RegExpExecArray | null;
  let searchFrom = 0;
  while ((match = openRe.exec(xml)) !== null) {
    if (match.index < searchFrom) {
      continue;
    }
    if (match[0].endsWith('/>')) {
      continue;
    }
    // Find matching closing tag accounting for nesting of the same tag name
    let depth = 1;
    let pos = match.index + match[0].length;
    const tagLower = `<${tagName.toLowerCase()}`;
    while (depth > 0 && pos < xml.length) {
      const nextOpen = xmlLower.indexOf(tagLower, pos);
      const nextClose = xmlLower.indexOf(closeTagLower, pos);
      if (nextClose === -1) {
        break;
      }
      if (nextOpen !== -1 && nextOpen < nextClose) {
        const afterOpenChar = xmlLower[nextOpen + tagLower.length];
        if (afterOpenChar === '>' || afterOpenChar === ' ' || afterOpenChar === '\t' || afterOpenChar === '\r' || afterOpenChar === '\n') {
          const gt = xmlLower.indexOf('>', nextOpen);
          if (gt !== -1 && xmlLower[gt - 1] !== '/') {
            depth++;
          }
          pos = gt !== -1 ? gt + 1 : nextOpen + tagLower.length;
          continue;
        }
        pos = nextOpen + tagLower.length;
        continue;
      }
      depth--;
      pos = nextClose + closeTagLower.length;
    }
    if (depth === 0) {
      results.push(xml.slice(match.index, pos));
      searchFrom = pos;
      openRe.lastIndex = pos;
    }
  }
  return results;
}

function parseAttributeList(blocks: string[]): MetadataAttributeInfo[] {
  const list: MetadataAttributeInfo[] = [];
  for (const block of blocks) {
    const name = extractFirstTag(block, 'name') ?? extractFirstTag(block, 'Name');
    if (!name) {
      continue;
    }
    list.push({
      name,
      synonym: extractSynonym(block),
      types: extractTypes(block),
    });
  }
  return list;
}

async function discoverObjectModules(
  objectDir: string,
  workspaceRoot: string,
): Promise<{ modules: MetadataModuleRef[]; forms: string[]; templates: string[] }> {
  const modules: MetadataModuleRef[] = [];
  const forms = new Set<string>();
  const templates = new Set<string>();

  const scan = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) {
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'Forms') {
          try {
            const formDirs = await fs.readdir(full, { withFileTypes: true });
            for (const f of formDirs) {
              if (f.isDirectory()) {
                forms.add(f.name);
              } else if (f.name.endsWith('.xml')) {
                forms.add(f.name.slice(0, -4));
              }
            }
          } catch {
            // ignore
          }
        } else if (entry.name === 'Templates') {
          try {
            const tplDirs = await fs.readdir(full, { withFileTypes: true });
            for (const t of tplDirs) {
              if (t.isDirectory()) {
                templates.add(t.name);
              } else if (t.name.endsWith('.xml')) {
                templates.add(t.name.slice(0, -4));
              }
            }
          } catch {
            // ignore
          }
        }
        await scan(full, depth + 1);
      } else if (entry.name.toLowerCase().endsWith('.bsl')) {
        const rel = path.relative(workspaceRoot, full).replace(/\\/g, '/');
        const label = path.relative(objectDir, full).replace(/\\/g, '/');
        modules.push({ name: label, relativePath: rel });
      }
    }
  };

  await scan(objectDir, 0);
  modules.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  return {
    modules,
    forms: [...forms].sort((a, b) => a.localeCompare(b, 'ru')),
    templates: [...templates].sort((a, b) => a.localeCompare(b, 'ru')),
  };
}

/**
 * Parses a single 1C metadata object (.mdo or Configurator XML) into a structured DTO.
 */
export function parseMetadataXml(
  xml: string,
  meta: { kind: string; name: string; format: Project1CType; relativePath: string },
): MetadataObjectDetails {
  const isEdt = meta.format === 'edt';

  // Extract tabular sections first and remove them from a copy so their nested attributes don't pollute top-level attributes
  const tsTag = isEdt ? 'tabularSections' : 'TabularSection';
  const attrTag = isEdt ? 'attributes' : 'Attribute';
  const dimTag = isEdt ? 'dimensions' : 'Dimension';
  const resTag = isEdt ? 'resources' : 'Resource';
  const enumTag = isEdt ? 'enumValues' : 'EnumValue';
  const cmdTag = isEdt ? 'commands' : 'Command';

  const tsBlocks = extractBlocks(xml, tsTag);
  let xmlWithoutTs = xml;
  const tabularSections: MetadataTabularSectionInfo[] = [];

  for (const tsBlock of tsBlocks) {
    xmlWithoutTs = xmlWithoutTs.replace(tsBlock, '');
    const tsName = extractFirstTag(tsBlock, 'name') ?? extractFirstTag(tsBlock, 'Name');
    if (!tsName) {
      continue;
    }
    tabularSections.push({
      name: tsName,
      synonym: extractSynonym(tsBlock),
      attributes: parseAttributeList(extractBlocks(tsBlock, attrTag)),
    });
  }

  const attributes = parseAttributeList(extractBlocks(xmlWithoutTs, attrTag));
  const dimensions = parseAttributeList(extractBlocks(xmlWithoutTs, dimTag));
  const resources = parseAttributeList(extractBlocks(xmlWithoutTs, resTag));

  const enumValues = extractBlocks(xmlWithoutTs, enumTag)
    .map((block) => ({
      name: extractFirstTag(block, 'name') ?? extractFirstTag(block, 'Name') ?? '',
      synonym: extractSynonym(block),
    }))
    .filter((v) => v.name.length > 0);

  const commands = extractBlocks(xmlWithoutTs, cmdTag)
    .map((block) => extractFirstTag(block, 'name') ?? extractFirstTag(block, 'Name') ?? '')
    .filter((c) => c.length > 0);

  // Common flags (especially useful for CommonModules and Documents)
  const flagTags = [
    'global',
    'clientManagedApplication',
    'server',
    'externalConnection',
    'clientOrdinaryApplication',
    'serverCall',
    'privileged',
    'posting',
    'hierarchical',
  ];
  const flags: Record<string, boolean> = {};
  for (const flag of flagTags) {
    const val = extractFirstTag(xmlWithoutTs, flag);
    if (val === 'true' || val === 'false') {
      flags[flag] = val === 'true';
    }
  }

  return {
    kind: meta.kind,
    name: extractFirstTag(xmlWithoutTs, 'name') ?? meta.name,
    synonym: extractSynonym(xmlWithoutTs),
    comment: extractFirstTag(xmlWithoutTs, 'comment'),
    format: meta.format,
    relativePath: meta.relativePath,
    flags,
    attributes,
    tabularSections,
    dimensions,
    resources,
    enumValues,
    forms: [],
    templates: [],
    commands,
    modules: [],
  };
}

/**
 * Loads and parses a 1C metadata object by query like `"Справочник.Номенклатура"`,
 * `"Catalogs.Номенклатура"`, or bare `"Номенклатура"`.
 */
export async function inspect1CObject(
  workspaceRoot: string,
  objectQuery: string,
): Promise<MetadataObjectDetails | undefined> {
  const { type, searchRoot } = await resolveMetadataRoot(workspaceRoot);
  if (type !== 'edt' && type !== 'configurator') {
    return undefined;
  }

  const trimmed = objectQuery.trim();
  if (!trimmed) {
    return undefined;
  }

  let targetKind: string | undefined;
  let targetName = trimmed;
  if (trimmed.includes('.')) {
    const [rawKind, ...rest] = trimmed.split('.');
    targetKind = normalize1CKind(rawKind);
    targetName = rest.join('.');
  }

  const summary = await inspect1CWorkspace(workspaceRoot, 5000);
  const candidateKinds = targetKind ? [targetKind] : Object.keys(summary.metadataKinds);

  let matchedKind: string | undefined;
  let matchedName: string | undefined;
  const targetLower = targetName.toLowerCase();

  for (const kind of candidateKinds) {
    const names = summary.metadataKinds[kind] ?? [];
    const exact = names.find((n) => n.toLowerCase() === targetLower);
    if (exact) {
      matchedKind = kind;
      matchedName = exact;
      break;
    }
  }

  if (!matchedKind || !matchedName) {
    return undefined;
  }

  let metadataFilePath: string;
  let objectDir: string;

  if (type === 'edt') {
    objectDir = path.join(searchRoot, matchedKind, matchedName);
    metadataFilePath = path.join(objectDir, `${matchedName}.mdo`);
  } else {
    metadataFilePath = path.join(searchRoot, matchedKind, `${matchedName}.xml`);
    objectDir = path.join(searchRoot, matchedKind, matchedName);
  }

  let xml = '';
  try {
    xml = await fs.readFile(metadataFilePath, 'utf8');
  } catch {
    return undefined;
  }

  const relPath = path.relative(workspaceRoot, metadataFilePath).replace(/\\/g, '/');
  const details = parseMetadataXml(xml, {
    kind: matchedKind,
    name: matchedName,
    format: type,
    relativePath: relPath,
  });

  if (await fileExists(objectDir)) {
    const discovered = await discoverObjectModules(objectDir, workspaceRoot);
    details.modules = discovered.modules;
    details.forms = discovered.forms;
    details.templates = discovered.templates;
  }

  return details;
}

export function format1CObjectDetails(details: MetadataObjectDetails): string {
  const lines: string[] = [];
  lines.push(`Объект 1С: ${details.kind}.${details.name}`);
  if (details.synonym) {
    lines.push(`Синоним: ${details.synonym}`);
  }
  if (details.comment) {
    lines.push(`Комментарий: ${details.comment}`);
  }
  lines.push(`Файл описания: ${details.relativePath} (${details.format})`);

  const trueFlags = Object.entries(details.flags)
    .filter(([, v]) => v)
    .map(([k]) => k);
  if (trueFlags.length > 0) {
    lines.push(`Флаги: ${trueFlags.join(', ')}`);
  }

  if (details.dimensions.length > 0) {
    lines.push(
      `Измерения (${details.dimensions.length}):`,
      ...details.dimensions.map(
        (d) => `  - ${d.name}${d.types.length ? `: ${d.types.join(' | ')}` : ''}`,
      ),
    );
  }
  if (details.resources.length > 0) {
    lines.push(
      `Ресурсы (${details.resources.length}):`,
      ...details.resources.map(
        (r) => `  - ${r.name}${r.types.length ? `: ${r.types.join(' | ')}` : ''}`,
      ),
    );
  }
  if (details.attributes.length > 0) {
    lines.push(
      `Реквизиты (${details.attributes.length}):`,
      ...details.attributes.map(
        (a) => `  - ${a.name}${a.types.length ? `: ${a.types.join(' | ')}` : ''}`,
      ),
    );
  }
  if (details.tabularSections.length > 0) {
    lines.push(`Табличные части (${details.tabularSections.length}):`);
    for (const ts of details.tabularSections) {
      lines.push(`  - ${ts.name} (${ts.attributes.length} реквизитов):`);
      for (const a of ts.attributes) {
        lines.push(`      * ${a.name}${a.types.length ? `: ${a.types.join(' | ')}` : ''}`);
      }
    }
  }
  if (details.enumValues.length > 0) {
    lines.push(
      `Значения перечисления (${details.enumValues.length}): ${details.enumValues.map((e) => e.name).join(', ')}`,
    );
  }
  if (details.commands.length > 0) {
    lines.push(`Команды: ${details.commands.join(', ')}`);
  }
  if (details.forms.length > 0) {
    lines.push(`Формы: ${details.forms.join(', ')}`);
  }
  if (details.templates.length > 0) {
    lines.push(`Макеты: ${details.templates.join(', ')}`);
  }
  if (details.modules.length > 0) {
    lines.push(
      `Модули (${details.modules.length}):`,
      ...details.modules.map((m) => `  - ${m.relativePath}`),
    );
  }

  return lines.join('\n');
}

const BSL_METHOD_RE =
  /^\s*(Процедура|Функция|Procedure|Function)\s+([А-Яа-яЁёA-Za-z_][А-Яа-яЁёA-Za-z0-9_]*)\s*\(([^)]*)\)\s*(Экспорт|Export)?/i;

/**
 * Searches 1C metadata objects, attributes, tabular sections, and BSL procedure/function declarations
 * (modeled after 1C:EDT's `1C_Find`).
 */
export async function find1CEntities(
  workspaceRoot: string,
  query: string,
  options?: { kindFilter?: string; scope?: 'all' | 'metadata' | 'methods'; maxResults?: number },
): Promise<Find1CMatch[]> {
  const q = query.trim().toLowerCase();
  if (!q) {
    return [];
  }

  const maxResults = Math.max(1, Math.min(100, options?.maxResults ?? 25));
  const scope = options?.scope ?? 'all';
  const kindFilter = options?.kindFilter ? normalize1CKind(options.kindFilter) ?? options.kindFilter : undefined;

  const { type, searchRoot } = await resolveMetadataRoot(workspaceRoot);
  const summary = await inspect1CWorkspace(workspaceRoot, 5000);
  const matches: Find1CMatch[] = [];

  const kinds = kindFilter ? [kindFilter] : Object.keys(summary.metadataKinds);

  if (scope === 'all' || scope === 'metadata') {
    for (const kind of kinds) {
      if (matches.length >= maxResults) {
        break;
      }
      const names = summary.metadataKinds[kind] ?? [];
      for (const name of names) {
        if (matches.length >= maxResults) {
          break;
        }
        const fullObjName = `${kind}.${name}`;
        const metaFile =
          type === 'edt'
            ? path.join(searchRoot, kind, name, `${name}.mdo`)
            : path.join(searchRoot, kind, `${name}.xml`);
        const relPath = path.relative(workspaceRoot, metaFile).replace(/\\/g, '/');

        if (name.toLowerCase().includes(q) || fullObjName.toLowerCase().includes(q)) {
          matches.push({
            kind: 'object',
            objectName: fullObjName,
            itemName: name,
            relativePath: relPath,
          });
        }

        // Deep scan inside XML if we still have budget
        if (matches.length < maxResults) {
          try {
            const xml = await fs.readFile(metaFile, 'utf8');
            if (!xml.toLowerCase().includes(q)) {
              continue;
            }
            const details = parseMetadataXml(xml, {
              kind,
              name,
              format: type,
              relativePath: relPath,
            });
            for (const a of details.attributes) {
              if (matches.length < maxResults && a.name.toLowerCase().includes(q)) {
                matches.push({
                  kind: 'attribute',
                  objectName: fullObjName,
                  itemName: a.name,
                  relativePath: relPath,
                  detail: a.types.join(' | ') || undefined,
                });
              }
            }
            for (const ts of details.tabularSections) {
              if (matches.length < maxResults && ts.name.toLowerCase().includes(q)) {
                matches.push({
                  kind: 'tabular_section',
                  objectName: fullObjName,
                  itemName: ts.name,
                  relativePath: relPath,
                });
              }
              for (const a of ts.attributes) {
                if (matches.length < maxResults && a.name.toLowerCase().includes(q)) {
                  matches.push({
                    kind: 'attribute',
                    objectName: `${fullObjName}.${ts.name}`,
                    itemName: a.name,
                    relativePath: relPath,
                    detail: a.types.join(' | ') || undefined,
                  });
                }
              }
            }
            for (const d of details.dimensions) {
              if (matches.length < maxResults && d.name.toLowerCase().includes(q)) {
                matches.push({
                  kind: 'dimension',
                  objectName: fullObjName,
                  itemName: d.name,
                  relativePath: relPath,
                  detail: d.types.join(' | ') || undefined,
                });
              }
            }
            for (const r of details.resources) {
              if (matches.length < maxResults && r.name.toLowerCase().includes(q)) {
                matches.push({
                  kind: 'resource',
                  objectName: fullObjName,
                  itemName: r.name,
                  relativePath: relPath,
                  detail: r.types.join(' | ') || undefined,
                });
              }
            }
            for (const ev of details.enumValues) {
              if (matches.length < maxResults && ev.name.toLowerCase().includes(q)) {
                matches.push({
                  kind: 'enum_value',
                  objectName: fullObjName,
                  itemName: ev.name,
                  relativePath: relPath,
                });
              }
            }
          } catch {
            // Skip unreadable XML
          }
        }
      }
    }
  }

  if ((scope === 'all' || scope === 'methods') && matches.length < maxResults) {
    let filesScanned = 0;
    const scanBsl = async (dir: string, depth: number): Promise<void> => {
      if (matches.length >= maxResults || filesScanned >= 600 || depth > 7) {
        return;
      }
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (matches.length >= maxResults || filesScanned >= 600) {
          return;
        }
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist') {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await scanBsl(full, depth + 1);
        } else if (
          entry.name.toLowerCase().endsWith('.bsl') ||
          entry.name.toLowerCase().endsWith('.os')
        ) {
          filesScanned++;
          try {
            const content = await fs.readFile(full, 'utf8');
            if (!content.toLowerCase().includes(q)) {
              continue;
            }
            const rel = path.relative(workspaceRoot, full).replace(/\\/g, '/');
            const lines = content.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              const m = lines[i].match(BSL_METHOD_RE);
              if (m && m[2].toLowerCase().includes(q)) {
                matches.push({
                  kind: 'method',
                  objectName: rel,
                  itemName: m[2],
                  relativePath: rel,
                  line: i + 1,
                  detail: lines[i].trim(),
                });
                if (matches.length >= maxResults) {
                  return;
                }
              }
            }
          } catch {
            // Skip unreadable BSL
          }
        }
      }
    };

    const startDir = kindFilter ? path.join(searchRoot, kindFilter) : searchRoot;
    await scanBsl(startDir, 0);
  }

  return matches;
}
