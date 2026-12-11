import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { inspect1CObject, MetadataObjectDetails } from './metadataParser';

export type MetadataMutationOperation =
  | 'add_attribute'
  | 'add_tabular_section'
  | 'add_tabular_section_attribute'
  | 'add_enum_value'
  | 'add_register_field'
  | 'add_module';

export interface MetadataMutationRequest {
  operation: MetadataMutationOperation;
  objectName: string;
  name: string;
  synonym?: string;
  comment?: string;
  /** 1C type string, e.g. "String", "Number", "Boolean", "Date", "CatalogRef.Номенклатура" */
  valueType?: string;
  /** Length for String or Digits for Number */
  length?: number;
  /** Fraction digits for Number */
  precision?: number;
  /** Required for `add_tabular_section_attribute` */
  tabularSection?: string;
  /** Required for `add_register_field` */
  fieldKind?: 'dimension' | 'resource';
  /** Optional initial BSL content for `add_module` */
  moduleContent?: string;
}

export interface MetadataMutationPlan {
  targetFullPath: string;
  targetRelativePath: string;
  existedBefore: boolean;
  originalContent: string;
  proposedContent: string;
  summary: string;
  uuid?: string;
}

const VALID_1C_IDENT_RE = /^[А-Яа-яЁёA-Za-z_][А-Яа-яЁёA-Za-z0-9_]*$/;

const ALLOWED_MODULE_FILES = new Set([
  'ObjectModule.bsl',
  'ManagerModule.bsl',
  'Module.bsl',
  'RecordSetModule.bsl',
  'ValueManagerModule.bsl',
  'CommandModule.bsl',
  'SessionModule.bsl',
  'ManagedApplicationModule.bsl',
  'ExternalConnectionModule.bsl',
]);

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function splitCamelSynonym(name: string): string {
  return name.replace(/([а-яёa-z])([А-ЯЁA-Z])/g, '$1 $2');
}

/**
 * Validates that XML tags remain structurally balanced after a mutation.
 */
export function validateXmlBalance(xml: string): { ok: true } | { ok: false; error: string } {
  const cleaned = xml
    .replace(/^\uFEFF/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '');

  const stack: string[] = [];
  const tagRe = /<(\/?)([A-Za-z_][A-Za-z0-9_.:-]*)([^>]*)>/g;

  for (const m of cleaned.matchAll(tagRe)) {
    const isClose = m[1] === '/';
    const tagName = m[2];
    const attrs = m[3] ?? '';
    const isSelfClosing = attrs.trimEnd().endsWith('/');

    if (isSelfClosing) {
      continue;
    }
    if (!isClose) {
      stack.push(tagName);
    } else {
      const top = stack.pop();
      if (top !== tagName) {
        return {
          ok: false,
          error: `Нарушен баланс XML-тегов: ожидалось </${top ?? 'EOF'}>, получено </${tagName}>.`,
        };
      }
    }
  }

  if (stack.length > 0) {
    return {
      ok: false,
      error: `Незакрытые XML-теги после мутации: ${stack.slice(-5).join(', ')}.`,
    };
  }
  return { ok: true };
}

function buildEdtTypeBlock(
  valueType = 'String',
  length?: number,
  precision?: number,
  indent = '    ',
): string {
  const type = valueType.trim() || 'String';
  const lines: string[] = [`${indent}<type>`, `${indent}  <types>${escapeXml(type)}</types>`];
  if (type === 'String') {
    const len = length && length > 0 ? Math.floor(length) : 100;
    lines.push(
      `${indent}  <stringQualifiers>`,
      `${indent}    <length>${len}</length>`,
      `${indent}  </stringQualifiers>`,
    );
  } else if (type === 'Number') {
    const digits = length && length > 0 ? Math.floor(length) : 15;
    const frac = precision !== undefined && precision >= 0 ? Math.floor(precision) : 2;
    lines.push(
      `${indent}  <numberQualifiers>`,
      `${indent}    <precision>${digits}</precision>`,
      `${indent}    <scale>${frac}</scale>`,
      `${indent}  </numberQualifiers>`,
    );
  } else if (type === 'Date') {
    lines.push(
      `${indent}  <dateQualifiers>`,
      `${indent}    <dateFractions>DateTime</dateFractions>`,
      `${indent}  </dateQualifiers>`,
    );
  }
  lines.push(`${indent}</type>`);
  return lines.join('\n');
}

