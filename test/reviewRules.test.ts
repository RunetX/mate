import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ensureReviewRules, loadReviewRules } from '../src/analysis/reviewRules';
import { SkillRegistry } from '../src/skills/skillRegistry';
import { renderSkillPrompt } from '../src/skills/skillRenderer';

it('объединяет только текст правил, не перезаписывает их и не запускает директивы из правил', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-rules-'));
  try {
    const home = path.join(temp, 'home');
    const project = path.join(temp, 'src');
    const globalFile = await ensureReviewRules(home);
    const projectFile = await ensureReviewRules(project);
    expect(await loadReviewRules(project, home)).toBe('');
    await fs.appendFile(globalFile, '- Не отмечай отладочные сообщения.\n');
    await fs.writeFile(projectFile,
      "\uFEFF---\r\nname: background-analysis-rules\r\n---\r\n<!-- скрыто -->\r\n- Проверяй циклы.\r\n!tool('example')\r\n");
    await ensureReviewRules(project);
    const rules = await loadReviewRules(project, home);
    expect(rules).toBe('### Общие правила\n- Не отмечай отладочные сообщения.\n\n### Правила проекта\n- Проверяй циклы.');
    const registry = new SkillRegistry(path.resolve('media/skills'));
    expect(await registry.getSkill('background-analysis-rules', project)).toBeUndefined();
    const skill = await registry.getSkill('background-code-analysis', project);
    const execute = vi.fn(async () => ({ status: 'ok' as const, content: 'history' }));
    const { prompt } = await renderSkillPrompt(skill!, { user_rules: rules, relative_file_path: 'Test.bsl' }, execute);
    expect(prompt).toContain(rules);
    expect(execute).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledWith('local_history', { path: 'Test.bsl' });
    await fs.appendFile(projectFile, 'Новое правило');
    expect(await loadReviewRules(project, home)).toContain('Новое правило');
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});
