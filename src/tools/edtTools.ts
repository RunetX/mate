import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { AiMarkersManager } from '../analysis/aiMarkersManager';
import type { TalksIdentity } from '../api/talksSession';
import { talksEnvironment } from '../api/talksEnvironment';
import type { ChatWorkMode, ClientTool } from '../api/types';
import type { SkillDefinition } from '../skills/skillParser';
import type { SkillRegistry } from '../skills/skillRegistry';
import type { EditRollbackStack, FileModificationTracker, ReadOnlyPathGuard } from './fileTracker';
import type { NavigationHistoryTracker } from './ideTools';
import { RegisteredTool, ToolExecutionContext, ToolRegistry } from './registry';
import { describeProject, edtGlob, edtPath, edtSearch, navigationHistory, projectInfo, readEdtFile, visualContext } from './edtWorkspace';
import { edtHistory } from './edtHistory';
import { LocalHistoryStore } from './localHistoryTools';
import { edtMetadata, edtMetadataLookup, readOnlyMetadata } from './edtMetadata';
import { edtArchive, writeArchive } from './edtArchive';
import { edtSvg, readOnlySvg } from './edtSvg';
import { callHierarchy, commands, manualEdit } from './edtIde';
import { edtGit } from './edtGit';
import type { GitWritePolicy } from './edtGitWrite';
import { planInstruction } from './edtPlan';
import { edtMarkers } from './edtMarkers';
import { edtSkills } from './edtSkills';
import { edtMutation } from './edtMutations';
import { dialogTools, type DialogContext } from './edtDialog';
import catalog from './edtCatalog.json';

