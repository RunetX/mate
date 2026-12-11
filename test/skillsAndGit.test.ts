import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  looksLikeRawToolJson,
  parseSkillMd,
  stripCompletionMarker,
} from '../src/skills/skillParser';
import { SkillRegistry } from '../src/skills/skillRegistry';
import { renderSkillPrompt } from '../src/skills/skillRenderer';
import { createGitTools, isGitArgsReadOnly, validateGitArgs } from '../src/tools/gitTools';
import { ToolRegistry } from '../src/tools/registry';

describe('SKILL.md parser & helpers', () => {
  it('parses EDT-style frontmatter with allowed-tools, completion-marker and reject-tool-like-json', () => {
    const raw = [
      '---',
      'name: git-commit',
      'description: Формирует сообщение коммита',
      'allowed-tools: git read_file',
      'completion-marker: "#END#"',
      'reject-tool-like-json: true',
      '---',
      '',
      '# Тело навыка',
      'Каталог: ${working_directory}',
    ].join('\n');

    const skill = parseSkillMd(raw, {
      id: 'git-commit',
      dirPath: '/tmp/git-commit',
      filePath: '/tmp/git-commit/SKILL.md',
      source: 'builtin',
    });

    expect(skill.name).toBe('git-commit');
    expect(skill.description).toBe('Формирует сообщение коммита');
    expect(skill.allowedTools).toEqual(['git', 'read_file']);
    expect(skill.completionMarker).toBe('#END#');
    expect(skill.rejectToolLikeJson).toBe(true);
    expect(skill.body).toContain('Каталог: ${working_directory}');
  });

  it('distinguishes empty allowed-tools [] from omitted allowed-tools', () => {
    const emptyAllowed = parseSkillMd('---\nname: text-only\nallowed-tools: []\n---\nПривет', {
      id: 'text-only',
      dirPath: '/tmp/a',
      filePath: '/tmp/a/SKILL.md',
      source: 'builtin',
    });
    expect(emptyAllowed.allowedTools).toEqual([]);

    const unrestricted = parseSkillMd('---\nname: any-tools\n---\nПривет', {
      id: 'any-tools',
      dirPath: '/tmp/b',
      filePath: '/tmp/b/SKILL.md',
      source: 'builtin',
    });
    expect(unrestricted.allowedTools).toBeUndefined();
  });

  it('strips completion markers and detects raw tool-like JSON text', () => {
    expect(stripCompletionMarker('feat: добавить парсер\n#END#\n', '#END#')).toEqual({
      text: 'feat: добавить парсер',
      completed: true,
    });
    expect(stripCompletionMarker('незавершённый ответ', '#END#')).toEqual({
      text: 'незавершённый ответ',
      completed: false,
    });

    expect(looksLikeRawToolJson('{"name":"git","arguments":{"args":["status"]}}')).toBe(true);
    expect(looksLikeRawToolJson('```json\n{"tool":"read_file","params":{"path":"a.bsl"}}\n```')).toBe(
      true,
    );
    expect(looksLikeRawToolJson('feat: добавлен инструмент git')).toBe(false);
  });
});

describe('SkillRenderer & SkillRegistry', () => {
  it('executes !tool() directives with variable substitution and overrides builtins with workspace skills', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'naparnik-skills-'));
    try {
      const builtinDir = path.join(tmpDir, 'builtin');
      const wsDir = path.join(tmpDir, 'workspace');
      await fs.mkdir(path.join(builtinDir, 'demo', 'tools'), { recursive: true });
      await fs.writeFile(
        path.join(builtinDir, 'demo', 'SKILL.md'),
        [
          '---',
          'name: demo',
          'description: Встроенный навык',
          'allowed-tools: git',
          '---',
          'Репозиторий: ${repo}',
          "Вывод: !tool('check')",
        ].join('\n'),
        'utf8',
      );
      await fs.writeFile(
        path.join(builtinDir, 'demo', 'tools', 'check.json'),
        JSON.stringify({ name: 'git', arguments: { args: ['log', '-n', '${count}', '--oneline'] } }),
        'utf8',
      );

      const registry = new SkillRegistry(builtinDir);
      const loaded = await registry.getSkill('demo', wsDir);
      expect(loaded?.source).toBe('builtin');

      const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
      const rendered = await renderSkillPrompt(loaded!, { repo: 'my-1c', count: '5' }, async (name, args) => {
        calls.push({ name, args });
        return { status: 'ok', content: 'abc1234 init' };
      });

      expect(calls).toEqual([{ name: 'git', args: { args: ['log', '-n', '5', '--oneline'] } }]);
      expect(rendered.prompt).toContain('Репозиторий: my-1c');
      expect(rendered.prompt).toContain('Вывод: abc1234 init');
      expect(rendered.executedPreTools).toHaveLength(1);

      // Workspace override
      await fs.mkdir(path.join(wsDir, '.naparnik', 'skills', 'demo'), { recursive: true });
      await fs.writeFile(
        path.join(wsDir, '.naparnik', 'skills', 'demo', 'SKILL.md'),
        '---\nname: demo\ndescription: Переопределённый навык\n---\nКастомный промпт',
        'utf8',
      );

      const overridden = await registry.getSkill('demo', wsDir);
      expect(overridden?.source).toBe('workspace');
      expect(overridden?.description).toBe('Переопределённый навык');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('loads all bundled skills from media/skills and verifies every referenced !tool() spec exists', async () => {
    const builtinDir = path.resolve(__dirname, '..', 'media', 'skills');
    const registry = new SkillRegistry(builtinDir);
    const skills = await registry.listSkills();

    const names = skills.map((s) => s.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'git-blame-explain',
        'git-commit',
        'git-commit-message-check',
        'git-impact-analysis',
        'git-review',
        'git-secrets-scan',
      ]),
    );

    for (const skill of skills) {
      const directiveMatches = [...skill.body.matchAll(/!tool\('([a-zA-Z0-9_-]+)'\)/g)];
      for (const m of directiveMatches) {
        const specPath = path.join(skill.dirPath, 'tools', `${m[1]}.json`);
        const raw = await fs.readFile(specPath, 'utf8');
        const parsed = JSON.parse(raw) as { name?: string };
        expect(typeof parsed.name).toBe('string');
      }
    }
  });
});

