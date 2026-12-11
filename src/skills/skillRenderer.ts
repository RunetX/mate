import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { SkillDefinition } from './skillParser';

export interface SkillToolSpec {
  name: string;
  arguments?: Record<string, unknown>;
}

export interface PreExecutedToolRecord {
  specName: string;
  toolName: string;
  status: 'ok' | 'error';
  output: string;
}

export interface RenderedSkill {
  skill: SkillDefinition;
  prompt: string;
  executedPreTools: PreExecutedToolRecord[];
}

export type PreToolExecutor = (
  toolName: string,
  args: Record<string, unknown>,
) => Promise<{ status: 'ok' | 'error' | 'rejected'; content: string }>;

const VAR_REGEX = /\$\{([a-zA-Z0-9_.-]+)\}/g;
const TOOL_DIRECTIVE_REGEX = /!tool\('([a-zA-Z0-9_-]+)'\)/g;

export function substituteVariables(template: string, vars: Record<string, string>): string {
  return template.replace(VAR_REGEX, (_match, key: string) => {
    return Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : '';
  });
}

function substituteInValue(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === 'string') {
    return substituteVariables(value, vars);
  }
  if (Array.isArray(value)) {
    return value.map((item) => substituteInValue(item, vars));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = substituteInValue(v, vars);
    }
    return out;
  }
  return value;
}

/**
 * Renders a skill's SKILL.md body by:
 * 1. Executing `!tool('<spec>')` pre-processing directives using JSON specs from `<skillDir>/tools/<spec>.json`
 * 2. Substituting `${var}` template placeholders.
 */
export async function renderSkillPrompt(
  skill: SkillDefinition,
  vars: Record<string, string>,
  executeTool: PreToolExecutor,
): Promise<RenderedSkill> {
  const executedPreTools: PreExecutedToolRecord[] = [];
  const directiveCache = new Map<string, string>();

  // Collect all unique `!tool('...')` directives first
  const matches = [...skill.body.matchAll(TOOL_DIRECTIVE_REGEX)];
  for (const match of matches) {
    const specName = match[1];
    if (directiveCache.has(specName)) {
      continue;
    }

    const specPath = path.join(skill.dirPath, 'tools', `${specName}.json`);
    try {
      const rawSpec = await fs.readFile(specPath, 'utf8');
      const parsed = JSON.parse(rawSpec) as SkillToolSpec;
      if (!parsed || typeof parsed.name !== 'string' || !parsed.name.trim()) {
        throw new Error(`В спецификации ${specName}.json не указано поле "name".`);
      }

      const resolvedArgs = (substituteInValue(parsed.arguments ?? {}, vars) ?? {}) as Record<
        string,
        unknown
      >;
      const result = await executeTool(parsed.name.trim(), resolvedArgs);
      const output =
        result.status === 'ok'
          ? result.content
          : `[Ошибка препроцессинга ${parsed.name}: ${result.content}]`;

      directiveCache.set(specName, output);
      executedPreTools.push({
        specName,
        toolName: parsed.name.trim(),
        status: result.status === 'ok' ? 'ok' : 'error',
        output,
      });
    } catch (err) {
      const msg = `[Ошибка загрузки !tool('${specName}'): ${err instanceof Error ? err.message : String(err)}]`;
      directiveCache.set(specName, msg);
      executedPreTools.push({
        specName,
        toolName: specName,
        status: 'error',
        output: msg,
      });
    }
  }

  // Replace directives, then substitute remaining `${var}` placeholders in the body
  const withTools = skill.body.replace(TOOL_DIRECTIVE_REGEX, (_m, specName: string) => {
    return directiveCache.get(specName) ?? '';
  });
  const prompt = substituteVariables(withTools, vars);

  return {
    skill,
    prompt,
    executedPreTools,
  };
}
