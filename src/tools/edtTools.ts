import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { AiMarkersManager } from '../analysis/aiMarkersManager';
import type { TalksIdentity } from '../api/talksSession';
import type { ChatWorkMode, ClientTool } from '../api/types';
import type { SkillDefinition } from '../skills/skillParser';
import type { SkillRegistry } from '../skills/skillRegistry';
import type { EditRollbackStack, FileModificationTracker, ReadOnlyPathGuard } from './fileTracker';
import type { NavigationHistoryTracker } from './ideTools';
import { RegisteredTool, ToolExecutionContext, ToolRegistry } from './registry';
import { describeProject, edtGlob, edtPath, edtSearch, navigationHistory, projectInfo, readEdtFile, visualContext } from './edtWorkspace';
import { edtHistory } from './edtHistory';
import { LocalHistoryStore } from './localHistoryTools';
import { edtMetadata, readOnlyMetadata } from './edtMetadata';
import { edtArchive, writeArchive } from './edtArchive';
import { edtSvg, readOnlySvg } from './edtSvg';
import { callHierarchy, commands, manualEdit } from './edtIde';
import { edtGit } from './edtGit';
import { dialogTools, type DialogContext } from './edtDialog';
import catalog from './edtCatalog.json';

interface Host {
  dialog?: DialogContext;
  identity?: TalksIdentity;
  aiMarkers?: AiMarkersManager;
  root?: string;
  readOnly?: () => boolean;
  canWrite?: () => boolean;
  readOnlyGuard?: ReadOnlyPathGuard;
  rollbackStack?: EditRollbackStack;
  navTracker?: NavigationHistoryTracker;
  fileTracker?: FileModificationTracker;
  skillRegistry?: SkillRegistry;
  changeMode?: (mode: ChatWorkMode) => void;
}

type Args = Record<string, unknown>;
const aliases: Record<string, string> = {
  SearchText: 'search_text', Read: 'read_file', Glob: 'glob_files', NavigationHistory: 'navigation_history',
  GetVisualContext: 'get_visual_context', JGit: 'git', Write: 'write_file', Edit: 'edit_file', Delete: 'delete_file',
  '1C_EditMetadata': '1c_edit_metadata', '1C_Find': '1c_find', '1C_GetObject': '1c_get_object', LocalHistory: 'local_history', LocalChanges: 'local_changes',
  GetMarkers: 'get_markers', SetMarkers: 'set_markers', DeleteMarkers: 'delete_markers',
};
// These names go back to talks as acknowledgements. They are never local
// executables. Keep an explicit list even though the web client accepts unknownCalls.
const serverNames = new Set(['todowrite', 'task', 'websearch', 'webfetch', 'readresource',
  'grepresources', 'mcp__knowledge-hub__search_its']);
export function edtServerTool(name: string) {
  return serverNames.has(name.toLowerCase());
}

export function allowedEdtTool(name: string, allowed?: ReadonlySet<string>) {
  return !allowed || allowed.has(name.toLowerCase()) ||
    (Object.hasOwn(aliases, name) && allowed.has(aliases[name]));
}

function ok(value: unknown) {
  return { status: 'ok' as const, content: typeof value === 'string' ? value : JSON.stringify(value, null, 2) };
}

function checkProject(args: Args, name?: string) {
  if ((args.project_name && args.project_name !== name) ||
      (Array.isArray(args.project_names) && args.project_names.some(p => p !== name))) {
    throw new Error('Недоступен проект за пределами выбранной рабочей области.');
  }
}

function requireText(value: unknown, key: string) {
  if (typeof value !== 'string') throw new Error('Не задан строковый параметр ' + key);
  return value;
}

