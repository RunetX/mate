import type { TalksRule, TalksRules } from '../api/types';
import { safe } from '../project/model';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

export interface WorkmateRuleFile {
  scope: 'global' | 'workspace';
  path: string;
  content: string;
}

export interface LoadedWorkmateRules {
  files: WorkmateRuleFile[];
  combinedPromptBlock: string;
}

const MAX_RULE_CHARS = 12_000;

async function readIfNonEmpty(filePath: string): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const trimmed = raw.replace(/^\uFEFF/, '').trim();
    if (!trimmed) {
      return undefined;
    }
    return trimmed.length > MAX_RULE_CHARS
      ? `${trimmed.slice(0, MAX_RULE_CHARS)}\n... [усечено до ${MAX_RULE_CHARS} символов]`
      : trimmed;
  } catch {
    return undefined;
  }
}

export function getDefaultGlobalRulesPath(homeDir = os.homedir()): string {
  return path.join(homeDir, '.mate', 'WORKMATE.md');
}

export function getDefaultWorkspaceRulesPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, 'WORKMATE.md');
}

/**
 * Loads hierarchical `WORKMATE.md` rules:
 * 1. Global: `~/.mate/WORKMATE.md` (fallbacks: `~/.naparnik/WORKMATE.md`, `~/.1c-workmate/WORKMATE.md`)
 * 2. Workspace: `<workspace>/WORKMATE.md` and/or `<workspace>/.mate/WORKMATE.md` (fallback `.naparnik/WORKMATE.md`)
 */
export async function loadWorkmateRules(
  workspaceRoot?: string,
  homeDir = os.homedir(),
  scoped = false,
): Promise<LoadedWorkmateRules> {
  const read = async (root: string, file: string) => {
    if (!scoped) return readIfNonEmpty(file);
    const filePath = await safe(root, path.relative(root, file)).catch(() => undefined);
    return filePath && readIfNonEmpty(filePath);
  };
  const files: WorkmateRuleFile[] = [];

  const globalCandidates = [
    path.join(homeDir, '.mate', 'WORKMATE.md'),
    path.join(homeDir, '.naparnik', 'WORKMATE.md'),
    path.join(homeDir, '.1c-workmate', 'WORKMATE.md'),
  ];
  for (const candidate of globalCandidates) {
    const content = await read(homeDir, candidate);
    if (content) {
      files.push({ scope: 'global', path: candidate, content });
      break;
    }
  }

  if (workspaceRoot) {
    const wsCandidates = [
      path.join(workspaceRoot, 'WORKMATE.md'),
      path.join(workspaceRoot, '.mate', 'WORKMATE.md'),
      path.join(workspaceRoot, '.naparnik', 'WORKMATE.md'),
    ];
    for (const candidate of wsCandidates) {
      const content = await read(workspaceRoot, candidate);
      if (content) {
        files.push({ scope: 'workspace', path: candidate, content });
      }
    }
  }

  if (files.length === 0) {
    return { files: [], combinedPromptBlock: '' };
  }

  const sections = files.map((f) => {
    const label = f.scope === 'global' ? 'Глобальные правила (WORKMATE.md)' : 'Правила проекта (WORKMATE.md)';
    return `### ${label}\n${f.content}`;
  });

  const combinedPromptBlock = [
    '<!-- WORKMATE_RULES -->',
    'Соблюдай следующие пользовательские правила проекта (WORKMATE.md):',
    '',
    sections.join('\n\n'),
    '<!-- /WORKMATE_RULES -->',
  ].join('\n');

  return { files, combinedPromptBlock };
}

function rule(file: TalksRule | undefined): TalksRule | null {
  if (!file?.content) return null;
  const value = file.content.trim();
  const header = value.startsWith('# Правила работы с 1С:Напарником') ||
    value.startsWith('# Workflow Tips for 1C:Workmate');
  return { path: file.path, content: header ? value.split('\n').slice(1).join('\n').trim() : value };
}

async function edtRule(root?: string): Promise<TalksRule | undefined> {
  if (!root) return;
  const file = await safe(root, '.workmate/WORKMATE.md').catch(() => undefined);
  if (!file) return;
  const content = await readIfNonEmpty(file);
  return content ? { path: file, content } : undefined;
}

/** VS Code has a single root for a folder; a selected component may provide a distinct project. */
export async function talksRules(loaded: LoadedWorkmateRules, root?: string, project?: string,
  projectName?: string, home = os.homedir()): Promise<TalksRules> {
  const common = await edtRule(home) ?? loaded.files.find(f => f.scope === 'global');
  const files = loaded.files.filter(f => f.scope === 'workspace');
  const workspace = await edtRule(root) ?? files[0];
  const component = root && project && project !== root
    ? await safe(root, path.relative(root, project)).catch(() => undefined) : undefined;
  const projectFile = await edtRule(component);
  const additions = files.filter(f => f !== workspace);
  const local = rule(projectFile ?? (additions.length ? {
    path: additions[0].path, content: additions.map(f => f.content).join('\n\n'),
  } : undefined));
  const name = projectName || (project && path.basename(project)) || (root && path.basename(root));
  return {
    common_rules: rule(common), workspace_rules: rule(workspace),
    projects_rules: name && local ? { [name]: local } : {},
  };
}