function mapConfiguratorType(valueType = 'String'): string {
  const t = valueType.trim() || 'String';
  if (t === 'String') {
    return 'xs:string';
  }
  if (t === 'Number') {
    return 'xs:decimal';
  }
  if (t === 'Boolean') {
    return 'xs:boolean';
  }
  if (t === 'Date') {
    return 'xs:dateTime';
  }
  if (t.includes(':')) {
    return t;
  }
  return `cfg:${t}`;
}

function buildConfiguratorTypeBlock(
  valueType = 'String',
  length?: number,
  precision?: number,
  indent = '\t\t\t\t',
): string {
  const raw = valueType.trim() || 'String';
  const mapped = mapConfiguratorType(raw);
  const lines: string[] = [`${indent}<Type>`, `${indent}\t<v8:Type>${escapeXml(mapped)}</v8:Type>`];
  if (raw === 'String') {
    const len = length && length > 0 ? Math.floor(length) : 100;
    lines.push(
      `${indent}\t<v8:StringQualifiers>`,
      `${indent}\t\t<v8:Length>${len}</v8:Length>`,
      `${indent}\t\t<v8:AllowedLength>Variable</v8:AllowedLength>`,
      `${indent}\t</v8:StringQualifiers>`,
    );
  } else if (raw === 'Number') {
    const digits = length && length > 0 ? Math.floor(length) : 15;
    const frac = precision !== undefined && precision >= 0 ? Math.floor(precision) : 2;
    lines.push(
      `${indent}\t<v8:NumberQualifiers>`,
      `${indent}\t\t<v8:Digits>${digits}</v8:Digits>`,
      `${indent}\t\t<v8:FractionDigits>${frac}</v8:FractionDigits>`,
      `${indent}\t\t<v8:AllowedSign>Any</v8:AllowedSign>`,
      `${indent}\t</v8:NumberQualifiers>`,
    );
  }
  lines.push(`${indent}</Type>`);
  return lines.join('\n');
}

function insertBeforeClosingTag(xml: string, closingTag: string, snippet: string): string {
  const idx = xml.lastIndexOf(closingTag);
  if (idx === -1) {
    throw new Error(`Не найден закрывающий тег ${closingTag} в файле метаданных.`);
  }
  const before = xml.slice(0, idx).replace(/[ \t]*$/, '');
  const needsNewline = before.length > 0 && !before.endsWith('\n');
  return `${before}${needsNewline ? '\n' : ''}${snippet}\n${xml.slice(idx)}`;
}

function insertIntoChildObjects(xml: string, snippet: string): string {
  if (xml.includes('</ChildObjects>')) {
    return insertBeforeClosingTag(xml, '</ChildObjects>', snippet);
  }
  if (xml.includes('<ChildObjects/>')) {
    return xml.replace('<ChildObjects/>', `<ChildObjects>\n${snippet}\n\t\t</ChildObjects>`);
  }
  throw new Error('В XML-файле Конфигуратора отсутствует секция <ChildObjects>.');
}

function insertIntoTabularSection(
  xml: string,
  isEdt: boolean,
  tsName: string,
  snippet: string,
): string {
  const tsTag = isEdt ? 'tabularSections' : 'TabularSection';
  const closeTag = `</${tsTag}>`;
  const openRe = new RegExp(`<${tsTag}\\b[^>]*>`, 'g');

  for (const m of xml.matchAll(openRe)) {
    const startIdx = m.index ?? -1;
    if (startIdx === -1) {
      continue;
    }
    const endIdx = xml.indexOf(closeTag, startIdx);
    if (endIdx === -1) {
      continue;
    }
    const block = xml.slice(startIdx, endIdx + closeTag.length);
    const nameMatch = block.match(/<(?:name|Name)>([^<]+)<\/(?:name|Name)>/);
    if (nameMatch?.[1]?.trim().toLowerCase() !== tsName.toLowerCase()) {
      continue;
    }

    if (isEdt) {
      const updatedBlock = insertBeforeClosingTag(block, closeTag, snippet);
      return xml.slice(0, startIdx) + updatedBlock + xml.slice(endIdx + closeTag.length);
    }
    const updatedBlock = insertIntoChildObjects(block, snippet);
    return xml.slice(0, startIdx) + updatedBlock + xml.slice(endIdx + closeTag.length);
  }

  throw new Error(`Табличная часть "${tsName}" не найдена в файле метаданных.`);
}

function findRootClosingTag(xml: string): string {
  const matches = [...xml.matchAll(/<\/([A-Za-z_][A-Za-z0-9_.:-]*)>\s*$/g)];
  if (matches.length > 0) {
    return `</${matches[matches.length - 1][1]}>`;
  }
  const allCloses = [...xml.matchAll(/<\/([A-Za-z_][A-Za-z0-9_.:-]*)>/g)];
  if (allCloses.length === 0) {
    throw new Error('Не удалось определить корневой закрывающий тег XML.');
  }
  return `</${allCloses[allCloses.length - 1][1]}>`;
}

