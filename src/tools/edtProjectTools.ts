import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { installedRuntimes, type Infobases } from '../project/infobases';
import { message, slash } from '../project/model';
import { confirmAction, declined } from './edtExternal';
import { applicationCommand, launches, updateState } from './edtApplications';
import { edtPath, projectInfo, source, walk } from './edtWorkspace';
import type { ToolExecutionContext } from './registry';

type Args = Record<string, unknown>;
const ok = (data: unknown) => ({ status: 'ok' as const, content: JSON.stringify(data) });
function rootOf(ctx: ToolExecutionContext) {
  const root = ctx.workspaceRoot;
  if (!root) throw Error('Нет выбранного проекта.');
  return root;
}

export async function importProjects(args: Args, ctx: ToolExecutionContext, permitted: () => boolean) {
  const root = rootOf(ctx);
  const operation = typeof args.operation === 'string' && args.operation.toLowerCase() === 'scan'
    ? 'scan' : args.operation ?? 'import';
  if (typeof operation !== 'string' || !['scan', 'import', 'remove'].includes(operation)) {
    throw Error(`Unknown operation "${String(operation).toLowerCase()}". Use one of: scan, import, remove.`);
  }
  if (args.delete_contents || args.import_as) {
    throw Error('Допустимы scan, import и remove без удаления исходников и переименования.');
  }
  const base = await edtPath(root, args.path ?? root, true);
  const folders = vscode.workspace.workspaceFolders ?? [];
  const projects: {name: string; path: string; status: string; natures: string[]; kind: string}[] = [];
  const warnings: string[] = [];
  if (args.projects && !Array.isArray(args.projects)) throw Error('Нужен список проектов.');
  const wanted = operation === 'scan' ? undefined : args.projects as unknown[] | undefined;
  if (operation === 'remove' && !wanted?.length) throw Error('Укажите имена удаляемых проектов.');
  let visited = 0;
  // WorkspaceProjectImporter.scan stops at the first descriptor on each
  // branch. Preserve Kent's pathless scan of all folders in the workspace.
  const explicitScan = operation === 'scan' && args.path != null;
  const classified = new Set<string>();
  for await (const item of walk(base, ctx.signal, 0, explicitScan ? 6 : 64,
    file => classified.has(path.dirname(file)))) {
    if (++visited > 50000 || projects.length > 100) throw Error('Слишком много файлов или проектов.');
    if (item.directory || path.basename(item.file) !== '.project') continue;
    const dir = path.dirname(item.file);
    if (explicitScan) classified.add(dir);
    const xml = (await source(await edtPath(root, item.file))).text.replace(/<!--[\s\S]*?-->/g, '');
    const name = /<name>\s*([^<]+?)\s*<\/name>/.exec(xml)?.[1];
    if (!name || /[\x00-\x1f/\\]/.test(name) || wanted && !wanted.includes(name)) continue;
    const natures = Array.from(xml.matchAll(/<nature>([^<]+)<\/nature>/g), m => m[1]);
    const existing = folders.find(f => f.uri.scheme === 'file' && !path.relative(dir, f.uri.fsPath));
    const conflict = folders.some(f => f.name === name) || projects.some(p => p.name === name);
    const status = existing ? 'already_imported' : conflict ? 'conflict' : 'importable';
    projects.push({ name, path: dir, status, natures, kind: 'eclipse' });
  }
  if (operation === 'scan') {
    if (!projects.length) warnings.push(`No project found under ${base}. Nothing can be imported: the repository has no .project file. Report this instead of claiming the workspace was loaded.`);
    return { status: 'ok' as const, content: JSON.stringify({
      operation, root: base, projects: projects.map(({ name, path, kind, natures }) => ({ name, path, kind, natures })), warnings,
    }, null, 2) };
  }
  if (!projects.length) warnings.push('No matching Eclipse .project descriptor.');
  if (args.wait_build === true) throw Error('В VS Code нет ожидания сборки Eclipse.');
  const changes = projects.filter(p => operation === 'import' ? p.status === 'importable'
    : p.status === 'already_imported' && path.relative(root, p.path));
  if (changes.length) {
    if (!await confirmAction(operation === 'import' ? 'Добавить папки в рабочую область?' : 'Убрать папки из рабочей области?',
      changes.map(p => p.path).join('\n'), ctx, permitted)) return declined;
    if (!vscode.workspace.workspaceFolders?.every((f, i) => f.uri.toString() === folders[i]?.uri.toString()) ||
        vscode.workspace.workspaceFolders.length !== folders.length) throw Error('Рабочая область изменилась.');
    for (const project of changes) await edtPath(root, path.join(project.path, '.project'));
    ctx.signal?.throwIfAborted();
    if (!permitted()) return declined;
    const accepted = operation === 'import'
      ? vscode.workspace.updateWorkspaceFolders(folders.length, 0, ...changes.map(p => ({ uri: vscode.Uri.file(p.path), name: p.name })))
      : removeFolders(folders, changes.map(p => p.path));
    if (!accepted) throw Error('VS Code отклонил изменение рабочей области.');
    for (const item of changes) item.status = operation === 'import' ? 'imported' : 'removed';
  }
  if (operation === 'import') warnings.push('Eclipse builders and repository sharing are unavailable in VS Code.');
  return ok({ operation, root: base, projects, imported_count: projects.filter(p => p.status === 'imported').length,
    removed_count: projects.filter(p => p.status === 'removed').length, build_settled: false, warnings });
}