async function adapt(name: string, args: Args, ctx: ToolExecutionContext, tool: RegisteredTool) {
  const root = ctx.workspaceRoot;
  if (!root) throw new Error('Нет выбранного проекта.');
  const relative = async (v: unknown, allowRoot = false) => path.relative(root, await edtPath(root, v, allowRoot));
  const run = (mapped: Args) => tool.execute(mapped, ctx);
  switch (name) {
    case 'JGit':
      return edtGit(args, ctx, tool);
    case 'Delete':
      return run({ path: await relative(args.path) });
    case 'Edit': {
      const file = await relative(args.path);
      const before = requireText(args.old_content, 'old_content');
      const after = requireText(args.new_content, 'new_content');
      if (args.occurrence !== undefined) {
        if (!Number.isSafeInteger(args.occurrence) || Number(args.occurrence) < 1 || args.replace_all || !before) {
          throw new Error('Недопустимое значение occurrence.');
        }
        const text = await fs.readFile(path.join(root, file), 'utf8');
        let offset = -before.length;
        for (let i = 0; i < Number(args.occurrence); i++) {
          offset = text.indexOf(before, offset + before.length);
          if (offset === -1) throw new Error('Вхождение не найдено.');
        }
        return run({ path: file, old_text: text, new_text: text.slice(0, offset) + after + text.slice(offset + before.length) });
      }
      return run({ path: file, old_text: before, new_text: after, replace_all: args.replace_all === true });
    }
    case 'Write': {
      const file = await relative(args.path);
      let content = requireText(args.content, 'content');
      if (args.charset_name && !/^utf-?8$/i.test(String(args.charset_name))) throw new Error('Поддерживается только UTF-8.');
      if (args.line_endings) {
        const delimiter = new Map([['CRLF', '\r\n'], ['LF', '\n'], ['CR', '\r']]).get(String(args.line_endings).toUpperCase());
        if (!delimiter) throw new Error('Неизвестный формат конца строки.');
        content = content.replace(/\r\n?|\n/g, delimiter);
      }
      const stat = await fs.stat(path.join(root, file)).catch(e => {
        if (e.code !== 'ENOENT') throw e;
      });
      if (stat?.size && args.overwrite !== true) throw new Error('File already exists and is not empty.');
      return run({ path: file, content });
    }
    case 'DeleteMarkers':
      if (!args.id || !args.path) throw new Error('Кент удаляет отдельные маркеры по path и id.');
      return run({ path: await relative(args.path), marker_ids: [String(args.id)] });
    case 'SetMarkers': {
      if (!Array.isArray(args.markers) || !args.markers.length) throw new Error('Нет маркеров.');
      const groups = new Map<string, Args[]>();
      for (const item of args.markers) {
        if (!item || (item.type && item.type !== 'ai_marker')) throw new Error('Поддерживается только ai_marker.');
        const file = await relative(item.path);
        const list = groups.get(file) ?? [];
        list.push({ ...item, line: item.start_line ?? item.line_number ?? item.line });
        groups.set(file, list);
      }
      const messages: string[] = [];
      for (const [file, markers] of groups) {
        ctx.signal?.throwIfAborted();
        const result = await run({ path: file, markers });
        if (result.status !== 'ok') return result;
        messages.push(result.content);
      }
      return ok(messages.join('\n'));
    }
    case '1C_EditMetadata':
      return edtMetadata(args, ctx, tool);
    case '1C_GetObject':
      return run({ object_name: requireText(args.object_id, 'object_id') });
    case '1C_Find':
      return run({ query: requireText(args.search_query, 'search_query').replace(/^\*|\*$/g, ''),
        scope: Array.isArray(args.in) && args.in.length === 1 && args.in[0] === 'metadata' ? 'metadata' : 'all',
        max_results: args.max_count });
    default: throw new Error('Нет адаптера для ' + name);
  }
}

