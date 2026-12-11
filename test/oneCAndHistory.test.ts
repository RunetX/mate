import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeBslModule } from '../src/context/bslAnalyzer';
import {
  find1CEntities,
  format1CObjectDetails,
  inspect1CObject,
  normalize1CKind,
  parseMetadataXml,
} from '../src/context/metadataParser';
import {
  computeUnifiedLineDiff,
  createLocalHistoryTools,
  LocalHistoryStore,
} from '../src/tools/localHistoryTools';
import { createOneCTools, findFilesByGlob } from '../src/tools/oneCTools';
import { ToolRegistry } from '../src/tools/registry';

describe('1C Metadata Parser & 1C Tools', () => {
  it('normalizes Russian and English metadata kind aliases', () => {
    expect(normalize1CKind('Справочник')).toBe('Catalogs');
    expect(normalize1CKind('Справочники')).toBe('Catalogs');
    expect(normalize1CKind('Document')).toBe('Documents');
    expect(normalize1CKind('РегистрСведений')).toBe('InformationRegisters');
    expect(normalize1CKind('ОбщийМодуль')).toBe('CommonModules');
  });

  it('parses EDT .mdo with attributes and nested tabularSections without leaking nested attributes', () => {
    const mdo = `
      <mdclass:Document>
        <name>ЗаказПокупателя</name>
        <synonym><key>ru</key><value>Заказ покупателя</value></synonym>
        <posting>true</posting>
        <attributes>
          <name>Контрагент</name>
          <type><types>CatalogRef.Контрагенты</types></type>
        </attributes>
        <attributes>
          <name>СуммаДокумента</name>
          <type><types>Number</types></type>
        </attributes>
        <tabularSections>
          <name>Товары</name>
          <attributes>
            <name>Номенклатура</name>
            <type><types>CatalogRef.Номенклатура</types></type>
          </attributes>
          <attributes>
            <name>Количество</name>
            <type><types>Number</types></type>
          </attributes>
        </tabularSections>
      </mdclass:Document>
    `;

    const details = parseMetadataXml(mdo, {
      kind: 'Documents',
      name: 'ЗаказПокупателя',
      format: 'edt',
      relativePath: 'src/Documents/ЗаказПокупателя/ЗаказПокупателя.mdo',
    });

    expect(details.synonym).toBe('Заказ покупателя');
    expect(details.flags.posting).toBe(true);
    expect(details.attributes.map((a) => a.name)).toEqual(['Контрагент', 'СуммаДокумента']);
    expect(details.attributes[0].types).toEqual(['CatalogRef.Контрагенты']);
    expect(details.tabularSections).toHaveLength(1);
    expect(details.tabularSections[0].name).toBe('Товары');
    expect(details.tabularSections[0].attributes.map((a) => a.name)).toEqual([
      'Номенклатура',
      'Количество',
    ]);
  });

  it('parses Configurator XML register with dimensions and resources', () => {
    const xml = `
      <InformationRegister>
        <Properties>
          <Name>ЦеныНоменклатуры</Name>
          <Synonym><v8:item><v8:lang>ru</v8:lang><v8:content>Цены номенклатуры</v8:content></v8:item></Synonym>
        </Properties>
        <ChildObjects>
          <Dimension>
            <Properties>
              <Name>Номенклатура</Name>
              <Type><v8:Type>cfg:CatalogRef.Номенклатура</v8:Type></Type>
            </Properties>
          </Dimension>
          <Resource>
            <Properties>
              <Name>Цена</Name>
              <Type><v8:Type>xs:decimal</v8:Type></Type>
            </Properties>
          </Resource>
        </ChildObjects>
      </InformationRegister>
    `;

    const details = parseMetadataXml(xml, {
      kind: 'InformationRegisters',
      name: 'ЦеныНоменклатуры',
      format: 'configurator',
      relativePath: 'InformationRegisters/ЦеныНоменклатуры.xml',
    });

    expect(details.synonym).toBe('Цены номенклатуры');
    expect(details.dimensions.map((d) => d.name)).toEqual(['Номенклатура']);
    expect(details.resources.map((r) => r.name)).toEqual(['Цена']);
  });

  it('runs inspect1CObject, find1CEntities, glob_files, and 1c_* tools end-to-end on a mock EDT project', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'naparnik-1c-'));
    try {
      await fs.mkdir(path.join(tmpDir, 'src', 'Configuration'), { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, 'src', 'Configuration', 'Configuration.mdo'),
        '<mdclass:Configuration><name>ТестERP</name></mdclass:Configuration>',
        'utf8',
      );
      const docDir = path.join(tmpDir, 'src', 'Documents', 'РеализацияТоваров');
      await fs.mkdir(path.join(docDir, 'Forms', 'ФормаДокумента'), { recursive: true });
      await fs.writeFile(
        path.join(docDir, 'РеализацияТоваров.mdo'),
        '<mdclass:Document><name>РеализацияТоваров</name><attributes><name>СкладОтгрузки</name><type><types>CatalogRef.Склады</types></type></attributes></mdclass:Document>',
        'utf8',
      );
      await fs.writeFile(
        path.join(docDir, 'ObjectModule.bsl'),
        '&НаСервере\nПроцедура РассчитатьСуммуДокумента() Экспорт\nКонецПроцедуры\n',
        'utf8',
      );

      // Russian alias query
      const obj = await inspect1CObject(tmpDir, 'Документ.РеализацияТоваров');
      expect(obj).toBeDefined();
      expect(obj?.forms).toEqual(['ФормаДокумента']);
      expect(obj?.modules.map((m) => m.name)).toEqual(['ObjectModule.bsl']);
      expect(format1CObjectDetails(obj!)).toContain('СкладОтгрузки');

      // 1C_Find metadata + BSL method
      const foundAttr = await find1CEntities(tmpDir, 'СкладОтгрузки');
      expect(foundAttr.some((m) => m.kind === 'attribute' && m.itemName === 'СкладОтгрузки')).toBe(
        true,
      );

      const foundMethod = await find1CEntities(tmpDir, 'РассчитатьСумму', { scope: 'methods' });
      expect(foundMethod).toHaveLength(1);
      expect(foundMethod[0].itemName).toBe('РассчитатьСуммуДокумента');
      expect(foundMethod[0].line).toBe(2);

      // glob_files
      const bslFiles = await findFilesByGlob(tmpDir, '**/*.bsl');
      expect(bslFiles).toEqual(['src/Documents/РеализацияТоваров/ObjectModule.bsl']);

      // ToolRegistry execution
      const registry = new ToolRegistry();
      for (const t of createOneCTools()) {
        registry.register(t);
      }
      const res = await registry.executeReadOnlyDirect(
        '1c_get_object',
        { object_name: 'РеализацияТоваров' },
        { workspaceRoot: tmpDir },
      );
      expect(res.status).toBe('ok');
      expect(res.content).toContain('Documents.РеализацияТоваров');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('BSL Analyzer', () => {
  it('identifies enclosing procedure, compilation directive, and referenced 1C metadata objects', () => {
    const code = [
      '&НаСервереБезКонтекста',
      'Функция ПолучитьЦену(Товар) Экспорт',
      '    Запись = РегистрыСведений.ЦеныНоменклатуры.ПолучитьПоследнее(ТекущаяДата(), Новый Структура("Номенклатура", Товар));',
      '    Элемент = Справочники.Номенклатура.ПустаяСсылка();',
      '    Возврат Запись.Цена;',
      'КонецФункции',
      '',
      '&НаКлиенте',
      'Процедура ПриОткрытии(Отказ)',
      'КонецПроцедуры',
    ].join('\n');

    const analysis = analyzeBslModule(code, 3); // 0-based line 3 = line 4
    expect(analysis.methods).toHaveLength(2);
    expect(analysis.enclosingMethod?.name).toBe('ПолучитьЦену');
    expect(analysis.enclosingMethod?.kind).toBe('function');
    expect(analysis.enclosingMethod?.isExport).toBe(true);
    expect(analysis.enclosingMethod?.directive).toBe('&НаСервереБезКонтекста');
    expect(analysis.referencedObjects.map((r) => `${r.kind}.${r.name}`)).toEqual([
      'InformationRegisters.ЦеныНоменклатуры',
      'Catalogs.Номенклатура',
    ]);
  });
});

describe('LocalHistoryStore & unified line diff', () => {
  it('computes changed lines and tracks revisions across local_history / local_changes tools', async () => {
    const diff = computeUnifiedLineDiff('А = 1;\nБ = 2;\nВ = 3;', 'А = 1;\nБ = 20;\nГ = 4;\nВ = 3;');
    expect(diff.hasChanges).toBe(true);
    expect(diff.changedNewLines).toEqual([2, 3]);
    expect(diff.diffText).toContain('+ 2: Б = 20;');
    expect(diff.diffText).toContain('+ 3: Г = 4;');

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'naparnik-hist-'));
    try {
      const file = path.join(tmpDir, 'Module.bsl');
      await fs.writeFile(file, 'А = 1;\nБ = 2;\n', 'utf8');

      const store = new LocalHistoryStore();
      const rev1 = store.recordSnapshot(file, 'А = 1;\nБ = 2;\n');
      // Identical snapshot is deduplicated
      expect(store.recordSnapshot(file, 'А = 1;\nБ = 2;\n').id).toBe(rev1.id);

      await fs.writeFile(file, 'А = 1;\nБ = 99;\n', 'utf8');

      const registry = new ToolRegistry();
      for (const t of createLocalHistoryTools(store)) {
        registry.register(t);
      }

      const histRes = await registry.executeReadOnlyDirect(
        'local_history',
        { path: 'Module.bsl' },
        { workspaceRoot: tmpDir },
      );
      expect(histRes.status).toBe('ok');
      expect(histRes.content).toContain(rev1.id);

      const diffRes = await registry.executeReadOnlyDirect(
        'local_changes',
        { path: 'Module.bsl', from_revision_id: 'latest' },
        { workspaceRoot: tmpDir },
      );
      expect(diffRes.status).toBe('ok');
      expect(diffRes.content).toContain('+ 2: Б = 99;');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
