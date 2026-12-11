import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { replaceContent } from '../src/tools/contentReplacer';
import {
  EditRollbackStack,
  FileModificationTracker,
  ReadOnlyPathGuard,
} from '../src/tools/fileTracker';

describe('ContentReplacer (8-strategy cascade)', () => {
  it('performs exact simple replacement and preserves UTF-8 BOM and CRLF', () => {
    const original =
      '\uFEFF&НаСервере\r\nПроцедура Тест()\r\n\tСообщить("Старое");\r\nКонецПроцедуры\r\n';
    const res = replaceContent(original, 'Сообщить("Старое");', 'Сообщить("Новое");');

    expect(res.ok).toBe(true);
    expect(res.strategy).toBe('simple');
    expect(res.replacedCount).toBe(1);
    expect(res.startLine).toBe(3);
    expect(res.newContent.startsWith('\uFEFF')).toBe(true);
    expect(res.newContent).toContain('\r\n\tСообщить("Новое");\r\n');
    expect(res.newContent).not.toContain('Старое');
  });

  it('re-indents replacement when indentation_flexible matches dedented block', () => {
    const original = [
      'Процедура Пример()',
      '    Если Истина Тогда',
      '        А = 1;',
      '    КонецЕсли;',
      'КонецПроцедуры',
    ].join('\n');

    const oldText = ['Если Истина Тогда', '    А = 1;', 'КонецЕсли;'].join('\n');
    const newText = ['Если Истина Тогда', '    А = 2;', '    Б = 3;', 'КонецЕсли;'].join('\n');

    const res = replaceContent(original, oldText, newText);
    expect(res.ok).toBe(true);
    expect(res.strategy).toBe('indentation_flexible');
    expect(res.newContent).toBe(
      [
        'Процедура Пример()',
        '    Если Истина Тогда',
        '        А = 2;',
        '        Б = 3;',
        '    КонецЕсли;',
        'КонецПроцедуры',
      ].join('\n'),
    );
  });

  it('matches with line_trimmed when trailing spaces differ', () => {
    const original = 'Процедура А()   \n\tВозврат;\nКонецПроцедуры';
    const res = replaceContent(
      original,
      'Процедура А()\nВозврат;',
      'Процедура А()\n\t// пусто\n\tВозврат;',
    );
    expect(res.ok).toBe(true);
    expect(res.strategy).toBe('line_trimmed');
    expect(res.newContent).toContain('// пусто');
  });

  it('matches with whitespace_normalized when internal spacing differs', () => {
    const original = 'Результат  =   ПолучитьДанные(  Параметр1 ,  Параметр2 );';
    const res = replaceContent(
      original,
      'Результат = ПолучитьДанные( Параметр1 , Параметр2 );',
      'Результат = ПолучитьДанные(Параметр1, Параметр2);',
    );
    expect(res.ok).toBe(true);
    expect(res.strategy).toBe('whitespace_normalized');
    expect(res.newContent).toBe('Результат = ПолучитьДанные(Параметр1, Параметр2);');
  });

  it('matches with escape_normalized when LLM over-escapes quotes or newlines', () => {
    const original = 'Сообщить("Привет");\nВозврат;';
    const res = replaceContent(
      original,
      'Сообщить(\\"Привет\\");\\nВозврат;',
      'Сообщить("Пока");\nВозврат;',
    );
    expect(res.ok).toBe(true);
    expect(res.strategy).toBe('escape_normalized');
    expect(res.newContent).toBe('Сообщить("Пока");\nВозврат;');
  });

  it('matches with trimmed_boundary when old_text has extra leading/trailing newlines', () => {
    const original = 'А = 1;\nБ = 2;\nВ = 3;';
    const res = replaceContent(original, '\n\nБ = 2;\n\n', 'Б = 20;');
    expect(res.ok).toBe(true);
    expect(res.strategy).toBe('trimmed_boundary');
    expect(res.newContent).toBe('А = 1;\nБ = 20;\nВ = 3;');
  });

  it('matches with block_anchor when first/last lines and >=50% middle lines match', () => {
    const original = [
      'Функция Расчет()',
      '    А = 1;',
      '    Б = 2;',
      '    В = 3;',
      '    Возврат А + Б + В;',
      'КонецФункции',
    ].join('\n');

    const oldText = [
      'Функция Расчет()',
      '    А = 1;',
      '    Б = 999;',
      '    В = 3;',
      '    Возврат А + Б + В;',
      'КонецФункции',
    ].join('\n');

    const res = replaceContent(original, oldText, 'Функция Расчет()\n    Возврат 42;\nКонецФункции');
    expect(res.ok).toBe(true);
    expect(res.strategy).toBe('block_anchor');
    expect(res.newContent).toContain('Возврат 42;');
  });

  it('matches with context_aware when middle has an extra comment line', () => {
    const original = [
      'Процедура Обработать()',
      '    Шаг1();',
      '    // промежуточный комментарий',
      '    Шаг2();',
      'КонецПроцедуры',
    ].join('\n');

    const oldText = ['Процедура Обработать()', '    Шаг1();', '    Шаг2();', 'КонецПроцедуры'].join(
      '\n',
    );

    const res = replaceContent(
      original,
      oldText,
      'Процедура Обработать()\n    Шаг1();\n    Шаг3();\nКонецПроцедуры',
    );
    expect(res.ok).toBe(true);
    expect(res.strategy).toBe('context_aware');
    expect(res.newContent).toContain('Шаг3();');
  });

  it('reports multipleMatches with line ranges unless replaceAll is true', () => {
    const original = 'А = 1;\nБ = 2;\nА = 1;\n';
    const fail = replaceContent(original, 'А = 1;', 'А = 10;', false);
    expect(fail.ok).toBe(false);
    expect(fail.multipleMatches).toBe(true);
    expect(fail.matches?.map((m) => m.startLine)).toEqual([1, 3]);

    const okAll = replaceContent(original, 'А = 1;', 'А = 10;', true);
    expect(okAll.ok).toBe(true);
    expect(okAll.replacedCount).toBe(2);
    expect(okAll.newContent).toBe('А = 10;\nБ = 2;\nА = 10;\n');
  });

  it('handles edge cases: notFound, identical old/new, empty file', () => {
    expect(replaceContent('А = 1;', 'НетТакого', 'Б = 2;').notFound).toBe(true);
    expect(replaceContent('А = 1;', 'А = 1;', 'А = 1;').ok).toBe(false);
    expect(replaceContent('А = 1;', '', 'Б = 2;').ok).toBe(false);

    const emptyRes = replaceContent('', '', 'НовыйТекст');
    expect(emptyRes.ok).toBe(true);
    expect(emptyRes.newContent).toBe('НовыйТекст');
  });
});