async function askUser(args: Args, ctx: ToolExecutionContext) {
  const answers: Record<string, string[]> = Object.create(null);
  if (!Array.isArray(args.questions) || !args.questions.length || args.questions.length > 5) throw new Error('Неверный список вопросов.');
  for (const question of args.questions) {
    ctx.signal?.throwIfAborted();
    const title = requireText(question.text, 'text');
    const options: vscode.QuickPickItem[] = question.options.map((o: Args) => ({
      label: requireText(o.label, 'label'), description: typeof o.description === 'string' ? o.description : undefined,
    }));
    const custom = { label: 'Свой ответ…' };
    if (question.allowOther !== false) options.push(custom);
    const picked = question.multiSelect
      ? await vscode.window.showQuickPick(options, { title, canPickMany: true })
      : [await vscode.window.showQuickPick(options, { title })].filter((x): x is vscode.QuickPickItem => !!x);
    if (!picked?.length) return { status: 'rejected' as const, content: 'Cancelled by user' };
    const answer = [];
    for (const choice of picked) {
      const text = choice === custom ? await vscode.window.showInputBox({ title }) : choice.label;
      if (!text) return { status: 'rejected' as const, content: 'Cancelled by user' };
      answer.push(text);
    }
    answers[requireText(question.id, 'id')] = answer;
  }
  return ok(answers);
}

function skillResponse(skills: SkillDefinition[], name: string, args: Args) {
  if (name === 'Skills' && args.action === 'list') {
    return ok(skills.map(s => ({ id: s.id, name: s.name, description: s.description, level: s.source === 'builtin' ? 'bundle' : 'workspace' })));
  }
  if (name === 'Skills' && (args.action !== 'read' || args.tool_id)) throw new Error('Доступно перечисление и чтение навыков.');
  const id = name === 'Skill' ? args.name : args.skill_id;
  const skill = skills.find(s => s.id === id) ?? skills.find(s => s.id === String(id) + '-workspace');
  if (!skill) throw new Error('Неизвестный навык.');
  return ok(name === 'Skill' ? (skill.dirPath ? '[Skill path: ' + skill.dirPath + ']\n\n' : '') + skill.body
    : { id, content: skill.body, path: skill.filePath, level: skill.source === 'builtin' ? 'bundle' : 'workspace' });
}

function guardedExecution(host: Host, execute: RegisteredTool['execute']): RegisteredTool['execute'] {
  return async (args, ctx) => {
    const root = ctx.workspaceRoot;
    if (!root || root !== host.root) throw new Error('Нет выбранного проекта.');
    return execute(args, {
      ...ctx,
      validateWrite: async (file, expected) => {
        await edtPath(root, file);
        if (vscode.workspace.textDocuments?.some(d => d.isDirty && d.uri.scheme === 'file' &&
            !path.relative(file, d.uri.fsPath))) throw new Error('В редакторе есть несохранённые изменения.');
        if (expected !== undefined) {
          const stat = await fs.stat(file);
          if (!stat.isFile() || stat.nlink > 1 || await fs.readFile(file, 'utf8') !== expected) {
            throw new Error('Файл изменён с момента подготовки правки или имеет несколько ссылок.');
          }
        }
        if (host.readOnly?.() || host.canWrite?.() === false || vscode.workspace.isTrusted === false) {
          throw new Error('Изменение файла запрещено текущим режимом.');
        }
        ctx.signal?.throwIfAborted();
      },
    });
  };
}

