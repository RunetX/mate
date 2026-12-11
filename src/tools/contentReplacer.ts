export interface MatchLocation {
  offset: number;
  length: number;
  startLine: number;
  endLine: number;
  preview: string;
}

export interface ReplaceResult {
  ok: boolean;
  newContent: string;
  strategy?: string;
  replacedCount: number;
  startLine?: number;
  endLine?: number;
  notFound?: boolean;
  multipleMatches?: boolean;
  matches?: MatchLocation[];
  error?: string;
}

interface RawMatch {
  offset: number;
  length: number;
  matchedText: string;
  reindentTarget?: string;
  reindentSource?: string;
}

interface ReplacementStrategy {
  name: string;
  findMatches(content: string, search: string): RawMatch[];
}

interface LineIndex {
  lines: string[];
  /** Start offset of each line in normalized `\n` content */
  starts: number[];
  /** End offset of each line (excluding `\n`) */
  ends: number[];
}

function buildLineIndex(text: string): LineIndex {
  const lines = text.split('\n');
  const starts: number[] = [];
  const ends: number[] = [];
  let pos = 0;
  for (let i = 0; i < lines.length; i++) {
    starts.push(pos);
    const end = pos + lines[i].length;
    ends.push(end);
    pos = end + 1;
  }
  return { lines, starts, ends };
}

function offsetToLine(lineIndex: LineIndex, offset: number): number {
  let lo = 0;
  let hi = lineIndex.starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineIndex.starts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

function normalizeWs(line: string): string {
  return line.trim().replace(/[ \t]+/g, ' ');
}

function getCommonIndent(lines: string[]): string {
  let minIndent: string | undefined;
  for (const line of lines) {
    if (line.trim().length === 0) {
      continue;
    }
    const m = line.match(/^[ \t]*/);
    const indent = m ? m[0] : '';
    if (minIndent === undefined || indent.length < minIndent.length) {
      minIndent = indent;
    }
  }
  return minIndent ?? '';
}

function dedentLines(lines: string[], indent: string): string[] {
  if (!indent) {
    return lines;
  }
  return lines.map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line));
}

function applyReindent(newText: string, sourceIndent: string, targetIndent: string): string {
  if (sourceIndent === targetIndent) {
    return newText;
  }
  const lines = newText.split('\n');
  return lines
    .map((line) => {
      if (line.trim().length === 0) {
        return line;
      }
      const stripped =
        sourceIndent && line.startsWith(sourceIndent) ? line.slice(sourceIndent.length) : line;
      return `${targetIndent}${stripped}`;
    })
    .join('\n');
}

function unescapeCommon(text: string): string {
  return text
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\\\/g, '\\');
}

function findExactOccurrences(content: string, needle: string): RawMatch[] {
  if (!needle) {
    return [];
  }
  const matches: RawMatch[] = [];
  let idx = 0;
  while (idx <= content.length) {
    const found = content.indexOf(needle, idx);
    if (found === -1) {
      break;
    }
    matches.push({ offset: found, length: needle.length, matchedText: needle });
    idx = found + Math.max(1, needle.length);
  }
  return matches;
}

function makeLineSpanMatch(lineIndex: LineIndex, startIdx: number, endIdx: number, content: string): RawMatch {
  const offset = lineIndex.starts[startIdx];
  const end = lineIndex.ends[endIdx];
  const length = end - offset;
  return {
    offset,
    length,
    matchedText: content.slice(offset, end),
  };
}

/**
 * 1. SimpleReplacer — exact substring match.
 */
const simpleStrategy: ReplacementStrategy = {
  name: 'simple',
  findMatches(content, search) {
    return findExactOccurrences(content, search);
  },
};

/**
 * 2. LineTrimmedReplacer — matches contiguous lines ignoring leading/trailing whitespace on each line.
 */
