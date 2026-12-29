import type { ChatApiUserMessageContent, ConversationMessage } from './types';

interface AttachmentInfo {
  filename?: string;
  status: string;
}

// Metadata belongs to the page, never to persisted history or a model prompt.
// ModelRouter copies messages with a spread. A symbol survives that copy and
// is ignored by JSON serialization.
const attachmentLabels = Symbol('talks attachment labels');
type Message = ConversationMessage & { [attachmentLabels]?: Promise<string[]> };
export function historyAttachments(message: Message) {
  return message[attachmentLabels];
}

function pasteNames(instruction: unknown) {
  if (typeof instruction !== 'string') return [];
  const pattern = /\[((?:Вставочный блок|Pasted block) #\d+\.txt|(?:Вставлено|Pasted) ~[^\]]+#\d+)\]/g;
  return Array.from(instruction.matchAll(pattern), ([, name]) => name.endsWith('.txt') ? name : name + '.txt');
}

export function validAttachmentId(uuid: unknown): uuid is string {
  return typeof uuid === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(uuid);
}

export class TalksAttachments {
  private readonly cache = new Map<string, Promise<AttachmentInfo>>();

  constructor(readonly url: string, private readonly token: string, private readonly session: string,
    private readonly fetchImpl: typeof fetch, private readonly failed: (response: Response) => Promise<never>) {}

  matches(url: string, token: string, session: string) {
    return this.url === url && this.token === token && this.session === session;
  }

  private async load(uuid: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(15_000);
    const res = await this.fetchImpl(this.url + '/' + uuid, {
      method: 'GET', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { Authorization: this.token, 'Session-Id': this.session, 'Content-Type': 'application/json' },
    });
    if (!res.ok) return this.failed(res);
    const info = await res.json() as AttachmentInfo;
    signal?.throwIfAborted();
    // Keep neither the file nor the server's text preview in memory.
    return { filename: typeof info.filename === 'string' ? info.filename : undefined, status: info.status };
  }

  info(uuid: string, signal?: AbortSignal, refresh = false): Promise<AttachmentInfo> {
    if (!validAttachmentId(uuid)) return Promise.reject(Error('Некорректный UUID вложения.'));
    const cached = this.cache.get(uuid);
    if (!refresh && cached) return cached;
    const pending = this.load(uuid, signal).catch(error => {
      if (this.cache.get(uuid) === pending) this.cache.delete(uuid);
      throw error;
    });
    this.cache.set(uuid, pending);
    return pending;
  }

  hydrate(messages: Message[], signal?: AbortSignal) {
    for (const message of messages) {
      if (message?.role !== 'user') continue;
      const content = message.content as ChatApiUserMessageContent | null;
      const files = content?.attachments;
      if (!Array.isArray(files) || !files.length) continue;
      const names = pasteNames(content?.content?.instruction);
      message[attachmentLabels] = Promise.all(files.map(async (file, i) => {
        if (!validAttachmentId(file?.uuid)) return '';
        const info = await this.info(file.uuid, signal).catch(() => undefined);
        if (!info || info.status === 'error') return file.uuid;
        return names.length === files.length ? names[i] : info.filename || file.uuid;
      }));
    }
  }
}