function removeFolders(folders: readonly vscode.WorkspaceFolder[], dirs: string[]) {
  const remove = (f: vscode.WorkspaceFolder) => f.uri.scheme === 'file' && dirs.some(d => !path.relative(d, f.uri.fsPath));
  const start = folders.findIndex(remove);
  if (start < 1) throw Error('Основную папку рабочей области нельзя убрать.');
  const kept = folders.slice(start).filter(f => !remove(f)).map(f => ({ uri: f.uri, name: f.name }));
  return vscode.workspace.updateWorkspaceFolders(start, folders.length - start, ...kept);
}

// Workmate rejects blocked commands before the IDE is called. Keep the
// original text on the wire. VS Code exposes the switch as mate1c.debugAccess.
export function debugDenied(raw: string) {
  let args: Args;
  try { args = JSON.parse(raw); } catch { args = {}; }
  const command = typeof args?.command === 'string' ? args.command.trim() : '';
  if (['status', 'terminate', 'listApplications', 'listConfigurations', 'listRuntimes', 'createInfobase', 'updateInfobase']
    .includes(command)) return;
  if (launches.includes(command)) {
    let params = args.params;
    if (typeof params === 'string') {
      try { params = JSON.parse(params); } catch { params = {}; }
    }
    if (String((params as Args)?.mode ?? '').trim().toLowerCase() !== 'debug') return;
  }
  return 'Tool "1c_debug"' + (command ? ' (command: "' + command + '")' : '') +
    ' is blocked: debugging access is disabled in Settings → Advanced → Debugging (in the Russian UI: «Настройки → Расширенные → Отладка»). ' +
    'When you tell the user where to enable it, quote that path and the menu labels exactly as written above — do not paraphrase or re-translate them. ' +
    'While it is off, breakpoint management, call-stack and variable inspection, expression evaluation, stepping, waiting for a suspended thread, and launching with mode="debug" are unavailable. ' +
    'The restriction exists because at a breakpoint variable values and the call stack can be read and arbitrary expressions in the 1C:Enterprise built-in language evaluated — i.e. infobase data becomes visible; breakpoint conditions are expressions in the built-in language too. ' +
    'Allowed while it is off: status, terminate, application/configuration/runtime listing, infobase creation and update, launching without mode="debug". ' +
    'Do not retry this call. Ask the user to enable "Debugging" in Settings → Advanced if debugging is really required.';
}

const debugReads = ['status', 'listBreakpoints', 'listConfigurations', 'getState', 'listApplications', 'listRuntimes'];
export const readDebug = (args: Args) => typeof args.command === 'string' && debugReads.includes(args.command);

// The EDT bridge accepts JSON strings and up to two nested params wrappers.
function debugParams(value: unknown): Args {
  for (let depth = 0; depth <= 2; depth++) {
    if (typeof value === 'string') {
      try { value = JSON.parse(value); } catch { break; }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) break;
    const args = value as Args;
    if (Object.keys(args).length !== 1 || !('params' in args)) return args;
    value = args.params;
  }
  return {};
}

