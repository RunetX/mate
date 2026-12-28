export const DEFAULT_MAX_AUTO_CONTINUES = 2;

const MAX_CANDIDATE_LENGTH = 1024;

// Keep the original transcript. Only an empty, standalone trailing block can indicate a stall.
export function beforeEmptyToolCode(text: string): string | undefined {
  const block = /(?:^|\n)[ \t]*<tool_code>\s*<\/tool_code>\s*$/i.exec(text);
  if (!block) return undefined;
  const before = text.slice(0, block.index).trimEnd();
  if (before.endsWith('?') || /^(?:[ \t]*```|[ \t]*~~~)|<tool_code\b/im.test(before)) return undefined;
  return before;
}

const CONTINUATION_MARKERS = [
  'сейчас проверю',
  'сейчас посмотрю',
  'сейчас изучу',
  'сейчас открою',
  'сейчас выполню',
  'сейчас проанализирую',
  'далее проверю',
  'далее выполню',
  'далее посмотрю',
  'теперь проверю',
  'теперь посмотрю',
  'теперь выполню',
  'давай проверю',
  'давайте проверим',
  'следующий шаг',
  'продолжу анализ',
  "i'll continue",
  'i will continue',
  'let me now',
  'let me continue',
  "i'll now",
  'i will now',
  "next, i'll",
  "next i'll",
  "now i'll",
  'now let me',
  "i'll proceed",
  "let's continue",
  'next step is',
  'the next step',
];

/**
 * Port of 1C:EDT's `AutoContinuePolicy`: detects when an assistant paused mid-task with an
 * intent-to-continue message (e.g. "Сейчас проверю...") without actually emitting a tool call.
 */
export function shouldAutoContinue(
  assistantText: string,
  hasToolCalls: boolean,
  autoContinueCount: number,
  maxAutoContinues = DEFAULT_MAX_AUTO_CONTINUES,
): boolean {
  if (hasToolCalls || maxAutoContinues <= 0 || autoContinueCount >= maxAutoContinues) {
    return false;
  }
  const trimmed = assistantText.trim();
  if (/<tool_code\b/i.test(trimmed)) {
    return beforeEmptyToolCode(assistantText) !== undefined;
  }
  if (!trimmed || trimmed.length > MAX_CANDIDATE_LENGTH) {
    return false;
  }
  // Do not auto-continue if assistant asked the user a direct question
  if (trimmed.endsWith('?')) {
    return false;
  }

  const lower = trimmed.toLowerCase();
  if (CONTINUATION_MARKERS.some((marker) => lower.includes(marker))) {
    return true;
  }

  // Also detect trailing colon indicating an unfinished lead-in ("Проверю следующие файлы:")
  if (trimmed.endsWith(':') && trimmed.length < 300) {
    return true;
  }

  return false;
}