function applyFormatting(original: string, normalizedNew: string): string {
  const hasBom = original.startsWith('\uFEFF');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const withEol = eol === '\r\n' ? normalizedNew.replace(/\n/g, '\r\n') : normalizedNew;
  return hasBom ? `\uFEFF${withEol}` : withEol;
}

function assertValidIdentifier(name: string, label: string): void {
  if (!VALID_1C_IDENT_RE.test(name)) {
    throw new Error(
      `Некорректный идентификатор 1С для ${label}: "${name}". Разрешены буквы, цифры и подчёркивание, начинаться должен с буквы или _.`,
    );
  }
}

function checkNoDuplicate(details: MetadataObjectDetails, req: MetadataMutationRequest): void {
  const lower = req.name.toLowerCase();
  switch (req.operation) {
    case 'add_attribute':
      if (details.attributes.some((a) => a.name.toLowerCase() === lower)) {
        throw new Error(`Реквизит "${req.name}" уже существует в ${details.kind}.${details.name}.`);
      }
      break;
    case 'add_tabular_section':
      if (details.tabularSections.some((t) => t.name.toLowerCase() === lower)) {
        throw new Error(
          `Табличная часть "${req.name}" уже существует в ${details.kind}.${details.name}.`,
        );
      }
      break;
    case 'add_tabular_section_attribute': {
      const ts = details.tabularSections.find(
        (t) => t.name.toLowerCase() === (req.tabularSection ?? '').toLowerCase(),
      );
      if (!ts) {
        throw new Error(
          `Табличная часть "${req.tabularSection ?? ''}" не найдена в ${details.kind}.${details.name}.`,
        );
      }
      if (ts.attributes.some((a) => a.name.toLowerCase() === lower)) {
        throw new Error(
          `Реквизит "${req.name}" уже существует в табличной части "${ts.name}" объекта ${details.kind}.${details.name}.`,
        );
      }
      break;
    }
    case 'add_enum_value':
      if (details.enumValues.some((e) => e.name.toLowerCase() === lower)) {
        throw new Error(
          `Значение перечисления "${req.name}" уже существует в ${details.kind}.${details.name}.`,
        );
      }
      break;
    case 'add_register_field':
      if (
        details.dimensions.some((d) => d.name.toLowerCase() === lower) ||
        details.resources.some((r) => r.name.toLowerCase() === lower)
      ) {
        throw new Error(`Поле регистра "${req.name}" уже существует в ${details.kind}.${details.name}.`);
      }
      break;
  }
}

/**
 * Plans and validates a structured 1C metadata mutation (EDT `.mdo` or Configurator `.xml`)
 * without writing to disk, returning the exact original & proposed file contents for diff preview.
 */