export async function edtRegistry(base: ToolRegistry, host: Host, allowed?: ReadonlySet<string>) {
  const registry = new ToolRegistry();
  const skills = await host.skillRegistry?.listEdtSkills(host.root) ?? [];
  const dialog = host.dialog ? dialogTools(host.dialog, registry,
    projectInfo(host.root, host.identity)?.name) : undefined;
  for (const spec of catalog) {
    const name = spec.name;
    if (!allowedEdtTool(name, allowed)) continue;
    const tool = base.get(aliases[name]);
    const definition: ClientTool = { ...spec, description: spec.description.replace('<temp>', os.tmpdir())
      .replace('<os>', () => os.version() + ' ' + os.release() + ' (' + (os.arch() === 'x64' ? 'amd64' : os.arch()) + ')') };
    const action = dialog?.get(name);
    if (action) {
      registry.register({ ...action, definition, execute: (args, ctx) => {
        if (ctx.workspaceRoot !== host.root || vscode.workspace.isTrusted === false) throw Error('Недоступная рабочая область.');
        ctx.signal?.throwIfAborted();
        return action.execute(args, ctx);
      } });
      continue;
    }
    let execute: RegisteredTool['execute'];
    if (name === 'GetProjects') {
      execute = async (_, ctx) => ok(await describeProject(ctx.workspaceRoot, host.identity, host.readOnly?.()));
    } else if (name === 'Skill' || name === 'Skills') {
      if (!skills.length) continue;
      if (name === 'Skill') definition.description += skills.map(s => '- \x60' + s.id + '\x60' +
        (s.name === s.id ? '' : ' — ' + s.name) + (s.source === 'workspace' ? ' [workspace]' : ' [common]') +
        ': ' + (s.description || '(no description)')).join('\n');
      execute = async (args, ctx) => {
        checkProject(args, projectInfo(ctx.workspaceRoot, host.identity)?.name);
        return skillResponse(skills, name, args);
      };
    } else if (name === 'GetMarkers') {
      const manager = host.aiMarkers;
      if (!manager || !tool) continue;
      execute = async (args, ctx) => {
        const root = ctx.workspaceRoot;
        if (typeof args.project_name !== 'string' || !args.project_name.trim()) throw Error('Project name is required.');
        if (!root) return ok({ total_markers: 0, markers_incomplete: true, markers: [] });
        checkProject(args, projectInfo(root, host.identity)?.name);
        const file = args.path ? await edtPath(root, args.path) : undefined;
        const markers = [];
        for (const m of manager.getMarkers(file)) {
          ctx.signal?.throwIfAborted();
          if (args.marker_type && args.marker_type !== 'ai_marker') continue;
          if (!await edtPath(root, m.fullPath).catch(() => undefined)) continue;
          markers.push({ id: m.id, path: m.fullPath, type: 'ai_marker', start_line: m.line,
            message: m.message, severity: m.severity });
        }
        const start = Math.max(0, Number(args.first_index) || 0);
        const count = Math.max(1, Math.min(3000, Number(args.max_count) || 100));
        // Only ai_marker is backed by a complete local store. Other EDT
        // categories may require Eclipse validation. Unknown filters match nothing.
        const incomplete = !args.marker_type || ['marker', 'task', 'problem', 'text', 'bookmark', '1c', 'unknown']
          .includes(String(args.marker_type));
        return ok({ total_markers: markers.length, markers_incomplete: incomplete,
          markers: markers.slice(start, start + count) });
      };
    } else if (name === 'GetCommandCategories' || name === 'GetCommands') {
      if (!vscode.commands?.getCommands) continue;
      execute = async args => ok(await commands(name === 'GetCommands' ? requireText(args.category_id, 'category_id') : undefined));
    } else if (name === 'GetCallHierarchy') {
      if (!base.has('read_file') || !vscode.commands?.executeCommand || !vscode.languages?.getLanguages) continue;
      execute = async (args, ctx) => ok(await callHierarchy(args, ctx, projectInfo(ctx.workspaceRoot, host.identity)?.name ?? ''));
    } else if (name === 'LocalHistory' || name === 'LocalChanges') {
      if (!tool || !('history' in tool) || !(tool.history instanceof LocalHistoryStore)) continue;
      const store = tool.history;
      execute = async (args, ctx) => ok(await edtHistory(name === 'LocalChanges', args, ctx,
        projectInfo(ctx.workspaceRoot, host.identity)?.name, store));
    } else if (name === 'ZipRead' || name === 'ZipList') {
      if (!base.has('read_file')) continue;
      execute = async (args, ctx) => ok(await edtArchive(name === 'ZipRead', args, ctx));
    } else if (name === 'ZipCreate' || name === 'ZipExtract') {
      const { readOnlyGuard, rollbackStack } = host;
      if (!readOnlyGuard || !rollbackStack || !base.has('read_file') || !base.has('write_file')) continue;
      execute = (args, ctx) => writeArchive(name === 'ZipCreate', args, ctx, readOnlyGuard, rollbackStack);
    } else if (name === 'Svg') {
      const write = base.get('write_file');
      if (!write || !base.has('read_file') || !vscode.window?.createWebviewPanel) continue;
      execute = (args, ctx) => edtSvg(args, ctx, (data, context) => adapt('Write', data, context, write));
    } else if (name === 'MetaDataEdit' || name === 'FormEdit') {
      if (!vscode.window?.showInformationMessage) continue;
      execute = (args, ctx) => manualEdit(name === 'FormEdit', args, ctx);
    } else if (name === 'AskUser') {
      if (!vscode.window?.showQuickPick) continue;
      execute = askUser;
    } else if (name === 'EnterPlanMode' || name === 'PlanExit') {
      if (!host.changeMode || !vscode.window?.showWarningMessage) continue;
      execute = async (args, ctx) => {
        const plan = name === 'EnterPlanMode';
        const label = plan ? 'Перейти к планированию' : 'Перейти к исполнению';
        const draft = !plan && host.dialog?.state.plan.text;
        const detail = [String(args.reason ?? args.review_reason ?? ''), draft].filter(Boolean).join('\n\n');
        const decision = await vscode.window.showWarningMessage(label + '?', { modal: true, detail }, label);
        ctx.signal?.throwIfAborted();
        if (decision !== label) return { status: 'rejected', content: 'User declined to switch mode.' };
        host.changeMode?.(plan ? 'plan' : 'build');
        return ok(plan ? 'Switched to PlanMode.' : 'Plan has been approved. Switching to BuildMode.');
      };
    } else {
      if (!tool) continue;
      execute = async (args, ctx) => {
        checkProject(args, projectInfo(ctx.workspaceRoot, host.identity)?.name);
        if (name === 'SearchText') {
          const out = await edtSearch(args, ctx, host.identity);
          return { ...ok(out.json), meta: { searchLines: out.lines } };
        }
        if (name === 'Glob') return ok(await edtGlob(args, ctx));
        if (name === 'NavigationHistory') return ok(await navigationHistory(ctx.workspaceRoot, args, host.navTracker));
        if (name === 'GetVisualContext') return ok(await visualContext(ctx.workspaceRoot, args));
        if (name === 'Read' && ctx.workspaceRoot) {
          const out = await readEdtFile(ctx.workspaceRoot, args, host.fileTracker);
          return { ...ok(out.json), plain_content: out.text };
        }
        return adapt(name, args, ctx, tool);
      };
    }
    const interactive = ['AskUser', 'MetaDataEdit', 'FormEdit', 'EnterPlanMode', 'PlanExit'].includes(name);
    registry.register({
      ...tool, definition, execute: ['Write', 'Edit', 'Delete', '1C_EditMetadata', 'ZipCreate', 'ZipExtract', 'Svg'].includes(name)
        ? guardedExecution(host, execute) : execute,
      ...(name === 'Svg' && { isReadOnlyArgs: readOnlySvg }),
      ...(name === '1C_EditMetadata' && { isReadOnlyArgs: readOnlyMetadata }),
      readOnly: !['ZipCreate', 'ZipExtract', 'Svg', 'SetMarkers', 'DeleteMarkers', 'MetaDataEdit', 'FormEdit'].includes(name) && (tool?.readOnly ?? true),
      selfConfirming: interactive || tool?.selfConfirming,
      timeoutMs: interactive ? 300000 : name === 'SearchText' ? 60000 : tool?.timeoutMs,
    });
  }
  return registry;
}

export { edtResult } from './edtResults';
