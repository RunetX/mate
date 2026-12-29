import { ChatApiCodeAttachment, ChatApiUserMessageContent, ConversationMessage } from './types';

function formatCodeAttachment(att: ChatApiCodeAttachment): string {
  const code = typeof att.content === 'string' ? att.content : '';
  if (!code.trim()) {
    return '';
  }
  const header = att.path ? `Файл \`${att.path}\`:\n` : '';
  const lang = att.path?.toLowerCase().endsWith('.bsl') || att.path?.toLowerCase().endsWith('.os') ? 'bsl' : '';
  return `${header}\`\`\`${lang}\n${code}\n\`\`\``;
}

/**
 * Extracts readable user prompt text from both `/public/v1` (`string`)
 * and `/chat_api/v1` (`{ content: { instruction, code[] }, tools }`) message formats.
 */
export function extractUserMessageText(content: ConversationMessage['content']): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    return '';
  }

  const userObj = content as ChatApiUserMessageContent;
  const inner = userObj.content && typeof userObj.content === 'object' ? userObj.content : undefined;
  const instruction =
    typeof inner?.instruction === 'string'
      ? inner.instruction
      : typeof userObj.instruction === 'string'
        ? userObj.instruction
        : undefined;

  const codeItems = Array.isArray(inner?.code)
    ? inner.code
    : Array.isArray(userObj.code)
      ? userObj.code
      : [];

  if (instruction !== undefined || codeItems.length > 0) {
    const parts: string[] = [];
    for (const att of codeItems) {
      const formatted = formatCodeAttachment(att);
      if (formatted) {
        parts.push(formatted);
      }
    }
    if (instruction && instruction.trim()) {
      parts.push(instruction);
    }
    return parts.join('\n\n');
  }

  return JSON.stringify(content);
}

/**
 * When a `/chat_api/v1` conversation contains forked/regenerated branches,
 * traces the linear active branch ending at `currentBranchUuid` via `parent_uuid`.
 * Falls back to the original array when linear or when `currentBranchUuid` is absent.
 */
export function selectActiveBranchMessages(
  messages: ConversationMessage[],
  currentBranchUuid?: string | null,
): ConversationMessage[] {
  if (!currentBranchUuid || messages.length === 0) {
    return messages;
  }

  const byUuid = new Map<string, ConversationMessage>();
  for (const m of messages) {
    if (m.uuid) {
      byUuid.set(m.uuid, m);
    }
  }

  const tip = byUuid.get(currentBranchUuid);
  if (!tip) {
    return messages;
  }

  const branch: ConversationMessage[] = [];
  const visited = new Set<string>();
  let cur: ConversationMessage | undefined = tip;
  while (cur && !visited.has(cur.uuid)) {
    visited.add(cur.uuid);
    branch.push(cur);
    cur = cur.parent_uuid ? byUuid.get(cur.parent_uuid) : undefined;
  }

  branch.reverse();
  return branch;
}

// Fresh talks history, with no explicit local branch selection. ChatClient first
// normalizes the server anchor to its user message. The active branch then walks
// down the last loaded child of each parent, in response order (not timestamp).
export function selectTalksBranchMessages(messages: ConversationMessage[], current?: string | null) {
  const byId = new Map<string, ConversationMessage>();
  const lastChild = new Map<string, ConversationMessage>();
  for (const message of messages) {
    if (message.uuid) byId.set(message.uuid, message);
    if (message.parent_uuid) lastChild.set(message.parent_uuid, message);
  }
  if (!lastChild.size && !current) return messages;
  const start = current ? byId.get(current) : messages.at(-1);
  if (!start) return messages;
  const visited = new Set<string>();
  let anchor: ConversationMessage | undefined = start;
  while (current && anchor && anchor.role !== 'user' && anchor.parent_uuid && !visited.has(anchor.uuid)) {
    visited.add(anchor.uuid);
    anchor = byId.get(anchor.parent_uuid);
  }
  let tip = anchor?.role === 'user' ? anchor : start;
  visited.clear();
  for (;;) {
    visited.add(tip.uuid);
    const child = lastChild.get(tip.uuid);
    if (!child || visited.has(child.uuid)) break;
    tip = child;
  }
  return selectActiveBranchMessages(messages, tip.uuid);
}
