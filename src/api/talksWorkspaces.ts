import { createHash } from 'node:crypto';
import type { Memento } from 'vscode';

export interface WorkspaceFilter {
  uuids: string[];
  noWorkspace: boolean;
}

export interface WorkspaceOptions {
  workspaces: { uuid: string; name?: string | null; path?: string | null; conversations_total?: number }[];
  no_workspace_total?: number;
  current_workspace_uuid?: string | null;
}

function normalize(value?: Partial<WorkspaceFilter>): WorkspaceFilter {
  const ids = Array.isArray(value?.uuids) ? value.uuids.filter(id => typeof id === 'string' && id) : [];
  return { uuids: [...new Set(ids)], noWorkspace: value?.noWorkspace === true };
}

// Store only the selection. Workspace names and paths are fetched afresh.
export class TalksWorkspaces {
  private key?: string;
  private filter = normalize();
  constructor(private readonly storage?: Pick<Memento, 'get' | 'update'>) {}

  restore(base: string, token: string, previous?: WorkspaceFilter) {
    this.key = 'kent.talks.filter.' + createHash('sha256').update(JSON.stringify([base, token])).digest('hex');
    this.filter = normalize(previous ?? this.storage?.get<WorkspaceFilter>(this.key));
  }

  get selection() { return this.filter; }
  get count() { return this.filter.uuids.length + Number(this.filter.noWorkspace); }

  select(value: WorkspaceFilter) {
    const next = normalize(value);
    if (JSON.stringify(next) === JSON.stringify(this.filter)) return false;
    this.filter = next;
    if (this.key && this.storage) {
      void Promise.resolve(this.storage.update(this.key, this.count ? next : undefined)).catch(() => {});
    }
    return true;
  }

  suffix(separator: '?' | '&') {
    if (!this.count) return '';
    const query = new URLSearchParams();
    for (const id of this.filter.uuids) query.append('workspace_uuids', id);
    if (this.filter.noWorkspace) query.append('include_no_workspace', 'true');
    return separator + query.toString();
  }

  options(language: string) {
    return 'workspaces?ui_language=' + encodeURIComponent(language) +
      this.filter.uuids.map(id => '&workspace_uuids=' + encodeURIComponent(id)).join('');
  }
}
