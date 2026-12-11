export type SkillSource = 'builtin' | 'workspace';

export interface SkillDefinition {
  id: string;
  name: string;
  description: string;
  /**
   * `undefined` means all registered tools are available.
   * An array (including `[]`) restricts tools to that exact allowlist.
   */
  allowedTools?: string[];
  completionMarker?: string;
  rejectToolLikeJson: boolean;
  body: string;
  dirPath: string;
  filePath: string;
  source: SkillSource;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseAllowedTools(rawValue: string): string[] {
  const trimmed = rawValue.trim();
  if (trimmed === '[]' || trimmed === '') {
    return [];
  }
  const inner =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1).trim() : trimmed;
  if (!inner) {
    return [];
  }
  return inner
    .split(/[\s,]+/)
    .map((item) => unquote(item))
    .filter((item) => item.length > 0);
}

/**
 * Parses a SKILL.md document with YAML frontmatter compatible with 1C:EDT's `SkillMdParser`
 * (`name`, `description`, `allowed-tools`, `completion-marker`, `reject-tool-like-json`).
 */
export function parseSkillMd(
  rawContent: string,
  meta: { id: string; dirPath: string; filePath: string; source: SkillSource },
): SkillDefinition {
  const cleaned = rawContent.replace(/^\uFEFF/, '');
  const fmMatch = cleaned.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);

  let name = meta.id;
  let description = '';
  let allowedTools: string[] | undefined;
  let completionMarker: string | undefined;
  let rejectToolLikeJson = false;
  let body = cleaned.trim();

  if (fmMatch) {
    const frontmatter = fmMatch[1];
    body = fmMatch[2].trim();

    const lines = frontmatter.split(/\r?\n/);
    let currentKey: string | null = null;
    let listAccumulator: string[] | null = null;

    const flushList = () => {
      if (currentKey === 'allowed-tools' && listAccumulator !== null) {
        allowedTools = listAccumulator;
      }
      listAccumulator = null;
    };

    for (const line of lines) {
      const listItem = line.match(/^\s*-\s+(.+)$/);
      if (listItem && currentKey === 'allowed-tools') {
        if (!listAccumulator) {
          listAccumulator = [];
        }
        listAccumulator.push(unquote(listItem[1]));
        continue;
      }

      const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!kv) {
        continue;
      }

      flushList();
      const key = kv[1].toLowerCase();
      const value = kv[2].trim();
      currentKey = key;

      switch (key) {
        case 'name':
          if (value) {
            name = unquote(value);
          }
          break;
        case 'description':
          description = unquote(value);
          break;
        case 'allowed-tools':
          if (value.length > 0) {
            allowedTools = parseAllowedTools(value);
          } else {
            listAccumulator = [];
          }
          break;
        case 'completion-marker':
          if (value) {
            completionMarker = unquote(value);
          }
          break;
        case 'reject-tool-like-json':
          rejectToolLikeJson = value.toLowerCase() === 'true';
          break;
      }
    }
    flushList();
  }

  return {
    id: meta.id,
    name,
    description,
    allowedTools,
    completionMarker,
    rejectToolLikeJson,
    body,
    dirPath: meta.dirPath,
    filePath: meta.filePath,
    source: meta.source,
  };
}

/**
 * Strips the configured completion marker (e.g. `#END#`) from an assistant response
 * and reports whether the marker was present.
 */
export function stripCompletionMarker(
  responseText: string,
  marker?: string,
): { text: string; completed: boolean } {
  if (!marker) {
    return { text: responseText.trim(), completed: true };
  }
  const idx = responseText.lastIndexOf(marker);
  if (idx === -1) {
    return { text: responseText.trim(), completed: false };
  }
  const before = responseText.slice(0, idx).trim();
  return { text: before, completed: true };
}

/**
 * Heuristic check matching EDT's `reject-tool-like-json`: detects when a model printed
 * a raw JSON tool invocation object as plain text instead of invoking a real function call.
 */
export function looksLikeRawToolJson(responseText: string): boolean {
  const trimmed = responseText.trim();
  const unfenced = trimmed.replace(/^```(?:json)?\r?\n([\s\S]*?)\r?\n```$/i, '$1').trim();
  if (!unfenced.startsWith('{') || !unfenced.endsWith('}')) {
    return false;
  }
  try {
    const parsed = JSON.parse(unfenced) as Record<string, unknown>;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return false;
    }
    const hasName = typeof parsed.name === 'string' || typeof parsed.tool === 'string';
    const hasArgs =
      typeof parsed.arguments === 'object' ||
      typeof parsed.params === 'object' ||
      typeof parsed.parameters === 'object';
    return hasName && hasArgs;
  } catch {
    return false;
  }
}
