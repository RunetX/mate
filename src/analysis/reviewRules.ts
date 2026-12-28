import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { safe } from '../project/model';

export const rulesFile = '.mate/skills/background-analysis-rules/SKILL.md';
const template = [
  '---',
  'name: background-analysis-rules',
  'description: Правила отбора замечаний Кента',
  '---',
  '<!-- Пишите по одному правилу на строку. Сохраните файл до следующей проверки.',
  'Пример: В тестовых модулях отмечай отладочный вывод как info. -->',
  '',
].join('\n');

export async function ensureReviewRules(root: string): Promise<string> {
  const file = await safe(root, rulesFile);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, template, { flag: 'wx' }).catch((err) => {
    if (err.code !== 'EEXIST') throw err;
  });
  return file;
}

// This SKILL.md contains data for the review prompt. Never run its tool directives.
async function readRules(root: string): Promise<string> {
  try {
    const file = await safe(root, rulesFile);
    const text = await fs.readFile(file, 'utf8');
    return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
      .replace(/^---\n[\s\S]*?\n---(?:\n|$)/, '')
      .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
      .replace(/!tool\('[^']*'\)/g, '')
      .trim().slice(0, 12_000);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
}

export async function loadReviewRules(workspaceRoot: string, home = os.homedir()): Promise<string> {
  const global = await readRules(home);
  const project = path.relative(home, workspaceRoot) ? await readRules(workspaceRoot) : '';
  return [
    global && `### Общие правила\n${global}`,
    project && `### Правила проекта\n${project}`,
  ].filter(Boolean).join('\n\n');
}
