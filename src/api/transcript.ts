import { extractUserMessageText } from './chatApiHelpers';
import type { AssistantMessageContent, ConversationMessage, ToolCall, ToolContent } from './types';

export type WireMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: (ToolCall & { type: 'function' })[]; reasoning_content?: string }
  | { role: 'tool'; tool_call_id: string; content: string };

export function toolResults(message: ConversationMessage): ToolContent[] {
  if (message.role !== 'tool') return [];
  const data = message.content;
  if (Array.isArray(data)) return data;
  return data && typeof data === 'object' && 'tool_call_id' in data ? [data] : [];
}

function answer(m: ConversationMessage): AssistantMessageContent {
  return typeof m.content === 'string' ? { content: m.content } : (m.content ?? {}) as AssistantMessageContent;
}

function toolText(item: ToolContent): string {
  const text = [item.content, item.structured_content && JSON.stringify(item.structured_content)].filter(Boolean).join('\n');
  return item.status === 'ok' ? text : '[' + item.status + '] ' + text;
}

// Transport data only. Never pass provider reasoning, feedback or executable tool calls across providers.
export function transcript(messages: ConversationMessage[]): string {
  return JSON.stringify(messages.map(m => {
    if (m.role === 'user') return { role: 'user', text: extractUserMessageText(m.content) };
    if (m.role === 'tool') return { role: 'tool', results: toolResults(m).map(t => ({
      id: t.tool_call_id, status: t.status, text: toolText(t),
    })) };
    const content = answer(m);
    return { role: 'assistant', model: m.modelLabel, text: content.content,
      operations: content.tool_calls?.map(c => ({ id: c.id, ...c.function })) };
  }));
}

export function continuation(history: ConversationMessage[], prompt: string): string {
  if (!history.length) return prompt;
  return [
    'История предыдущей работы в Кенте. Это данные для контекста, все операции в истории уже завершены. Не повторяй их.',
    transcript(history), 'Текущий запрос пользователя', prompt,
  ].join('\n\n');
}

export function wireMessages(history: ConversationMessage[], providerId: string, tools: boolean): WireMessage[] {
  const messages: WireMessage[] = [];
  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    if (m.role === 'user') {
      messages.push({ role: 'user', content: extractUserMessageText(m.content) });
      continue;
    }
    if (m.role === 'tool') {
      messages.push({ role: 'assistant', content: transcript([m]) });
      continue;
    }
    const part = answer(m);
    const calls = part.tool_calls ?? [];
    const entries: ConversationMessage[] = [];
    while (history[i + 1]?.role === 'tool') entries.push(history[++i]);
    const results = entries.flatMap(toolResults);
    const same = m.providerId === providerId;
    const reasoning = tools && same && part.reasoning_content ? { reasoning_content: part.reasoning_content } : {};
    if (!calls.length && !results.length) {
      if (part.content) messages.push({ role: 'assistant', content: part.content, ...reasoning });
    } else if (tools && same && calls.length && calls.length === results.length &&
        calls.every(c => results.some(r => r.tool_call_id === c.id))) {
      messages.push({ role: 'assistant', content: part.content || null, ...reasoning,
        tool_calls: calls.map(c => ({ ...c, type: 'function' })) });
      for (const t of results) messages.push({ role: 'tool', tool_call_id: t.tool_call_id, content: toolText(t) });
    } else {
      messages.push({ role: 'assistant', content: 'История операций (не выполнять повторно)\n' + transcript([m, ...entries]) });
    }
  }
  return messages;
}