describe('FileModificationTracker, EditRollbackStack & ReadOnlyPathGuard', () => {
  it('detects external modifications after recordRead and allows sequential writes', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'naparnik-track-'));
    try {
      const file = path.join(tmpDir, 'Module.bsl');
      await fs.writeFile(file, 'А = 1;', 'utf8');

      const tracker = new FileModificationTracker();
      // Untracked file is permitted
      expect(tracker.checkNotModifiedExternally(file, 'А = 1;').ok).toBe(true);

      await tracker.recordRead(file, 'А = 1;');
      expect(tracker.checkNotModifiedExternally(file, 'А = 1;').ok).toBe(true);

      // External edit breaks check
      const conflict = tracker.checkNotModifiedExternally(file, 'А = 2;');
      expect(conflict.ok).toBe(false);

      // Updating after agent write restores clean state
      await tracker.recordWrite(file, 'А = 3;');
      expect(tracker.checkNotModifiedExternally(file, 'А = 3;').ok).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rolls back create, edit, and delete operations in LIFO order', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'naparnik-rb-'));
    try {
      const tracker = new FileModificationTracker();
      const stack = new EditRollbackStack();
      const fileA = path.join(tmpDir, 'A.bsl');
      const fileB = path.join(tmpDir, 'B.bsl');

      // 1. Create A
      await fs.writeFile(fileA, 'v1', 'utf8');
      stack.push({
        fullPath: fileA,
        relativePath: 'A.bsl',
        operation: 'create',
        description: 'create A',
        existedBefore: false,
      });

      // 2. Edit A
      await fs.writeFile(fileA, 'v2', 'utf8');
      stack.push({
        fullPath: fileA,
        relativePath: 'A.bsl',
        operation: 'edit',
        description: 'edit A',
        existedBefore: true,
        previousContent: 'v1',
      });

      // 3. Delete B
      await fs.writeFile(fileB, 'origB', 'utf8');
      await fs.unlink(fileB);
      stack.push({
        fullPath: fileB,
        relativePath: 'B.bsl',
        operation: 'delete',
        description: 'delete B',
        existedBefore: true,
        previousContent: 'origB',
      });

      expect(stack.size).toBe(3);

      // Rollback delete B -> B restored
      const r1 = await stack.rollbackLast(tracker);
      expect(r1.ok).toBe(true);
      expect(await fs.readFile(fileB, 'utf8')).toBe('origB');

      // Rollback edit A -> A back to v1
      const r2 = await stack.rollbackLast(tracker);
      expect(r2.ok).toBe(true);
      expect(await fs.readFile(fileA, 'utf8')).toBe('v1');

      // Rollback create A -> A deleted
      const r3 = await stack.rollbackLast(tracker);
      expect(r3.ok).toBe(true);
      await expect(fs.access(fileA)).rejects.toThrow();

      // Empty stack
      const r4 = await stack.rollbackLast(tracker);
      expect(r4.ok).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces read-only path prefixes and glob patterns', () => {
    const root = path.resolve('h:/Prj/demo-1c');
    const guard = new ReadOnlyPathGuard([
      'src/CommonModules/БСП',
      '**/Vendor/**',
      'src/Subsystems/*.mdo',
    ]);

    expect(() =>
      guard.assertWritable(root, path.join(root, 'src', 'CommonModules', 'БСП', 'Module.bsl')),
    ).toThrowError(/запрещена правилом read-only/);

    expect(() =>
      guard.assertWritable(root, path.join(root, 'ext', 'Vendor', 'Lib', 'Code.os')),
    ).toThrowError(/Vendor/);

    expect(() =>
      guard.assertWritable(root, path.join(root, 'src', 'Subsystems', 'Main.mdo')),
    ).toThrowError(/Subsystems/);

    expect(() =>
      guard.assertWritable(root, path.join(root, 'src', 'CommonModules', 'МойМодуль', 'Module.bsl')),
    ).not.toThrow();
  });
});