describe('Git tool safety & ToolRegistry scoping', () => {
  it('validates allowed subcommands and blocks dangerous flags', () => {
    expect(() => validateGitArgs(['status', '--short'])).not.toThrow();
    expect(() => validateGitArgs(['diff', '--cached'])).not.toThrow();
    expect(() => validateGitArgs(['-c', 'core.pager=cat', 'status'])).toThrowError(/подкоманда/);
    expect(() => validateGitArgs(['diff', '--ext-diff'])).toThrowError(/запрещён/);
    expect(() => validateGitArgs(['status', '--git-dir=/etc'])).toThrowError(/запрещён/);
    expect(() => validateGitArgs(['daemon'])).toThrowError(/не входит/);
  });

  it('accurately classifies read-only vs mutating git commands', () => {
    expect(isGitArgsReadOnly(['status', '--short'])).toBe(true);
    expect(isGitArgsReadOnly(['diff', '--cached', '--name-status'])).toBe(true);
    expect(isGitArgsReadOnly(['log', '-n', '10', '--oneline'])).toBe(true);
    expect(isGitArgsReadOnly(['blame', '-L', '1,10', '--', 'src/Module.bsl'])).toBe(true);
    expect(isGitArgsReadOnly(['branch', '--list'])).toBe(true);
    expect(isGitArgsReadOnly(['stash', 'list'])).toBe(true);

    expect(isGitArgsReadOnly(['commit', '-m', 'test'])).toBe(false);
    expect(isGitArgsReadOnly(['push', 'origin', 'main'])).toBe(false);
    expect(isGitArgsReadOnly(['branch', '-D', 'feature'])).toBe(false);
    expect(isGitArgsReadOnly(['reset', '--hard'])).toBe(false);
    expect(isGitArgsReadOnly(['stash', 'pop'])).toBe(false);
  });

  it('scopes ToolRegistry definitions by allowedTools and blocks mutating !tool() calls', async () => {
    const registry = new ToolRegistry();
    for (const tool of createGitTools()) {
      registry.register(tool);
    }
    registry.register({
      readOnly: true,
      definition: {
        name: 'read_file',
        description: 'read',
        parameters: { type: 'object', properties: {} },
      },
      execute: async () => ({ status: 'ok', content: 'ok' }),
    });

    expect(registry.getClientToolDefinitions().map((t) => t.name)).toEqual(['git', 'read_file']);
    expect(registry.getClientToolDefinitions(new Set(['git'])).map((t) => t.name)).toEqual(['git']);
    expect(registry.getClientToolDefinitions(new Set())).toEqual([]);

    expect(
      registry.isCallReadOnly({
        id: 'g1',
        function: { name: 'git', arguments: '{"args":["status","--short"]}' },
      }),
    ).toBe(true);
    expect(
      registry.isCallReadOnly({
        id: 'g2',
        function: { name: 'git', arguments: '{"args":["commit","-m","hi"]}' },
      }),
    ).toBe(false);

    // Preprocessing `!tool()` must reject mutating git calls
    const blocked = await registry.executeReadOnlyDirect(
      'git',
      { args: ['commit', '-m', 'nope'] },
      { workspaceRoot: path.resolve(__dirname, '..') },
    );
    expect(blocked.status).toBe('rejected');

    // Read-only git call works on a real repo
    const repoRoot = path.resolve(__dirname, '..');
    const okStatus = await registry.executeReadOnlyDirect(
      'git',
      { args: ['rev-parse', '--is-inside-work-tree'] },
      { workspaceRoot: repoRoot },
    );
    expect(okStatus.status).toBe('ok');
    expect(okStatus.content.trim()).toBe('true');
  });
});
