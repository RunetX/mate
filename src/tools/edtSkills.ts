import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { safe } from '../project/model';
import type { SkillDefinition } from '../skills/skillParser';

function success(data: unknown) {
  return { status: 'ok' as const, content: JSON.stringify(data, null, 2) };
}

function level(skill: SkillDefinition) {
  return skill.source === 'workspace' ? 'project' : 'bundle';
}

export async function edtSkills(skills: SkillDefinition[], args: Record<string, unknown>, root?: string) {
  const action = typeof args.action === 'string' ? args.action.toLowerCase() : '';
  if (!action.trim()) throw Error('action is required: list, read, create, reset');
  if (action === 'list') {
    return success(skills.map(s => ({
      skill_id: s.id, name: s.name, source: level(s), tools: [], description: s.description || undefined,
    })));
  }
  if (action === 'create' || action === 'reset') throw Error('Доступно перечисление и чтение навыков.');
  if (action !== 'read') throw Error(`Unknown action '${args.action}'. Expected one of: list, read, create, reset`);
  const id = args.skill_id;
  if (typeof id !== 'string' || !id.trim()) throw Error("skill_id is required for action 'read'");
  const skill = skills.find(s => s.id === id) ?? skills.find(s => s.id === id + '-workspace');
  const tool = typeof args.tool_id === 'string' && args.tool_id.trim() ? args.tool_id : undefined;
  if (!skill || tool) {
    throw Error(`Skill resource not found: skills/${id}/${tool ? 'tools/' + tool + '.json' : 'SKILL.md'}`);
  }
  // The original Skills.read returns the raw document including front matter.
  // Revalidate the registry entry at read time. No path comes from the model.
  const base = skill.source === 'workspace' ? root : path.dirname(skill.dirPath);
  if (!base) throw Error('Нет выбранного проекта.');
  const file = await safe(base, path.relative(base, skill.filePath));
  if (path.basename(file) !== 'SKILL.md' || path.relative(path.dirname(file), skill.dirPath) ||
      (skill.source === 'workspace' && path.relative(path.join(base, '.workmate/skills'), path.dirname(skill.dirPath)))) {
    throw Error('Недопустимый путь навыка.');
  }
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink > 1 || stat.size > 512 * 1024) throw Error('Ожидается файл навыка до 512 КБ без ссылок.');
  const content = await fs.readFile(file, 'utf8');
  if (Buffer.byteLength(content) > 512 * 1024 || content.includes('\0')) throw Error('Недопустимое содержимое навыка.');
  return success({
    skill_id: id, source: level(skill), path: skill.source === 'workspace' ? file : undefined,
    content,
  });
}
