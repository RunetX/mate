import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { shouldAutoContinue } from '../src/chat/autoContinuePolicy';
import { loadWorkmateRules } from '../src/chat/workmateRules';
import { EditRollbackStack, FileModificationTracker } from '../src/tools/fileTracker';
import { parseFileReference, renderMarkdown } from '../webview/markdown';

describe('WORKMATE.md hierarchical rules loader', () => {
  it('loads global and workspace WORKMATE.md files in order and formats prompt block', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'naparnik-rules-'));
    try {
      const fakeHome = path.join(tmpDir, 'home');
      const ws = path.join(tmpDir, 'project');
      await fs.mkdir(path.join(fakeHome, '.mate'), { recursive: true });
      await fs.mkdir(ws, { recursive: true });

      const empty = await loadWorkmateRules(ws, fakeHome);
      expect(empty.files).toHaveLength(0);
      expect(empty.combinedPromptBlock).toBe('');

      await fs.writeFile(
        path.join(fakeHome, '.mate', 'WORKMATE.md'),
        '- Всегда пиши комментарии на русском.',
        'utf8',
      );
      await fs.writeFile(
        path.join(ws, 'WORKMATE.md'),
        '- Используй стандарты БСП 3.1.',
        'utf8',
      );

      const loaded = await loadWorkmateRules(ws, fakeHome);
      expect(loaded.files.map((f) => f.scope)).toEqual(['global', 'workspace']);
      expect(loaded.combinedPromptBlock).toContain('<!-- WORKMATE_RULES -->');
      expect(loaded.combinedPromptBlock).toContain('комментарии на русском');
      expect(loaded.combinedPromptBlock).toContain('стандарты БСП 3.1');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('AutoContinuePolicy', () => {
  it('продолжает ответ с отдельным пустым tool_code, только если нужен новый вызов', () => {
    const text = 'Сначала добавлю удалённый репозиторий, затем создам .gitignore.\r\n\r\n<tool_code>\r\n \r\n</tool_code>\r\n';
    expect(shouldAutoContinue(text, false, 0, 2)).toBe(true);
    expect(shouldAutoContinue('<tool_code></tool_code>', false, 1, 2)).toBe(true);
    expect(shouldAutoContinue(text, true, 0, 2)).toBe(false);
    expect(shouldAutoContinue(text, false, 2, 2)).toBe(false);
    expect(shouldAutoContinue(text, false, 0, 0)).toBe(false);
    expect(shouldAutoContinue('Какой адрес указать?\n<tool_code></tool_code>', false, 0)).toBe(false);
    expect(shouldAutoContinue('Пример\n```xml\n<tool_code></tool_code>\n```', false, 0)).toBe(false);
    expect(shouldAutoContinue('Тег `<tool_code></tool_code>`', false, 0)).toBe(false);
    expect(shouldAutoContinue('Сейчас проверю\n<tool_code>git status</tool_code>', false, 0)).toBe(false);
    expect(shouldAutoContinue('<tool_code></tool_code>\nГотово.', false, 0)).toBe(false);
  });

  it('detects unfinished intent-to-continue assistant responses and respects limits', () => {
    expect(shouldAutoContinue('Сейчас проверю модуль документа.', false, 0, 2)).toBe(true);
    expect(shouldAutoContinue("I'll continue analyzing the register.", false, 1, 2)).toBe(true);
    expect(shouldAutoContinue('Проверю следующие файлы:', false, 0, 2)).toBe(true);

    // Must not continue when limit reached, disabled, has tool calls, or asks a question
    expect(shouldAutoContinue('Сейчас проверю модуль.', false, 2, 2)).toBe(false);
    expect(shouldAutoContinue('Сейчас проверю модуль.', false, 0, 0)).toBe(false);
    expect(shouldAutoContinue('Сейчас проверю модуль.', true, 0, 2)).toBe(false);
    expect(shouldAutoContinue('Сейчас проверю модуль — продолжать?', false, 0, 2)).toBe(false);
    expect(shouldAutoContinue('Готово, ошибка исправлена в строке 42.', false, 0, 2)).toBe(false);
  });
});

describe('Markdown clickable file references', () => {
  it('parses workspace file references with line numbers and blocks traversal/URLs', () => {
    expect(parseFileReference('src/CommonModules/Тест/Module.bsl:42')).toEqual({
      path: 'src/CommonModules/Тест/Module.bsl',
      line: 42,
      endLine: undefined,
    });
    expect(parseFileReference('src/Documents/Заказ/ObjectModule.bsl:10-25')).toEqual({
      path: 'src/Documents/Заказ/ObjectModule.bsl',
      line: 10,
      endLine: 25,
    });
    expect(parseFileReference('src/Module.bsl#L15')).toEqual({
      path: 'src/Module.bsl',
      line: 15,
      endLine: undefined,
    });
    expect(parseFileReference('../../etc/passwd')).toBeNull();
    expect(parseFileReference('https://code.1c.ai/test.bsl')).toBeNull();
    expect(parseFileReference('ПростоИдентификатор')).toBeNull();
  });

  it('renders inline code and markdown file links as clickable buttons', () => {
    const res = renderMarkdown(
      'Ошибка в `src/CommonModules/Общий/Module.bsl:18` и в [документе](src/Documents/Заказ/ObjectModule.bsl#L5).',
      'm1',
    );
    expect(res.html).toContain('class="file-link"');
    expect(res.html).toContain('data-file-path="src/CommonModules/Общий/Module.bsl"');
    expect(res.html).toContain('data-file-line="18"');
    expect(res.html).toContain('data-file-path="src/Documents/Заказ/ObjectModule.bsl"');
    expect(res.html).toContain('data-file-line="5"');
  });
});

describe('EditRollbackStack rollbackById', () => {
  it('rolls back a specific edit by ID and prevents duplicate rollback', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'naparnik-rbid-'));
    try {
      const tracker = new FileModificationTracker();
      const stack = new EditRollbackStack();
      const file = path.join(tmpDir, 'Test.bsl');
      await fs.writeFile(file, 'after', 'utf8');

      const entry = stack.push({
        fullPath: file,
        relativePath: 'Test.bsl',
        operation: 'edit',
        description: 'test edit',
        existedBefore: true,
        previousContent: 'before',
        newContent: 'after',
      });

      expect(stack.getById(entry.id)?.newContent).toBe('after');
      const r1 = await stack.rollbackById(entry.id, tracker);
      expect(r1.ok).toBe(true);
      expect(await fs.readFile(file, 'utf8')).toBe('before');
      expect(stack.size).toBe(0);

      // Second rollback of same ID is cleanly rejected
      const r2 = await stack.rollbackById(entry.id, tracker);
      expect(r2.ok).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
