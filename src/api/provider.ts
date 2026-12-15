import { createHash } from 'node:crypto';
import { NaparnikClient, NaparnikClientOptions } from './client';
import type { StreamEvent } from './sse';
import type {
  BudgetResponse, ConversationMessage, ConversationSource, SendMessageRequest,
} from './types';

export interface Capabilities {
  streaming: boolean;
  tools: boolean;
}

export interface Connection extends Capabilities {
  id: string;
  kind: 'naparnik' | 'openai';
  name: string;
  baseUrl: string;
  model: string;
}

export const DEFAULT_URL = 'https://code.1c.ai';

export function normalizeUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('Укажите полный адрес API, например https://example.org/v1');
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Нужен адрес HTTP(S) без логина, ключа, параметров и фрагмента.');
  }
  return url.href.replace(/\/+$/, '');
}

export function naparnikConnection(baseUrl = DEFAULT_URL): Connection {
  return {
    id: 'naparnik', name: 'Напарник', baseUrl: normalizeUrl(baseUrl),
    kind: 'naparnik', model: '', streaming: true, tools: true,
  };
}

// Editing an existing connection can change its model or destination.
export function providerIdentity({ id, baseUrl, model }: Connection): string {
  return createHash('sha256').update(JSON.stringify([id, baseUrl, model])).digest('hex');
}

export function modelLabel(p: Connection): string {
  return p.model && p.model !== p.name ? p.name + ' · ' + p.model : p.name;
}

export interface ProviderRequest extends SendMessageRequest {
  history?: ConversationMessage[];
}

export type CompletionOptions = Parameters<NaparnikClient['completeOnce']>[1];

export interface LlmProvider {
  readonly profile: Connection;
  getCapabilities(): Capabilities;
  validateConnection(signal?: AbortSignal): Promise<Capabilities>;
  listModels?(signal?: AbortSignal): Promise<string[]>;
  getUsage?(signal?: AbortSignal): Promise<BudgetResponse>;
  completeOnce: NaparnikClient['completeOnce'];
  streamMessage(
    id: string, request: ProviderRequest, signal?: AbortSignal, source?: ConversationSource,
  ): AsyncGenerator<StreamEvent, void, unknown>;
}

export class NaparnikProvider extends NaparnikClient implements LlmProvider {
  constructor(readonly profile: Connection, options: Omit<NaparnikClientOptions, 'getBaseUrl'>) {
    super({ ...options, getBaseUrl: () => profile.baseUrl });
  }

  getCapabilities(): Capabilities { return { streaming: true, tools: true }; }

  async validateConnection(signal?: AbortSignal): Promise<Capabilities> {
    await this.getBudget(signal);
    return this.getCapabilities();
  }

  getUsage(signal?: AbortSignal) { return this.getBudget(signal); }
}
