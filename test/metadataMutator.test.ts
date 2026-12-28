import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { planMetadataMutation, validateXmlBalance } from '../src/context/metadataMutator';
import { parseMetadataXml } from '../src/context/metadataParser';
import { SkillRegistry } from '../src/skills/skillRegistry';

describe('XML balance validator', () => {
  it('accepts well-formed XML with declarations, comments and self-closing tags', () => {
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>\n<!-- comment -->\n<root><a id="1"/><b/></root>';
    expect(validateXmlBalance(xml)).toEqual({ ok: true });
  });

  it('rejects mismatched or unclosed XML tags', () => {
    expect(validateXmlBalance('<root><a></b></root>').ok).toBe(false);
    expect(validateXmlBalance('<root><a></root>').ok).toBe(false);
    expect(validateXmlBalance('<root><a>').ok).toBe(false);
  });
});

describe('1C Metadata Mutator (EDT .mdo & Configurator .xml)', () => {
  it('plans validated EDT .mdo mutations for attributes, tabular sections, enum values, register fields, and modules', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'naparnik-mut-edt-'));
    try {
      await fs.mkdir(path.join(tmpDir, 'src', 'Configuration'), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, 'src', 'Configuration', 'Configuration.mdo'),
        '<mdclass:Configuration><name>Тест</name></mdclass:Configuration>',
        'utf8',
      );

      // 1. Document with add_attribute, add_tabular_section, add_tabular_section_attribute, add_module
      const docDir = path.join(tmpDir, 'src', 'Documents', 'Заказ');
      await fs.mkdir(docDir, { recursive: true });
      const docMdoPath = path.join(docDir, 'Заказ.mdo');
      await fs.writeFile(
        docMdoPath,
        '<?xml version="1.0" encoding="UTF-8"?>\n<mdclass:Document>\n  <name>Заказ</name>\n</mdclass:Document>\n',
        'utf8',
      );

      const attrPlan = await planMetadataMutation(tmpDir, {
        operation: 'add_attribute',
        objectName: 'Документ.Заказ',
        name: 'СуммаИтого',
        valueType: 'Number',
        length: 15,
        precision: 2,
      });
      expect(attrPlan.uuid).toMatch(/^[0-9a-f-]{36}$/);
      expect(validateXmlBalance(attrPlan.proposedContent)).toEqual({ ok: true });
      await fs.writeFile(docMdoPath, attrPlan.proposedContent, 'utf8');

      // Duplicate attribute must be rejected
      await expect(
        planMetadataMutation(tmpDir, {
          operation: 'add_attribute',
          objectName: 'Documents.Заказ',
          name: 'СуммаИтого',
        }),
      ).rejects.toThrowError(/уже существует/);

      // Add tabular section & nested attribute
      const tsPlan = await planMetadataMutation(tmpDir, {
        operation: 'add_tabular_section',
        objectName: 'Documents.Заказ',
        name: 'Товары',
      });
      await fs.writeFile(docMdoPath, tsPlan.proposedContent, 'utf8');

      const tsAttrPlan = await planMetadataMutation(tmpDir, {
        operation: 'add_tabular_section_attribute',
        objectName: 'Documents.Заказ',
        tabularSection: 'Товары',
        name: 'Номенклатура',
        valueType: 'CatalogRef.Номенклатура',
      });
      await fs.writeFile(docMdoPath, tsAttrPlan.proposedContent, 'utf8');

      const parsedDoc = parseMetadataXml(tsAttrPlan.proposedContent, {
        kind: 'Documents',
        name: 'Заказ',
        format: 'edt',
        relativePath: 'src/Documents/Заказ/Заказ.mdo',
      });
      expect(parsedDoc.attributes.map((a) => a.name)).toEqual(['СуммаИтого']);
      expect(parsedDoc.tabularSections[0].name).toBe('Товары');
      expect(parsedDoc.tabularSections[0].attributes.map((a) => a.name)).toEqual(['Номенклатура']);

      // Add module
      const modPlan = await planMetadataMutation(tmpDir, {
        operation: 'add_module',
        objectName: 'Documents.Заказ',
        name: 'ObjectModule.bsl',
      });
      expect(modPlan.existedBefore).toBe(false);
      expect(modPlan.targetRelativePath).toBe('src/Documents/Заказ/ObjectModule.bsl');
      expect(modPlan.proposedContent.startsWith('\uFEFF')).toBe(true);

      // 2. Enum value
      const enumDir = path.join(tmpDir, 'src', 'Enums', 'СтатусЗаказа');
      await fs.mkdir(enumDir, { recursive: true });
      await fs.writeFile(
        path.join(enumDir, 'СтатусЗаказа.mdo'),
        '<mdclass:Enum>\n  <name>СтатусЗаказа</name>\n</mdclass:Enum>\n',
        'utf8',
      );
      const enumPlan = await planMetadataMutation(tmpDir, {
        operation: 'add_enum_value',
        objectName: 'Перечисление.СтатусЗаказа',
        name: 'Подтвержден',
      });
      expect(enumPlan.proposedContent).toContain('<enumValues uuid=');
      expect(enumPlan.proposedContent).toContain('<name>Подтвержден</name>');

      // 3. Register dimension & resource
      const regDir = path.join(tmpDir, 'src', 'InformationRegisters', 'Цены');
      await fs.mkdir(regDir, { recursive: true });
      await fs.writeFile(
        path.join(regDir, 'Цены.mdo'),
        '<mdclass:InformationRegister>\n  <name>Цены</name>\n</mdclass:InformationRegister>\n',
        'utf8',
      );
      const dimPlan = await planMetadataMutation(tmpDir, {
        operation: 'add_register_field',
        objectName: 'РегистрСведений.Цены',
        name: 'Товар',
        fieldKind: 'dimension',
        valueType: 'CatalogRef.Номенклатура',
      });
      expect(dimPlan.proposedContent).toContain('<dimensions uuid=');
      const resPlan = await planMetadataMutation(tmpDir, {
        operation: 'add_register_field',
        objectName: 'РегистрСведений.Цены',
        name: 'Цена',
        fieldKind: 'resource',
        valueType: 'Number',
      });
      expect(resPlan.proposedContent).toContain('<resources uuid=');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('plans validated Configurator XML mutations and creates Ext/ module paths', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'naparnik-mut-cf-'));
    try {
      await fs.writeFile(
        path.join(tmpDir, 'Configuration.xml'),
        '<MetaDataObject><Configuration><Properties><Name>Конф</Name></Properties></Configuration></MetaDataObject>',
        'utf8',
      );
      await fs.mkdir(path.join(tmpDir, 'Catalogs'), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, 'Catalogs', 'Контрагенты.xml'),
        '<MetaDataObject>\n\t<Catalog>\n\t\t<Properties><Name>Контрагенты</Name></Properties>\n\t\t<ChildObjects/>\n\t</Catalog>\n</MetaDataObject>\n',
        'utf8',
      );

      const plan = await planMetadataMutation(tmpDir, {
        operation: 'add_attribute',
        objectName: 'Справочник.Контрагенты',
        name: 'ИНН',
        valueType: 'String',
        length: 12,
      });
      expect(validateXmlBalance(plan.proposedContent)).toEqual({ ok: true });
      expect(plan.proposedContent).toContain('<Attribute uuid=');
      expect(plan.proposedContent).toContain('<v8:Length>12</v8:Length>');

      const modPlan = await planMetadataMutation(tmpDir, {
        operation: 'add_module',
        objectName: 'Catalogs.Контрагенты',
        name: 'ManagerModule.bsl',
      });
      expect(modPlan.targetRelativePath).toBe('Catalogs/Контрагенты/Ext/ManagerModule.bsl');

      // Invalid identifier & module name must fail
      await expect(
        planMetadataMutation(tmpDir, {
          operation: 'add_attribute',
          objectName: 'Catalogs.Контрагенты',
          name: '123 Плохое Имя',
        }),
      ).rejects.toThrowError(/Некорректный идентификатор/);

      await expect(
        planMetadataMutation(tmpDir, {
          operation: 'add_module',
          objectName: 'Catalogs.Контрагенты',
          name: 'RandomFile.bsl',
        }),
      ).rejects.toThrowError(/Недопустимое имя модуля/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('registers the bundled skills including the review rule editor', async () => {
    const builtinDir = path.resolve(__dirname, '..', 'media', 'skills');
    const registry = new SkillRegistry(builtinDir);
    const all = await registry.listSkills();
    expect(all.length).toBeGreaterThanOrEqual(19);
    expect(all.find(s => s.name === 'configure-background-analysis')?.allowedTools).toEqual([]);
  });
});