interface Host {
  dialog?: DialogContext;
  identity?: TalksIdentity;
  aiMarkers?: AiMarkersManager;
  root?: string;
  chatVisible?: () => boolean;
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
  'startsubagent', 'taskresult', 'sendsubagentmessage', 'listsubagents', 'stopsubagent',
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

async function adapt(name: string, args: Args, ctx: ToolExecutionContext, tool: RegisteredTool, dialog?: DialogContext) {
  const root = ctx.workspaceRoot;
  if (!root) throw new Error('Нет выбранного проекта.');
  switch (name) {
    case 'Delete':
    case 'Edit':
    case 'Write':
      return edtMutation(name, args, ctx, tool, dialog && {
        refusal: dialog.state.refusal, instruction: dialog.instruction ?? '',
      });
    case '1C_EditMetadata':
      return edtMetadata(args, ctx, tool);
    case '1C_GetObject':
    case '1C_Find':
      return edtMetadataLookup(name, args, ctx);
    default: throw new Error('Нет адаптера для ' + name);
  }
}

async function askUser(args: Args, ctx: ToolExecutionContext) {
  if (!Array.isArray(args.questions) || !args.questions.length || args.questions.length > 5) throw new Error('Неверный список вопросов.');
  const multiple = args.questions.length > 1;
  const titles = args.questions.map(q => requireText(q.text, 'text'));
  const keys = args.questions.map((q, i) => multiple && q.label || titles[i]);
  const format = (answers?: string[]) => {
    if (!multiple) return (answers ? 'User selected: ' : 'User rejected: ') + '\x60' + titles[0] + '\x60 - ' +
      (answers?.[0] ?? '(no answer)');
    const lines = keys.map((key, i) => ' - \x60' + key + '\x60: ' + (answers?.[i] ?? '(no answer)'));
    return [answers ? 'User answered:' : 'User rejected:', ...lines].join('\n');
  };
  const reject = () => ({ status: 'rejected' as const, content: format() });
  const answers: string[] = [];
  for (const [i, question] of args.questions.entries()) {
    ctx.signal?.throwIfAborted();
    const title = titles[i];
    const options: vscode.QuickPickItem[] = question.options.map((o: Args) => ({
      label: requireText(o.label, 'label'), description: typeof o.description === 'string' ? o.description : undefined,
    }));
    const custom = { label: 'Свой ответ…' };
    if (question.allowOther !== false) options.push(custom);
    const picked = question.multiSelect
      ? await vscode.window.showQuickPick(options, { title, canPickMany: true })
      : [await vscode.window.showQuickPick(options, { title })].filter((x): x is vscode.QuickPickItem => !!x);
    ctx.signal?.throwIfAborted();
    if (!picked?.length) return reject();
    const answer = [];
    for (const choice of picked) {
      const text = choice === custom ? (await vscode.window.showInputBox({ title }))?.trim() : choice.label;
      ctx.signal?.throwIfAborted();
      if (!text) return reject();
      answer.push(text + (choice.description ? ' (Description: ' + choice.description + ')' : ''));
    }
    answers.push(answer.join(', '));
  }
  return ok(format(answers));
}

function skillResponse(skills: SkillDefinition[], args: Args) {
  const id = args.name;
  const skill = skills.find(s => s.id === id) ?? skills.find(s => s.id === String(id) + '-workspace');
  if (!skill) throw new Error('Skill "' + id + '" not found.');
  return ok((skill.dirPath ? '[Skill path: ' + skill.dirPath + ']\n\n' : '') + skill.body);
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
  // Each turn gets its own registry. Only index entries staged in this turn
  // may be committed automatically without reviewing existing user work.
  const gitPolicy: GitWritePolicy = {
    staged: new Map(),
    check(file) {
      if (!host.root || host.readOnly?.() || host.canWrite?.() === false || vscode.workspace.isTrusted === false) {
        throw Error('Запись в Git запрещена текущим режимом или проект изменился.');
      }
      if (!file) return;
      host.readOnlyGuard?.assertPathAllowed(host.root, file);
      if (vscode.workspace.textDocuments?.some(d => d.isDirty && d.uri.scheme === 'file' && !path.relative(file, d.uri.fsPath))) {
        throw Error('Сохраните изменения в редакторе перед выполнением JGit.');
      }
    },
    async review(command, files) {
      const action = command === 'commit' ? 'Включить в коммит' : 'Обновить индекс';
      const question = command === 'commit' ? 'Включить ранее подготовленные изменения в коммит?'
        : 'Заменить ранее подготовленные изменения текущими версиями файлов?';
      return await vscode.window.showWarningMessage(question, {
        modal: true, detail: files.join('\n'),
      }, action) === action;
    },
  };
  const skills = await host.skillRegistry?.listEdtSkills(host.root) ?? [];
  const dialog = host.dialog ? dialogTools(host.dialog, registry,
    projectInfo(host.root, host.identity)?.name) : undefined;
  for (const spec of catalog) {
    const name = spec.name;
    if (!allowedEdtTool(name, allowed)) continue;
    if (name === '1C_Find' && (!base.has('read_file') || !allowedEdtTool('Read', allowed))) continue;
    const tool = base.get(aliases[name]);
    const definition: ClientTool = { ...spec, description: spec.description.replace('<temp>', os.tmpdir())
      .replace('<os>', () => {
        const env = talksEnvironment();
        return env.os_name + ' ' + env.os_version + ' (' + env.arch + ')';
      }) };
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
      execute = async (_, ctx) => ok(await describeProject(ctx.workspaceRoot, host.identity));
    } else if (name === 'Skill' || name === 'Skills') {
      if (!skills.length) continue;
      if (name === 'Skill') definition.description += skills.map(s => '- \x60' + s.id + '\x60' +
        (s.name === s.id ? '' : ' — ' + s.name) + (s.source === 'workspace' ? ' [workspace]' : ' [common]') +
        ': ' + (s.description || '(no description)')).join('\n');
      execute = async (args, ctx) => {
        if (ctx.workspaceRoot !== host.root || vscode.workspace.isTrusted === false) throw Error('Недоступная рабочая область.');
        checkProject(args, projectInfo(ctx.workspaceRoot, host.identity)?.name);
        if (name === 'Skill') return skillResponse(skills, args);
        try {
          return await edtSkills(skills, args, ctx.workspaceRoot);
        } catch (error) {
          return { status: 'error', content: 'Error: "' + (error instanceof Error ? error.message : String(error)) + '"' };
        }
      };
    } else if (['GetMarkers', 'SetMarkers', 'DeleteMarkers'].includes(name)) {
      const manager = host.aiMarkers;
      if (!manager || !tool || (name === 'SetMarkers' && (!base.has('read_file') || !allowedEdtTool('Read', allowed)))) continue;
      execute = async (args, ctx) => {
        if (ctx.workspaceRoot !== host.root || vscode.workspace.isTrusted === false) throw Error('Недоступная рабочая область.');
        const project = projectInfo(ctx.workspaceRoot, host.identity)?.name;
        if (ctx.workspaceRoot) checkProject(args, project);
        return edtMarkers(name, args, ctx, manager, project ?? '');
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
        const instruction = planInstruction(plan ? 'plan' : 'build', host.dialog?.language ?? 'ru');
        const detail = [String(args.reason ?? args.review_reason ?? ''), draft, instruction].filter(Boolean).join('\n\n');
        const decision = await vscode.window.showWarningMessage(label + '?', { modal: true, detail }, label);
        ctx.signal?.throwIfAborted();
        if (decision !== label) return { status: 'rejected', content: plan
          ? 'The user declined to enter plan mode. Continue with the task as is.'
          : 'User declined to switch to BuildMode. Please continue refining the plan and call PlanExit again when ready.' };
        host.changeMode?.(plan ? 'plan' : 'build');
        return ok(plan
          ? 'Entered plan mode. Explore the codebase and design an implementation approach; do not modify files until the user approves the plan via PlanExit.'
          : 'Plan has been approved. Switching to BuildMode.');
      };
    } else {
      if (!tool) continue;
      execute = async (args, ctx) => {
        checkProject(args, projectInfo(ctx.workspaceRoot, host.identity)?.name);
        if (name === 'JGit') {
          if (ctx.workspaceRoot !== host.root) throw Error('Выбранный проект изменился.');
          return edtGit(args, ctx, tool, gitPolicy);
        }
        if (name === 'SearchText') {
          const out = await edtSearch(args, ctx, host.identity);
          return { ...ok(out.json), meta: { searchLines: out.lines } };
        }
        if (name === 'Glob') return ok(await edtGlob(args, ctx));
        if (name === 'NavigationHistory') return ok(await navigationHistory(ctx.workspaceRoot, args, host.navTracker));
        if (name === 'GetVisualContext') {
          if (ctx.workspaceRoot !== host.root || vscode.workspace.isTrusted === false) throw Error('Недоступная рабочая область.');
          return ok(await visualContext(ctx.workspaceRoot, args, host.chatVisible?.(), ctx.signal));
        }
        if (name === 'Read' && ctx.workspaceRoot) {
          const out = await readEdtFile(ctx.workspaceRoot, args, host.fileTracker);
          return { ...ok(out.json), plain_content: out.text };
        }
        return adapt(name, args, ctx, tool, host.dialog);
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
      timeoutMs: interactive || name === 'JGit' ? 300000 : name === 'SearchText' ? 60000 : tool?.timeoutMs,
    });
  }
  return registry;
}

export { edtResult } from './edtResults';
