import type { CompactResponse } from '../api/types';
import type { CompactStatus } from './protocol';

// The chat must also unlock if the transport doesn't settle after abort.
export async function waitForTalksCompact(request: Promise<CompactResponse>, operation: AbortController) {
  const { signal } = operation;
  const timer = setTimeout(() => operation.abort(), 240_000);
  try {
    return await Promise.race([request, new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    })]);
  } finally {
    clearTimeout(timer);
  }
}

// ChatPage._finishCompactPhase in chat-page.b85296a9.js. A completed
// command does not necessarily mean the server reduced the context.
export function talksCompactResult(response?: CompactResponse): CompactStatus & { tokenCount?: number } {
  if (response?.success === false) {
    return { phase: 'warning', message: 'Для этого диалога уже выполняется сжатие.' };
  }
  const result = response?.result;
  if (response?.success === true && result?.status === 'COMPACT_LIMITED') {
    return { phase: 'warning', message: 'Контекст слишком мал для сжатия.' };
  }
  if (response?.success !== true || result?.status !== 'COMPACT_FINISHED') {
    return { phase: 'error', message: 'Сервис не подтвердил результат сжатия. Счётчик не изменён.' };
  }
  const before = Number(result.input_token_count);
  const after = Number(result.result_token_count);
  if (!(Number.isFinite(before) && Number.isFinite(after) && before > after && after > 100)) {
    return { phase: 'warning', message: 'Сжимать нечего. История не изменилась или уже устарела.' };
  }
  return {
    phase: 'done', tokenCount: after,
    message: `Контекст сжат с ${before.toLocaleString('ru-RU')} до ${after.toLocaleString('ru-RU')} токенов.`,
  };
}
