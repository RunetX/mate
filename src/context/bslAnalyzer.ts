import { normalize1CKind } from './metadataParser';

export interface BslMethodSummary {
  name: string;
  kind: 'procedure' | 'function';
  isExport: boolean;
  directive?: string;
  startLine: number; // 1-based
  endLine: number; // 1-based
  signature: string;
}

export interface BslMetadataReference {
  kind: string;
  name: string;
  rawPrefix: string;
}

export interface BslCursorAnalysis {
  enclosingMethod?: BslMethodSummary;
  regions: string[]; // outermost first, at the cursor
  methods: BslMethodSummary[];
  referencedObjects: BslMetadataReference[];
}

const METHOD_START_RE =
  /^\s*(Процедура|Функция|Procedure|Function)\s+([А-Яа-яЁёA-Za-z_][А-Яа-яЁёA-Za-z0-9_]*)\s*\(([^)]*)\)\s*(Экспорт|Export)?/i;
const METHOD_END_RE =
  /^\s*(КонецПроцедуры|КонецФункции|EndProcedure|EndFunction)(?![А-Яа-яЁёA-Za-z0-9_])/i;
const DIRECTIVE_RE =
  /^\s*(&(НаКлиентеНаСервереБезКонтекста|НаСервереБезКонтекста|НаКлиентеНаСервере|НаСервере|НаКлиенте|AtClientAtServerNoContext|AtServerNoContext|AtClientAtServer|AtServer|AtClient))(?![А-Яа-яЁёA-Za-z0-9_])/i;

const METADATA_REF_RE =
  /(?<![А-Яа-яЁёA-Za-z0-9_])(Справочники|Документы|ОбщиеМодули|РегистрыСведений|РегистрыНакопления|РегистрыБухгалтерии|РегистрыРасчета|Перечисления|Отчеты|Обработки|Константы|ПланыОбмена|ПланыСчетов|ПланыВидовХарактеристик|ПланыВидовРасчета|БизнесПроцессы|Задачи|ЖурналыДокументов|Catalogs|Documents|CommonModules|InformationRegisters|AccumulationRegisters|AccountingRegisters|CalculationRegisters|Enums|Reports|DataProcessors|Constants|ExchangePlans|ChartsOfAccounts|ChartsOfCharacteristicTypes|ChartsOfCalculationTypes|BusinessProcesses|Tasks|DocumentJournals)\.([А-Яа-яЁёA-Za-z_][А-Яа-яЁёA-Za-z0-9_]*)/gi;

/** Only directives at the start of a line count. BSL string continuations start with |. */
export function enclosingRegions(lines: readonly string[], cursorLine: number): string[] {
  const regions: string[] = [];
  for (let i = 0; i < lines.length && i <= cursorLine; i++) {
    const line = lines[i];
    if (/^\s*#\s*(?:КонецОбласти|EndRegion)\s*(?:\/\/.*)?$/i.test(line)) {
      regions.pop();
    } else if (i < cursorLine) {
      const start = /^\s*#\s*(?:Область|Region)\s+([А-Яа-яЁёA-Za-z_][А-Яа-яЁёA-Za-z0-9_]*)\s*(?:\/\/.*)?$/i.exec(line);
      if (start) regions.push(start[1]);
    }
  }
  return regions;
}

/**
 * Lightweight BSL module analyzer (analog of 1C:EDT's `CodePartsProvider` + `RelatedEntities`):
 * identifies procedures/functions, compilation directives, enclosing method at cursor,
 * and referenced 1C metadata objects around the cursor.
 */
export function analyzeBslModule(text: string, cursorLine0Based?: number): BslCursorAnalysis {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const methods: BslMethodSummary[] = [];

  let pendingDirective: string | undefined;
  let current: {
    name: string;
    kind: 'procedure' | 'function';
    isExport: boolean;
    directive?: string;
    startLine: number;
    signature: string;
  } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const dirMatch = line.match(DIRECTIVE_RE);
    if (dirMatch) {
      pendingDirective = dirMatch[1];
      continue;
    }

    const startMatch = line.match(METHOD_START_RE);
    if (startMatch) {
      const kw = startMatch[1].toLowerCase();
      current = {
        name: startMatch[2],
        kind: kw === 'функция' || kw === 'function' ? 'function' : 'procedure',
        isExport: Boolean(startMatch[4]),
        directive: pendingDirective,
        startLine: i + 1,
        signature: line.trim(),
      };
      pendingDirective = undefined;
      continue;
    }

    if (current && METHOD_END_RE.test(line)) {
      methods.push({
        ...current,
        endLine: i + 1,
      });
      current = null;
      pendingDirective = undefined;
      continue;
    }

    // Clear stale directive if a non-comment, non-empty line occurs before method header
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('//') && !trimmed.startsWith('&') && !trimmed.startsWith('#')) {
      pendingDirective = undefined;
    }
  }

  if (current) {
    methods.push({
      ...current,
      endLine: lines.length,
    });
  }

  let enclosingMethod: BslMethodSummary | undefined;
  if (cursorLine0Based !== undefined) {
    const line1 = cursorLine0Based + 1;
    enclosingMethod = methods.find((m) => line1 >= m.startLine && line1 <= m.endLine);
  }

  // Extract metadata references in the enclosing method (or ±60 lines around cursor)
  let scanText = text;
  if (enclosingMethod) {
    scanText = lines.slice(enclosingMethod.startLine - 1, enclosingMethod.endLine).join('\n');
  } else if (cursorLine0Based !== undefined) {
    const from = Math.max(0, cursorLine0Based - 60);
    const to = Math.min(lines.length, cursorLine0Based + 30);
    scanText = lines.slice(from, to).join('\n');
  }

  const seen = new Set<string>();
  const referencedObjects: BslMetadataReference[] = [];
  for (const m of scanText.matchAll(METADATA_REF_RE)) {
    const rawPrefix = m[1];
    const name = m[2];
    const kind = normalize1CKind(rawPrefix);
    if (!kind) {
      continue;
    }
    const key = `${kind}.${name}`.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      referencedObjects.push({ kind, name, rawPrefix });
    }
  }

  return {
    enclosingMethod,
    regions: cursorLine0Based === undefined ? [] : enclosingRegions(lines, cursorLine0Based),
    methods,
    referencedObjects,
  };
}
