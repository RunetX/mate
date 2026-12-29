import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { slash } from '../project/model';
import { confirmAction, declined } from './edtExternal';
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
  const operation = args.operation ?? 'import';
  if (!['scan', 'import', 'remove'].includes(String(operation)) || args.delete_contents || args.import_as) {
    throw Error('Допустимы scan, import и remove без удаления исходников и переименования.');
  }
  const base = await edtPath(root, args.path ?? root, true);
  const folders = vscode.workspace.workspaceFolders ?? [];
  const projects: {name: string; path: string; status: string; natures: string[]; kind: string}[] = [];
  const warnings: string[] = [];
  if (args.projects && !Array.isArray(args.projects)) throw Error('Нужен список проектов.');
  const wanted = args.projects as unknown[] | undefined;
  if (operation === 'remove' && !wanted?.length) throw Error('Укажите имена удаляемых проектов.');
  let visited = 0;
  for await (const item of walk(base, ctx.signal)) {
    if (++visited > 50000 || projects.length > 100) throw Error('Слишком много файлов или проектов.');
    if (item.directory || path.basename(item.file) !== '.project') continue;
    const dir = path.dirname(item.file);
    const xml = (await source(await edtPath(root, item.file))).text.replace(/<!--[\s\S]*?-->/g, '');
    const name = /<name>\s*([^<]+?)\s*<\/name>/.exec(xml)?.[1];
    if (!name || /[\x00-\x1f/\\]/.test(name) || wanted && !wanted.includes(name)) continue;
    const natures = Array.from(xml.matchAll(/<nature>([^<]+)<\/nature>/g), m => m[1]);
    const existing = folders.find(f => f.uri.scheme === 'file' && !path.relative(dir, f.uri.fsPath));
    const conflict = folders.some(f => f.name === name) || projects.some(p => p.name === name);
    const status = existing ? 'already_imported' : conflict ? 'conflict' : 'importable';
    projects.push({ name, path: dir, status, natures, kind: 'eclipse' });
  }
  if (!projects.length) warnings.push('No matching Eclipse .project descriptor.');
  if (operation !== 'scan') {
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
  }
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

const debugReads = ['status', 'listBreakpoints', 'listConfigurations', 'getState'];
export const readDebug = (args: Args) => debugReads.includes(String(args.command));
export async function debug1C(args: Args, ctx: ToolExecutionContext, permitted: () => boolean) {
  const root = rootOf(ctx);
  const p = args.params as Args;
  const command = args.command;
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
    if (command === 'listBreakpoints') return ok(points.map(bp => ({
      lineNumber: line(bp), modulePath: slash(path.relative(root, bp.location.uri.fsPath)), enabled: bp.enabled,
    })));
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
