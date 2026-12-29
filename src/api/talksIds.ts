import { createHash, randomUUID } from 'node:crypto';
import type { Memento } from 'vscode';

// Local to Kent. Neither credentials nor server session IDs belong here.
export class TalksIds {
  private readonly loading = new Map<string, Promise<string>>();

  constructor(private readonly storage?: Memento) {}

  get(base: string, kind: 'client' | 'project' | 'workspace', location = ''): Promise<string> {
    const scope = JSON.stringify([base, kind, location]);
    const key = 'kent.talks.id.' + createHash('sha256').update(scope).digest('hex');
    const cached = this.loading.get(key);
    if (cached) return cached;
    const value = this.load(key).catch(error => {
      this.loading.delete(key);
      throw error;
    });
    this.loading.set(key, value);
    return value;
  }

  private async load(key: string) {
    const saved = this.storage?.get<string>(key);
    if (typeof saved === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(saved)) return saved;
    const id = randomUUID();
    await this.storage?.update(key, id);
    return id;
  }
}
