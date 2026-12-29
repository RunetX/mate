import { beforeEmptyToolCode } from '../src/chat/autoContinuePolicy';
import type { UiMessage } from '../src/chat/protocol';
import { renderMarkdown, type MarkdownRenderResult, type RenderedCodeBlock } from './markdown';

export class MessageMarkdown {
  readonly codeBlocks = new Map<string, RenderedCodeBlock>();
  private cache = new Map<string, { source: string; result: MarkdownRenderResult }>();

  render(messages: readonly UiMessage[]) {
    // Each streaming update includes the entire conversation. Reuse unchanged
    // parts and keep only the code actions and cache for the current view.
    const previous = this.cache;
    this.cache = new Map();
    this.codeBlocks.clear();
    const renderPart = (key: string, source: string): string => {
      const cached = previous.get(key);
      const entry = cached?.source === source ? cached : { source, result: renderMarkdown(source, key) };
      this.cache.set(key, entry);
      for (const [id, block] of entry.result.codeBlocks) this.codeBlocks.set(id, block);
      return entry.result.html;
    };

    return messages.map((msg) => {
      const beforeBlock = msg.role === 'assistant' && !msg.streaming
        ? beforeEmptyToolCode(msg.content) : undefined;
      return {
        msg,
        body: renderPart(`${msg.role}-${msg.id}`, beforeBlock ?? msg.content),
        reasoning: msg.reasoningContent ? renderPart(`reasoning-${msg.id}`, msg.reasoningContent) : '',
        missingCall: beforeBlock !== undefined && !msg.toolCalls?.length,
      };
    });
  }
}