const lineTrimmedStrategy: ReplacementStrategy = {
  name: 'line_trimmed',
  findMatches(content, search) {
    const searchLines = search.split('\n');
    const idx = buildLineIndex(content);
    const n = searchLines.length;
    if (n === 0 || n > idx.lines.length) {
      return [];
    }
    const trimmedSearch = searchLines.map((l) => l.trim());
    const matches: RawMatch[] = [];
    for (let i = 0; i <= idx.lines.length - n; i++) {
      let ok = true;
      for (let j = 0; j < n; j++) {
        if (idx.lines[i + j].trim() !== trimmedSearch[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        matches.push(makeLineSpanMatch(idx, i, i + n - 1, content));
        i += n - 1;
      }
    }
    return matches;
  },
};

/**
 * 3. BlockAnchorReplacer — anchors on first and last lines of a >=3-line block with similarity check on middle lines.
 */
const blockAnchorStrategy: ReplacementStrategy = {
  name: 'block_anchor',
  findMatches(content, search) {
    const searchLines = search.split('\n');
    if (searchLines.length < 3) {
      return [];
    }
    const firstTrim = searchLines[0].trim();
    const lastTrim = searchLines[searchLines.length - 1].trim();
    if (!firstTrim || !lastTrim) {
      return [];
    }
    const idx = buildLineIndex(content);
    const n = searchLines.length;
    if (n > idx.lines.length) {
      return [];
    }

    const candidates: Array<{ start: number; score: number }> = [];
    for (let i = 0; i <= idx.lines.length - n; i++) {
      if (idx.lines[i].trim() !== firstTrim || idx.lines[i + n - 1].trim() !== lastTrim) {
        continue;
      }
      let similar = 0;
      const middleCount = n - 2;
      for (let j = 1; j < n - 1; j++) {
        if (normalizeWs(idx.lines[i + j]) === normalizeWs(searchLines[j])) {
          similar++;
        }
      }
      const score = middleCount > 0 ? similar / middleCount : 1;
      if (score >= 0.5) {
        candidates.push({ start: i, score });
      }
    }

    if (candidates.length === 0) {
      return [];
    }
    const maxScore = Math.max(...candidates.map((c) => c.score));
    return candidates
      .filter((c) => c.score === maxScore)
      .map((c) => makeLineSpanMatch(idx, c.start, c.start + n - 1, content));
  },
};

/**
 * 4. WhitespaceNormalizedReplacer — collapses internal tabs/spaces on each line.
 */
const whitespaceNormalizedStrategy: ReplacementStrategy = {
  name: 'whitespace_normalized',
  findMatches(content, search) {
    const searchLines = search.split('\n');
    const idx = buildLineIndex(content);
    const n = searchLines.length;
    if (n === 0 || n > idx.lines.length) {
      return [];
    }
    const normSearch = searchLines.map(normalizeWs);
    const matches: RawMatch[] = [];
    for (let i = 0; i <= idx.lines.length - n; i++) {
      let ok = true;
      for (let j = 0; j < n; j++) {
        if (normalizeWs(idx.lines[i + j]) !== normSearch[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        matches.push(makeLineSpanMatch(idx, i, i + n - 1, content));
        i += n - 1;
      }
    }
    return matches;
  },
};

/**
 * 5. IndentationFlexibleReplacer — compares dedented blocks and re-indents replacement to target base indent.
 */
const indentationFlexibleStrategy: ReplacementStrategy = {
  name: 'indentation_flexible',
  findMatches(content, search) {
    const searchLines = search.split('\n');
    const idx = buildLineIndex(content);
    const n = searchLines.length;
    if (n === 0 || n > idx.lines.length) {
      return [];
    }
    const searchIndent = getCommonIndent(searchLines);
    const dedentedSearch = dedentLines(searchLines, searchIndent);
    const matches: RawMatch[] = [];

    for (let i = 0; i <= idx.lines.length - n; i++) {
      const slice = idx.lines.slice(i, i + n);
      const targetIndent = getCommonIndent(slice);
      const dedentedSlice = dedentLines(slice, targetIndent);
      let ok = true;
      for (let j = 0; j < n; j++) {
        if (dedentedSlice[j] !== dedentedSearch[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const span = makeLineSpanMatch(idx, i, i + n - 1, content);
        span.reindentSource = searchIndent;
        span.reindentTarget = targetIndent;
        matches.push(span);
        i += n - 1;
      }
    }
    return matches;
  },
};

/**
 * 6. EscapeNormalizedReplacer — handles over-escaped `\n`, `\t`, `\"`, `\'` produced by LLMs.
 */
const escapeNormalizedStrategy: ReplacementStrategy = {
  name: 'escape_normalized',
  findMatches(content, search) {
    const unescaped = unescapeCommon(search);
    if (unescaped === search) {
      return [];
    }
    return findExactOccurrences(content, unescaped);
  },
};

/**
 * 7. TrimmedBoundaryReplacer — trims leading/trailing whitespace/blank lines from search block.
 */
const trimmedBoundaryStrategy: ReplacementStrategy = {
  name: 'trimmed_boundary',
  findMatches(content, search) {
    const trimmed = search.trim();
    if (!trimmed || trimmed === search) {
      return [];
    }
    const exact = findExactOccurrences(content, trimmed);
    if (exact.length > 0) {
      return exact;
    }
    return lineTrimmedStrategy.findMatches(content, trimmed);
  },
};

/**
 * 8. ContextAwareReplacer — matches blocks anchored by first/last non-empty lines with >=50% inner line overlap
 * (tolerating slightly different line count inside the block).
 */
const contextAwareStrategy: ReplacementStrategy = {
  name: 'context_aware',
  findMatches(content, search) {
    const searchLines = search.split('\n');
    const nonEmptySearch = searchLines.map((l) => l.trim()).filter((l) => l.length > 0);
    if (nonEmptySearch.length < 3) {
      return [];
    }
    const firstAnchor = nonEmptySearch[0];
    const lastAnchor = nonEmptySearch[nonEmptySearch.length - 1];
    const innerSearch = nonEmptySearch.slice(1, -1);
    const idx = buildLineIndex(content);
    const maxSpan = Math.max(searchLines.length + 5, Math.ceil(searchLines.length * 1.5));

    const matches: RawMatch[] = [];
    for (let start = 0; start < idx.lines.length; start++) {
      if (idx.lines[start].trim() !== firstAnchor) {
        continue;
      }
      const endLimit = Math.min(idx.lines.length - 1, start + maxSpan);
      for (let end = start + 2; end <= endLimit; end++) {
        if (idx.lines[end].trim() !== lastAnchor) {
          continue;
        }
        const innerTarget = new Set(
          idx.lines
            .slice(start + 1, end)
            .map((l) => normalizeWs(l))
            .filter((l) => l.length > 0),
        );
        let hits = 0;
        for (const s of innerSearch) {
          if (innerTarget.has(normalizeWs(s))) {
            hits++;
          }
        }
        if (innerSearch.length > 0 && hits / innerSearch.length >= 0.5) {
          matches.push(makeLineSpanMatch(idx, start, end, content));
          start = end;
          break;
        }
      }
    }
    return matches;
  },
};

const STRATEGIES: ReplacementStrategy[] = [
  simpleStrategy,
  indentationFlexibleStrategy,
  lineTrimmedStrategy,
  whitespaceNormalizedStrategy,
  escapeNormalizedStrategy,
  trimmedBoundaryStrategy,
  blockAnchorStrategy,
  contextAwareStrategy,
];

function toMatchLocations(lineIndex: LineIndex, matches: RawMatch[]): MatchLocation[] {
  return matches.map((m) => {
    const startLine = offsetToLine(lineIndex, m.offset);
    const endOffset = m.length > 0 ? m.offset + m.length - 1 : m.offset;
    const endLine = offsetToLine(lineIndex, endOffset);
    const firstLine = m.matchedText.split('\n')[0] ?? '';
    const preview = firstLine.trim().slice(0, 120);
    return {
      offset: m.offset,
      length: m.length,
      startLine,
      endLine,
      preview,
    };
  });
}

function restoreFormatting(normalized: string, hasBom: boolean, eol: '\r\n' | '\n'): string {
  const withEol = eol === '\r\n' ? normalized.replace(/\n/g, '\r\n') : normalized;
  return hasBom ? `\uFEFF${withEol}` : withEol;
}

/**
 * Replaces `oldText` with `newText` in `originalContent` using an 8-strategy fallback cascade
 * modeled after 1C:EDT's `ContentReplacer`, while preserving UTF-8 BOM and CRLF/LF line endings.
 */
export function replaceContent(
  originalContent: string,
  oldText: string,
  newText: string,
  replaceAll = false,
): ReplaceResult {
  const hasBom = originalContent.startsWith('\uFEFF');
  const body = hasBom ? originalContent.slice(1) : originalContent;
  const eol: '\r\n' | '\n' = body.includes('\r\n') ? '\r\n' : '\n';

  const normContent = body.replace(/\r\n/g, '\n');
  const normOld = oldText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const normNew = newText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

  if (normOld.length === 0) {
    if (normContent.length === 0) {
      const restored = restoreFormatting(normNew, hasBom, eol);
      const lineCount = normNew ? normNew.split('\n').length : 1;
      return {
        ok: true,
        newContent: restored,
        strategy: 'empty_file',
        replacedCount: 1,
        startLine: 1,
        endLine: lineCount,
      };
    }
    return {
      ok: false,
      newContent: originalContent,
      replacedCount: 0,
      notFound: true,
      error:
        'Параметр old_text не может быть пустым для непустого файла. Укажите точный фрагмент для замены или используйте write_file.',
    };
  }

  if (normOld === normNew) {
    return {
      ok: false,
      newContent: originalContent,
      replacedCount: 0,
      error: 'Параметры old_text и new_text идентичны — изменений нет.',
    };
  }

  const lineIndex = buildLineIndex(normContent);

  for (const strategy of STRATEGIES) {
    const rawMatches = strategy.findMatches(normContent, normOld);
    if (rawMatches.length === 0) {
      continue;
    }

    if (rawMatches.length > 1 && !replaceAll) {
      const locations = toMatchLocations(lineIndex, rawMatches);
      const summary = locations
        .slice(0, 10)
        .map((loc) => `строки ${loc.startLine}-${loc.endLine}: ${loc.preview}`)
        .join('\n');
      return {
        ok: false,
        newContent: originalContent,
        strategy: strategy.name,
        replacedCount: 0,
        multipleMatches: true,
        matches: locations,
        error: `Найдено несколько совпадений (${rawMatches.length}, стратегия ${strategy.name}). Добавьте больше окружающего контекста в old_text или передайте replace_all: true:\n${summary}`,
      };
    }

    // Apply replacements from end to start so offsets remain valid
    let updated = normContent;
    const sortedDesc = [...rawMatches].sort((a, b) => b.offset - a.offset);
    for (const m of sortedDesc) {
      const replacement =
        m.reindentSource !== undefined && m.reindentTarget !== undefined
          ? applyReindent(normNew, m.reindentSource, m.reindentTarget)
          : normNew;
      updated = updated.slice(0, m.offset) + replacement + updated.slice(m.offset + m.length);
    }

    const firstMatch = rawMatches[0];
    const startLine = offsetToLine(lineIndex, firstMatch.offset);
    const addedLines = normNew.split('\n').length;
    const endLine = startLine + Math.max(0, addedLines - 1);

    return {
      ok: true,
      newContent: restoreFormatting(updated, hasBom, eol),
      strategy: strategy.name,
      replacedCount: rawMatches.length,
      startLine,
      endLine,
    };
  }

  return {
    ok: false,
    newContent: originalContent,
    replacedCount: 0,
    notFound: true,
    error:
      'Указанный фрагмент old_text не найден в файле ни одной из 8 стратегий сопоставления. Перечитайте файл через read_file и уточните old_text.',
  };
}
