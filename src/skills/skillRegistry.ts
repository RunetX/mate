import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { safe } from '../project/model';
import { parseSkillMd, SkillDefinition, SkillSource } from './skillParser';

async function loadSkillsFromDir(baseDir: string, source: SkillSource, root?: string, model = false): Promise<SkillDefinition[]> {
  const results: SkillDefinition[] = [];
  let entries;
  try {
    if (root) await safe(root, path.relative(root, baseDir) || '.');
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
      if (model) {
        const stat = await fs.lstat(filePath);
        if (!stat.isFile() || stat.nlink > 1 || stat.size > 512 * 1024) continue;
      }
      const raw = await fs.readFile(filePath, 'utf8');
      const skill = parseSkillMd(model ? raw.replaceAll('\r\n', '\n') : raw, { id: entry.name, dirPath, filePath, source });
      if (model) {
        const header = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)?.[1];
        const display = header && /^display_name:[ \t]*(.+)$/m.exec(header)?.[1].trim();
        if (display) skill.name = display;
      }
      results.push(skill);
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
  constructor(private readonly builtinSkillsDir: string, private readonly edtCommonDir?: string) {}

  // The model-facing catalog is independent of Kent's command palette. EDT seeds
  // its common directory before discovery. Keep those defaults in the extension,
  // without creating or overwriting files in the user's home directory.
  async listEdtSkills(root?: string) {
    const dir = this.edtCommonDir ?? path.resolve(this.builtinSkillsDir, '../edt/skills');
    const common = await loadSkillsFromDir(dir, 'builtin', dir, true);
    if (!this.edtCommonDir) {
      // The first EDT Glob lists the newly seeded SKILL.md files newest first.
      const order = ['element', 'explain', 'review', 'docstring'];
      common.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    }
    const workspace = root ? await loadSkillsFromDir(path.join(root, '.workmate/skills'), 'workspace', root, true) : [];
    const collisions = new Set(common.filter(c => workspace.some(w => c.id === w.id)).map(c => c.id));
    return [...common, ...workspace].map(s => ({
      ...s, id: collisions.has(s.id) ? s.id + (s.source === 'workspace' ? '-workspace' : '-common') : s.id,
    }));
  }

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
