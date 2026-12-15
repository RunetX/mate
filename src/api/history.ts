import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ConversationDetails, ConversationMessage, ConversationSource, ConversationSummary } from './types';

export interface RemoteBranch {
  baseUrl: string;
  source: ConversationSource;
  id: string;
  tip: string | null;
  /** Number of local messages already acknowledged on this branch. */
  synced: number;
}

export interface Thread extends ConversationDetails {
  local: boolean;
  last_activity: string;
  remote?: RemoteBranch;
  summary?: { text: string; count: number };
}

export function preview(t: Thread): ConversationSummary {
  return {
    uuid: t.uuid, title: t.title, create_time: t.create_time, last_activity: t.last_activity,
    local: true, linked: !!t.remote,
  };
}

export function contextFrom(t: Thread, from = 0): ConversationMessage[] {
  if (!t.summary || t.summary.count <= from) return t.messages.slice(from);
  return [{
    role: 'user', uuid: 'summary', parent_uuid: null, content: 'Сводка прошлых сообщений\n' + t.summary.text,
  }, ...t.messages.slice(t.summary.count)];
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function historyPath(storage: string, project: string | undefined): string | undefined {
  if (!project) return undefined;
  const root = path.resolve(project);
  return path.join(storage, 'chats', digest(process.platform === 'win32' ? root.toLowerCase() : root));
}

// A store belongs to one project. Native-only conversations stay transient until the first switch.
export class ThreadStore {
  private readonly cache = new Map<string, Thread>();
  private queue: Promise<void> = Promise.resolve();
  constructor(readonly directory?: string) {}

  private file(id: string) { return path.join(this.directory!, digest(id) + '.json'); }

  async get(id: string): Promise<Thread | undefined> {
    await this.queue;
    const cached = this.cache.get(id);
    if (cached || !this.directory) return cached;
    try {
      const data = JSON.parse(await fs.readFile(this.file(id), 'utf8')) as Thread;
      if (data.uuid !== id || !data.local || !Array.isArray(data.messages)) throw new Error('Повреждён диалог Кента');
      this.cache.set(id, data);
      return data;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    }
  }

  async list(): Promise<Thread[]> {
    await this.queue;
    if (this.directory) {
      const entries = await fs.readdir(this.directory).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return [];
        throw e;
      });
      const known = new Set([...this.cache.keys()].map(k => digest(k) + '.json'));
      for (const name of entries) {
        if (known.has(name) || !/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const raw = await fs.readFile(path.join(this.directory, name), 'utf8');
        try {
          const data = JSON.parse(raw) as Thread;
          if (data.local && Array.isArray(data.messages) && digest(data.uuid) + '.json' === name) {
            this.cache.set(data.uuid, data);
          }
        } catch {
          // A single unreadable conversation must not obscure the rest of the history.
          console.warn('Кент: пропущен повреждённый файл истории', name);
        }
      }
    }
    return [...this.cache.values()].filter(t => t.local);
  }

  private enqueue(operation: () => Promise<void>) {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {});
    return result;
  }

  save(thread: Thread): Promise<void> {
    this.cache.set(thread.uuid, thread);
    if (!this.directory || !thread.local) return Promise.resolve();
    const file = this.file(thread.uuid);
    const json = JSON.stringify(thread, (key, value) => key === 'reasoning_content' ? undefined : value);
    return this.enqueue(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const temp = file + '.' + randomUUID() + '.tmp';
      try {
        await fs.writeFile(temp, json, { flag: 'wx', mode: 0o600 });
        await fs.rename(temp, file);
      } finally {
        await fs.rm(temp, { force: true });
      }
    });
  }

  remove(id: string): Promise<void> {
    this.cache.delete(id);
    return this.enqueue(async () => {
      if (this.directory) await fs.rm(this.file(id), { force: true });
    });
  }
}
