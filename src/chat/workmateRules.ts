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
): Promise<LoadedWorkmateRules> {
  const files: WorkmateRuleFile[] = [];

  const globalCandidates = [
    path.join(homeDir, '.mate', 'WORKMATE.md'),
    path.join(homeDir, '.naparnik', 'WORKMATE.md'),
    path.join(homeDir, '.1c-workmate', 'WORKMATE.md'),
  ];
  for (const candidate of globalCandidates) {
    const content = await readIfNonEmpty(candidate);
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
      const content = await readIfNonEmpty(candidate);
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