export async function debug1C(args: Args, ctx: ToolExecutionContext, permitted: () => boolean,
  bases?: Infobases, project?: string, declaredVersion?: string) {
  const command = args.command;
  if (command === 'listRuntimes') {
    const runtimes = (await installedRuntimes()).map(({ version, arch, location }) =>
      ({ name: '1C:Enterprise ' + version, version, arch, location }));
    return ok({ success: true, action: command, runtimes, count: runtimes.length,
      hint: runtimes.length ? 'Use an installed version as platformVersion in createInfobase.'
        : 'No 1C:Enterprise installation with 1cv8.exe was found under Program Files.' });
  }
  const root = rootOf(ctx);
  const projectName = project ?? projectInfo(root)?.name;
  if (typeof command === 'string' && (launches.includes(command) || command === 'updateInfobase' ||
      (command === 'listConfigurations' && bases))) {
    if (!bases || !projectName) throw Error('Недоступны привязки текущего проекта Кента.');
    return applicationCommand(command, debugParams(args.params), projectName, root, bases, ctx, permitted);
  }
  if (command === 'listApplications' || command === 'createInfobase') {
    const p = debugParams(args.params);
    if (!bases || !projectName) throw Error('Недоступны привязки текущего проекта Кента.');
    const filter = typeof p.projectName === 'string' ? p.projectName.trim() : '';
    const bindings = !filter || filter === projectName ? bases.bindings(root) : [];
    if (command === 'listApplications') {
      const s = bases.current?.(root);
      const applications = bindings.map(b => ({
        applicationId: b.id, name: b.label, project: projectName,
        updateState: updateState(s?.session.binding?.id === b.id ? s : undefined),
      }));
      return ok({ success: true, action: command, applications, count: applications.length,
        ...(filter && { projectFilter: filter }), hint: applications.length
          ? 'To launch: command=launchByProjectNameAndAppId + projectName + applicationId (or command=launchByConfigName by launch configuration name - see command=listConfigurations).'
          : 'No applications: the project has no infobase yet - create one with command=createInfobase projectName=<project>.' });
    }
    if (!filter || filter !== projectName) return ok({ success: false, error: 'Project not found or not open: ' + filter });
    if ((p.infobaseName != null && typeof p.infobaseName !== 'string') ||
        (p.platformVersion != null && typeof p.platformVersion !== 'string') ||
        (p.loadConfiguration != null && typeof p.loadConfiguration !== 'boolean')) {
      return ok({ success: false, error: 'Expected infobaseName and platformVersion strings and a loadConfiguration boolean.' });
    }
    const platformVersion = p.platformVersion?.trim() || declaredVersion;
    const requested = p.infobaseName?.trim();
    if (bindings.length && (!requested || bindings.some(b => b.label.trim().toLowerCase() === requested.toLowerCase()))) {
      return ok({ success: false, error: "Project '" + projectName +
        "' already has an infobase. To create a separate test infobase, specify a different infobaseName.",
        applicationId: bindings.find(b => b.label.trim().toLowerCase() === requested?.toLowerCase())?.id ?? bindings[0].id });
    }
    if (!platformVersion) return ok({ success: false,
      error: 'Cannot tell which platform version to create the infobase with - pass platformVersion (see command=listRuntimes).' });
    const infobaseName = requested || projectName;
    const loadConfiguration = p.loadConfiguration ?? true;
    if (!permitted()) return declined;
    try {
      const b = await bases.create(root, { infobaseName, platformVersion, loadConfiguration },
        detail => confirmAction('Создать файловую базу 1С для тестирования?',
          detail + '\nПуть новой базы получит модель.', ctx, permitted),
        ctx.signal, permitted);
      if (!b) return declined;
      return ok({ success: true, action: command, projectName, infobaseName, platformVersion,
        infobaseLocation: b.address, applicationId: b.id, ...(loadConfiguration && { updateState: 'UPDATED' }),
        hint: 'The new file infobase is bound to the project in Kent.' });
    } catch (error) {
      ctx.signal?.throwIfAborted();
      return ok({ success: false, error: message(error) });
    }
  }
  const p = args.params as Args;
  if (!p || typeof p !== 'object' || Array.isArray(p) || typeof command !== 'string' ||
      (p.projectName && p.projectName !== projectInfo(root)?.name) || p.sessionIndex && p.sessionIndex !== 0) {
    throw Error('Нужны параметры текущего проекта и активной сессии.');
  }
  const isBsl = (type: string) => /^(?:1c|bsl|onec|1c-enterprise|1c-debug|1cDebugger|1c-platform|oscript)$/i.test(type);
  if (command === 'listConfigurations') {
    const configs = vscode.workspace.getConfiguration('launch', vscode.Uri.file(root))
      .get<{ type: string; name: string }[]>('configurations', []);
    return ok(configs.filter(c => isBsl(c.type)).map(c => ({ name: c.name, projectName: projectInfo(root)?.name })));
  }
  if (['listBreakpoints', 'addBreakpoint', 'removeBreakpoint', 'removeBreakpoints'].includes(command)) {
    const points: vscode.SourceBreakpoint[] = [];
    for (const bp of vscode.debug.breakpoints) {
      if (!(bp instanceof vscode.SourceBreakpoint) || bp.location.uri.scheme !== 'file') continue;
      const file = bp.location.uri.fsPath;
      if (/\.(bsl|os)$/i.test(file) && await edtPath(root, file).catch(() => false)) points.push(bp);
    }
    const line = (bp: vscode.SourceBreakpoint) => bp.location.range.start.line + 1;
    if (command === 'listBreakpoints') return ok({
      success: true, action: command, breakpoints: points.map(bp => ({
        file: slash(path.relative(root, bp.location.uri.fsPath)), project: projectInfo(root)?.name,
        lineNumber: line(bp), enabled: bp.enabled,
      })), totalCount: points.length,
    });
    if (typeof p.modulePath !== 'string' || !/\.(bsl|os)$/i.test(p.modulePath) ||
        p.onException || p.condition || p.hitCount) throw Error('Поддерживаются только обычные точки останова в модулях.');
    const target = await edtPath(root, p.modulePath);
    const file = await fs.stat(target).then(() => target, () => edtPath(root, path.join('src', p.modulePath as string)));
    const lines = (await source(file)).text.split(/\r\n?|\n/).length;
    const n = Number(p.lineNumber);
    if ((command !== 'removeBreakpoints' || p.lineNumber !== undefined) &&
        (!Number.isSafeInteger(n) || n < 1 || n > lines)) throw Error('Неверный номер строки.');
    const add = command === 'addBreakpoint';
    const matching = points.filter(bp => !path.relative(file, bp.location.uri.fsPath) && (!p.lineNumber || line(bp) === n));
    if (!await confirmAction(add ? 'Добавить точку останова?' : 'Удалить точки останова?',
      file + ' ' + (p.lineNumber ?? '*'), ctx, permitted)) return declined;
    await edtPath(root, file);
    ctx.signal?.throwIfAborted();
    if (add) vscode.debug.addBreakpoints([new vscode.SourceBreakpoint(new vscode.Location(vscode.Uri.file(file), new vscode.Position(n - 1, 0)))]);
    else vscode.debug.removeBreakpoints(matching);
    return ok({ modulePath: p.modulePath, lineNumber: p.lineNumber, count: add ? 1 : matching.length });
  }
  const session = vscode.debug.activeDebugSession;
  if (!session?.workspaceFolder || session.workspaceFolder.uri.scheme !== 'file' ||
      path.relative(root, session.workspaceFolder.uri.fsPath) || !isBsl(session.type)) {
    if (command === 'status') return ok({ sessions: [], hasSuspendedThreads: false });
    throw Error('Нет активной сессии отладки 1С этого проекта.');
  }
  const threads: { id: number; name: string }[] = (await session.customRequest('threads')).threads;
  const threadId = threads[Number(p.threadIndex ?? 0)]?.id;
  if (!threadId && command !== 'status') throw Error('Поток не найден.');
  if (command === 'getState' || command === 'status') {
    const frames: {name: string; line: number; source?: {path?: string}}[] = !threadId ? []
      : (await Promise.resolve(session.customRequest('stackTrace', { threadId, levels: Math.min(50, Math.max(1, Number(p.maxFrames) || 10)) }))
        .catch(e => { if (command !== 'status') throw e; return { stackFrames: [] }; })).stackFrames;
    if (command === 'status') return ok({ sessions: [{ name: session.name, threads }], hasSuspendedThreads: !!frames.length });
    const stack = [];
    for (const frame of frames) {
      const file = frame.source?.path;
      const local = file && await edtPath(root, file).catch(() => undefined);
      if (local) {
        stack.push({ name: frame.name, lineNumber: frame.line, modulePath: slash(path.relative(root, local)) });
      }
    }
    return ok({ frames: stack });
  }
  const action = new Map([['resume', 'continue'], ['stepOver', 'next'], ['stepInto', 'stepIn'],
    ['stepReturn', 'stepOut'], ['suspend', 'pause']]).get(String(p.action));
  if (command !== 'stepAction' || !action) throw Error('Эта команда отладчика EDT недоступна в VS Code.');
  if (!await confirmAction('Изменить состояние отладки 1С?', session.name + ' — ' + action, ctx, permitted) ||
      vscode.debug.activeDebugSession !== session) return declined;
  await session.customRequest(action, { threadId });
  return ok({ action: p.action, threadId });
}
