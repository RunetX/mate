import { afterEach, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import { analyzeBslModule } from '../src/context/bslAnalyzer';
import { findEnclosingBslProcedure } from '../src/context/editorContext';
import { NaparnikInlineCompletionProvider } from '../src/editor/inlineCompletion';

const editor = vi.hoisted(() => ({
  mode: 'manual', activeTextEditor: {} as unknown, executeCommand: vi.fn(),
}));
vi.mock('vscode', () => ({
  window: editor, commands: editor,
  workspace: {
    getConfiguration: () => ({
      get: (key: string, fallback: unknown) => key === 'inlineCompletion.mode' ? editor.mode : fallback,
    }),
  },
  InlineCompletionTriggerKind: { Invoke: 0, Automatic: 1 },
  Position: class { constructor(public line: number, public character: number) {} },
  Range: class { constructor(public start: vscode.Position, public end: vscode.Position) {} },
  InlineCompletionList: class { constructor(public items: vscode.InlineCompletionItem[]) {} },
  InlineCompletionItem: class { constructor(public insertText: string) {} },
}));

afterEach(() => {
  editor.mode = 'manual';
  vi.resetAllMocks();
  vi.useRealTimers();
});

it('вычисляет вложенность областей у курсора и границы русской процедуры без соседних блоков', () => {
  const lines = [
    '\uFEFF#Область Общая // раздел', '  #rEgion Inner', '// #КонецОбласти',
    'Процедура Тест()', '  |#Область Строка', 'КонецПроцедуры // Тест',
    '#EndRegion', '#Область Соседняя', '   ', '#КонецОбласти', '#КонецОбласти', 'После = 1;',
  ];
  const at = (line: number) => analyzeBslModule(lines.join('\r\n'), line).regions;
  expect(at(4)).toEqual(['Общая', 'Inner']);
  expect(at(6)).toEqual(['Общая']);
  expect(at(8)).toEqual(['Общая', 'Соседняя']);
  expect(at(11)).toEqual([]);
  expect(findEnclosingBslProcedure(lines, 4)?.endLine).toBe(5);
  expect(findEnclosingBslProcedure(lines, 8)).toBeUndefined();
});

function setup() {
  const position = { line: 46, character: 5, isEqual: (p: unknown) => position === p } as vscode.Position;
  const doc = {
    languageId: 'bsl', version: 1, region: 'Внешняя', lineCount: 47, uri: 'Module.bsl',
    lineAt: () => ({ text: 'Тест(' }),
    getText(range?: vscode.Range) {
      if (range) return range.end === position ? 'Тест(' : '';
      return `#Область ${this.region}\n#Region Inner\nПроцедура ВыполнитьТест()\n${'\n'.repeat(43)}Тест(`;
    },
  };
  editor.activeTextEditor = { document: doc, selection: { active: position } };
  const completeOnce = vi.fn().mockResolvedValue({ text: 'Результат);' });
  const hasToken = vi.fn(async () => true);
  const provider = new NaparnikInlineCompletionProvider(
    { completeOnce, signal: new AbortController().signal, profile: { id: 'test' } } as never,
    { hasToken } as never,
  );
  const suggest = (triggerKind = 0) => provider.provideInlineCompletionItems(
    doc as unknown as vscode.TextDocument, position, { triggerKind, selectedCompletionInfo: undefined },
    { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
  );
  return { provider, completeOnce, hasToken, suggest, doc };
}

it('учитывает область вне фрагмента запроса и различает одинаковый код в разных областях', async () => {
  const { completeOnce, doc, suggest } = setup();
  await suggest();
  await suggest();
  expect(completeOnce).toHaveBeenCalledOnce();
  expect(completeOnce.mock.calls[0][0]).toContain('Внешняя → Inner');
  doc.region = 'Новая';
  doc.version++;
  await suggest();
  expect(completeOnce).toHaveBeenCalledTimes(2);
  expect(completeOnce.mock.calls[1][0]).toContain('Новая → Inner');
});

it('ручной запрос разрешает ровно одну подсказку и не запускает следующую после принятия', async () => {
  const { provider, hasToken, doc, suggest } = setup();
  editor.executeCommand.mockImplementation(async () => {
    expect(await suggest(1)).toBeDefined();
    doc.version++;
    expect(await suggest(1)).toBeUndefined();
  });
  await provider.triggerManual();
  expect(await suggest(1)).toBeUndefined();
  expect(hasToken).toHaveBeenCalledOnce();
});

it('сбрасывает активный запрос и не кэширует ответ при смене режима или версии документа', async () => {
  const { provider, completeOnce, doc, suggest } = setup();
  completeOnce.mockImplementationOnce(() => {
    provider.reset();
    return { text: 'old' };
  });
  expect(await suggest()).toBeUndefined();
  expect(completeOnce.mock.calls[0][1].signal.aborted).toBe(true);
  completeOnce.mockImplementationOnce(() => {
    doc.version++;
    return { text: 'obsolete' };
  });
  expect(await suggest()).toBeUndefined();
  expect((await suggest())?.items[0].insertText).toBe('Результат);');
  expect(completeOnce).toHaveBeenCalledTimes(3);
});

it('в авторежиме ждёт паузу и отбрасывает отменённый запрос до обращения к модели', async () => {
  vi.useFakeTimers();
  editor.mode = 'auto';
  const { provider, completeOnce, suggest } = setup();
  const old = suggest(1);
  await vi.advanceTimersByTimeAsync(500);
  expect(completeOnce).not.toHaveBeenCalled();
  provider.reset();
  await vi.advanceTimersByTimeAsync(100);
  expect(await old).toBeUndefined();
  expect(completeOnce).not.toHaveBeenCalled();
  const next = suggest(1);
  await vi.advanceTimersByTimeAsync(600);
  expect(await next).toBeDefined();
  expect(completeOnce).toHaveBeenCalledOnce();
});