export async function planMetadataMutation(
  workspaceRoot: string,
  req: MetadataMutationRequest,
): Promise<MetadataMutationPlan> {
  const details = await inspect1CObject(workspaceRoot, req.objectName);
  if (!details) {
    throw new Error(
      `Объект метаданных "${req.objectName}" не найден в рабочем пространстве. Проверьте имя через 1c_get_object или get_1c_metadata.`,
    );
  }

  const metaFullPath = path.resolve(workspaceRoot, details.relativePath);
  const isEdt = details.format === 'edt';

  if (req.operation === 'add_module') {
    const fileName = req.name.endsWith('.bsl') ? req.name : `${req.name}.bsl`;
    if (!ALLOWED_MODULE_FILES.has(fileName)) {
      throw new Error(
        `Недопустимое имя модуля "${fileName}". Разрешены: ${[...ALLOWED_MODULE_FILES].join(', ')}.`,
      );
    }

    const objectDir = isEdt
      ? path.dirname(metaFullPath)
      : path.join(path.dirname(metaFullPath), details.name, 'Ext');
    const targetFullPath = path.join(objectDir, fileName);
    const targetRelativePath = path.relative(workspaceRoot, targetFullPath).replace(/\\/g, '/');

    let existedBefore = false;
    try {
      await fs.access(targetFullPath);
      existedBefore = true;
    } catch {
      existedBefore = false;
    }

    if (existedBefore) {
      throw new Error(`Модуль "${targetRelativePath}" уже существует. Используйте edit_file для его изменения.`);
    }

    const body =
      req.moduleContent ??
      `#Область ПрограммныйИнтерфейс\n\n#КонецОбласти\n\n#Область СлужебныеПроцедурыИФункции\n\n#КонецОбласти\n`;

    return {
      targetFullPath,
      targetRelativePath,
      existedBefore: false,
      originalContent: '',
      proposedContent: `\uFEFF${body.replace(/\r?\n/g, '\r\n')}`,
      summary: `Создание модуля ${fileName} для ${details.kind}.${details.name}`,
    };
  }

  assertValidIdentifier(req.name, req.operation);
  checkNoDuplicate(details, req);

  const originalContent = await fs.readFile(metaFullPath, 'utf8');
  const normXml = originalContent.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const uuid = crypto.randomUUID();
  const synonym = req.synonym?.trim() || splitCamelSynonym(req.name);
  const commentTag = req.comment?.trim() ? `\n    <comment>${escapeXml(req.comment.trim())}</comment>` : '';

  let updatedNorm: string;
  let summary: string;

  if (isEdt) {
    const rootClose = findRootClosingTag(normXml);
    switch (req.operation) {
      case 'add_attribute': {
        const snippet = [
          `  <attributes uuid="${uuid}">`,
          `    <name>${escapeXml(req.name)}</name>`,
          `    <synonym>`,
          `      <key>ru</key>`,
          `      <value>${escapeXml(synonym)}</value>`,
          `    </synonym>${commentTag}`,
          buildEdtTypeBlock(req.valueType, req.length, req.precision, '    '),
          `  </attributes>`,
        ].join('\n');
        updatedNorm = insertBeforeClosingTag(normXml, rootClose, snippet);
        summary = `Добавление реквизита ${req.name} в ${details.kind}.${details.name}`;
        break;
      }
      case 'add_tabular_section': {
        const snippet = [
          `  <tabularSections uuid="${uuid}">`,
          `    <name>${escapeXml(req.name)}</name>`,
          `    <synonym>`,
          `      <key>ru</key>`,
          `      <value>${escapeXml(synonym)}</value>`,
          `    </synonym>${commentTag}`,
          `  </tabularSections>`,
        ].join('\n');
        updatedNorm = insertBeforeClosingTag(normXml, rootClose, snippet);
        summary = `Добавление табличной части ${req.name} в ${details.kind}.${details.name}`;
        break;
      }
      case 'add_tabular_section_attribute': {
        const tsName = req.tabularSection?.trim() ?? '';
        const snippet = [
          `    <attributes uuid="${uuid}">`,
          `      <name>${escapeXml(req.name)}</name>`,
          `      <synonym>`,
          `        <key>ru</key>`,
          `        <value>${escapeXml(synonym)}</value>`,
          `      </synonym>`,
          buildEdtTypeBlock(req.valueType, req.length, req.precision, '      '),
          `    </attributes>`,
        ].join('\n');
        updatedNorm = insertIntoTabularSection(normXml, true, tsName, snippet);
        summary = `Добавление реквизита ${req.name} в ТЧ ${tsName} объекта ${details.kind}.${details.name}`;
        break;
      }
      case 'add_enum_value': {
        const snippet = [
          `  <enumValues uuid="${uuid}">`,
          `    <name>${escapeXml(req.name)}</name>`,
          `    <synonym>`,
          `      <key>ru</key>`,
          `      <value>${escapeXml(synonym)}</value>`,
          `    </synonym>${commentTag}`,
          `  </enumValues>`,
        ].join('\n');
        updatedNorm = insertBeforeClosingTag(normXml, rootClose, snippet);
        summary = `Добавление значения перечисления ${req.name} в ${details.kind}.${details.name}`;
        break;
      }
      case 'add_register_field': {
        const fieldKind = req.fieldKind === 'resource' ? 'resource' : 'dimension';
        const tag = fieldKind === 'resource' ? 'resources' : 'dimensions';
        const snippet = [
          `  <${tag} uuid="${uuid}">`,
          `    <name>${escapeXml(req.name)}</name>`,
          `    <synonym>`,
          `      <key>ru</key>`,
          `      <value>${escapeXml(synonym)}</value>`,
          `    </synonym>${commentTag}`,
          buildEdtTypeBlock(req.valueType, req.length, req.precision, '    '),
          `  </${tag}>`,
        ].join('\n');
        updatedNorm = insertBeforeClosingTag(normXml, rootClose, snippet);
        summary = `Добавление ${fieldKind === 'resource' ? 'ресурса' : 'измерения'} ${req.name} в ${details.kind}.${details.name}`;
        break;
      }
    }
  } else {
    // Configurator XML format
    const cfSynonym = [
      `\t\t\t\t<Synonym>`,
      `\t\t\t\t\t<v8:item>`,
      `\t\t\t\t\t\t<v8:lang>ru</v8:lang>`,
      `\t\t\t\t\t\t<v8:content>${escapeXml(synonym)}</v8:content>`,
      `\t\t\t\t\t</v8:item>`,
      `\t\t\t\t</Synonym>`,
    ].join('\n');

    switch (req.operation) {
      case 'add_attribute': {
        const snippet = [
          `\t\t\t<Attribute uuid="${uuid}">`,
          `\t\t\t\t<Properties>`,
          `\t\t\t\t\t<Name>${escapeXml(req.name)}</Name>`,
          cfSynonym,
          buildConfiguratorTypeBlock(req.valueType, req.length, req.precision, '\t\t\t\t\t'),
          `\t\t\t\t</Properties>`,
          `\t\t\t</Attribute>`,
        ].join('\n');
        updatedNorm = insertIntoChildObjects(normXml, snippet);
        summary = `Добавление реквизита ${req.name} в ${details.kind}.${details.name}`;
        break;
      }
      case 'add_tabular_section': {
        const snippet = [
          `\t\t\t<TabularSection uuid="${uuid}">`,
          `\t\t\t\t<Properties>`,
          `\t\t\t\t\t<Name>${escapeXml(req.name)}</Name>`,
          cfSynonym,
          `\t\t\t\t</Properties>`,
          `\t\t\t\t<ChildObjects/>`,
          `\t\t\t</TabularSection>`,
        ].join('\n');
        updatedNorm = insertIntoChildObjects(normXml, snippet);
        summary = `Добавление табличной части ${req.name} в ${details.kind}.${details.name}`;
        break;
      }
      case 'add_tabular_section_attribute': {
        const tsName = req.tabularSection?.trim() ?? '';
        const snippet = [
          `\t\t\t\t<Attribute uuid="${uuid}">`,
          `\t\t\t\t\t<Properties>`,
          `\t\t\t\t\t\t<Name>${escapeXml(req.name)}</Name>`,
          cfSynonym,
          buildConfiguratorTypeBlock(req.valueType, req.length, req.precision, '\t\t\t\t\t\t'),
          `\t\t\t\t\t</Properties>`,
          `\t\t\t\t</Attribute>`,
        ].join('\n');
        updatedNorm = insertIntoTabularSection(normXml, false, tsName, snippet);
        summary = `Добавление реквизита ${req.name} в ТЧ ${tsName} объекта ${details.kind}.${details.name}`;
        break;
      }
      case 'add_enum_value': {
        const snippet = [
          `\t\t\t<EnumValue uuid="${uuid}">`,
          `\t\t\t\t<Properties>`,
          `\t\t\t\t\t<Name>${escapeXml(req.name)}</Name>`,
          cfSynonym,
          `\t\t\t\t</Properties>`,
          `\t\t\t</EnumValue>`,
        ].join('\n');
        updatedNorm = insertIntoChildObjects(normXml, snippet);
        summary = `Добавление значения перечисления ${req.name} в ${details.kind}.${details.name}`;
        break;
      }
      case 'add_register_field': {
        const fieldKind = req.fieldKind === 'resource' ? 'resource' : 'dimension';
        const tag = fieldKind === 'resource' ? 'Resource' : 'Dimension';
        const snippet = [
          `\t\t\t<${tag} uuid="${uuid}">`,
          `\t\t\t\t<Properties>`,
          `\t\t\t\t\t<Name>${escapeXml(req.name)}</Name>`,
          cfSynonym,
          buildConfiguratorTypeBlock(req.valueType, req.length, req.precision, '\t\t\t\t\t'),
          `\t\t\t\t</Properties>`,
          `\t\t\t</${tag}>`,
        ].join('\n');
        updatedNorm = insertIntoChildObjects(normXml, snippet);
        summary = `Добавление ${fieldKind === 'resource' ? 'ресурса' : 'измерения'} ${req.name} в ${details.kind}.${details.name}`;
        break;
      }
    }
  }

  const validation = validateXmlBalance(updatedNorm);
  if (!validation.ok) {
    throw new Error(`Валидация XML не пройдена: ${validation.error}`);
  }

  return {
    targetFullPath: metaFullPath,
    targetRelativePath: details.relativePath,
    existedBefore: true,
    originalContent,
    proposedContent: applyFormatting(originalContent, updatedNorm),
    summary,
    uuid,
  };
}
