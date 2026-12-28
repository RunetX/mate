import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { safe } from '../project/model';
import { parseSkillMd, SkillDefinition, SkillSource } from './skillParser';

async function loadSkillsFromDir(baseDir: string, source: SkillSource, root?: string): Promise<SkillDefinition[]> {
  const results: SkillDefinition[] = [];
  let entries;
  try {
    if (root) await safe(root, path.relative(root, baseDir));
    entries = await fs.readdir(baseDir, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of entries) {
    // Review rules are prompt data and must never appear as an executable slash command.
    if (!entry.isDirectory() || entry.name === 'background-analysis-rules') {
      continue;
    }
    const dirPath = path.join(baseDir, entry.name);
    const filePath = path.join(dirPath, 'SKILL.md');
    try {
      if (root) await safe(root, path.relative(root, filePath));
      const raw = await fs.readFile(filePath, 'utf8');
      results.push(
        parseSkillMd(raw, {
          id: entry.name,
          dirPath,
          filePath,
          source,
        }),
      );
    } catch {
      // Directory without SKILL.md — skip
    }
  }

  return results;
}

/**
 * Loads built-in skills from `<extension>/media/skills/` and optional project overrides
 * from `<workspaceRoot>/.mate/skills/` (with backward-compatible fallback to `.naparnik/skills/`).
 */
export class SkillRegistry {
  constructor(private readonly builtinSkillsDir: string) {}

  public async listSkills(workspaceRoot?: string, talks = false): Promise<SkillDefinition[]> {
    const map = new Map<string, SkillDefinition>();

    const builtins = await loadSkillsFromDir(this.builtinSkillsDir, 'builtin');
    for (const skill of builtins) {
      map.set(skill.name, skill);
    }

    if (workspaceRoot) {
      for (const relDir of [
        path.join('.naparnik', 'skills'),
        path.join('.mate', 'skills'),
        ...(talks ? [path.join('.workmate', 'skills')] : []),
      ]) {
        const workspaceDir = path.join(workspaceRoot, relDir);
        const custom = await loadSkillsFromDir(workspaceDir, 'workspace', talks ? workspaceRoot : undefined);
        for (const skill of custom) {
          map.set(skill.name, skill);
        }
      }
    }

    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  }

  public async getSkill(name: string, workspaceRoot?: string, talks = false): Promise<SkillDefinition | undefined> {
    const all = await this.listSkills(workspaceRoot, talks);
    return all.find((s) => s.name === name || s.id === name);
  }
}
