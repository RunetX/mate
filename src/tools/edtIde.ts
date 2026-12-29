import * as path from 'node:path';
import * as vscode from 'vscode';
import { slash } from '../project/model';
import { localHierarchy, loopCallSites } from './edtAnalysis';
import { edtPath } from './edtWorkspace';
import type { ToolExecutionContext } from './registry';

type Args = Record<string, unknown>;

// Restrict the discoverable commands to built-in editor commands and Kent.
// No command id from an argument is ever executed.
const categories = new Map([
  ['mate1c', 'Кент'], ['workbench', 'Workbench'], ['editor', 'Editor'], ['vscode', 'Visual Studio Code'],
]);

export async function commands(category?: string) {
  const ids = await vscode.commands.getCommands(true);
  if (category === undefined) {
    const available = [...categories].filter(([id]) => ids.some(key => key.startsWith(id + '.')))
      .map(([category_id, category_name]) => ({ category_id, category_name }));
    return [...available, { category_id: 'uncategorized', category_name: 'Uncategorized',
      category_description: 'Commands without specific category' }];
  }
  // EDT uses uncategorized to skip the category filter. Keep the VS Code
  // allowlist even then, and preserve the service order for parameterless commands.
  const filter = category.toLowerCase();
  const prefixes = [...categories.keys()].filter(id => filter === 'uncategorized' || filter === id);
  if (!prefixes.length) return [];
  const manifest = vscode.extensions?.getExtension('SemenTian.1c-mate')?.packageJSON;
  const known: { command: string; title: string }[] = manifest?.contributes?.commands ?? [];
  return ids.filter(key => prefixes.some(id => key.startsWith(id + '.'))).map(command_id => ({
    command_id, command_name: known.find(x => x.command === command_id)?.title ?? command_id,
    command_return_is_defined: false,
  }));
}

export async function callHierarchy(args: Args, ctx: ToolExecutionContext, project: string) {
  const root = ctx.workspaceRoot;
  if (typeof args.project_name !== 'string' || !args.project_name.trim()) throw Error('Project name is required');
  if (typeof args.module_path !== 'string' || !args.module_path.trim()) throw Error('Module path is required');
  if (args.line_number == null || Number(args.line_number) <= 0) throw Error('Line number must be positive');
  if (!root || project !== args.project_name) throw new Error('Не выбран указанный проект.');
  const file = await edtPath(root, args.module_path);
  const line = Number(args.line_number) - 1;
  const maxDepth = args.max_depth == null || Number(args.max_depth) <= 0 ? 3 : Number(args.max_depth);
  if (!Number.isSafeInteger(line) || line < 0 || !Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 20 ||
      !/\.(?:bsl|os)$/i.test(file) || typeof args.method_signature !== 'string') {
    throw new Error('Нужны путь к модулю, строка, сигнатура и глубина от 1 до 20.');
  }
  const symbol = args.method_signature.split('(')[0].trim().replace(/^(функция|процедура|function|procedure)\s+/i, '');
  const direction = args.direction ?? 'CALLERS';
  if (direction !== 'CALLERS' && direction !== 'CALLEES') throw new Error('Неизвестное направление.');
  const fallback = () => localHierarchy(root, file, project, line, symbol, maxDepth, direction, ctx.signal);
  if (!(await vscode.languages.getLanguages()).includes('bsl')) return fallback();
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
  const column = doc.lineAt(line).text.toLowerCase().indexOf(symbol.toLowerCase());
  const candidates = await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>(
    'vscode.prepareCallHierarchy', doc.uri, new vscode.Position(line, Math.max(column, 0)));
  if (!candidates?.length) return fallback();
  let remaining = 200;
  const key = (item: vscode.CallHierarchyItem) => item.uri.fsPath + ':' + item.selectionRange.start.line;
  const sites = new WeakMap<vscode.TextDocument, ReturnType<typeof loopCallSites>>();
  function inLoop(caller: vscode.TextDocument, site?: vscode.Range) {
    if (!site) return false;
    let loops = sites.get(caller);
    if (!loops) {
      loops = loopCallSites(caller.getText());
      sites.set(caller, loops);
    }
    const start = caller.offsetAt(site.start);
    const end = Math.max(start + 1, caller.offsetAt(site.end));
    return loops.some(loop => loop.start < end && loop.end > start);
  }
  async function visit(item: vscode.CallHierarchyItem, parent: vscode.TextDocument, seen: Set<string>): Promise<Args[]> {
    ctx.signal?.throwIfAborted();
    const children = direction === 'CALLERS'
      ? (await vscode.commands.executeCommand<vscode.CallHierarchyIncomingCall[]>(
        'vscode.provideIncomingCalls', item) ?? []).map(c => ({ child: c.from, ranges: c.fromRanges }))
      : (await vscode.commands.executeCommand<vscode.CallHierarchyOutgoingCall[]>(
        'vscode.provideOutgoingCalls', item) ?? []).map(c => ({ child: c.to, ranges: c.fromRanges }));
    const entries: Args[] = [];
    for (const { child, ranges } of children) {
      ctx.signal?.throwIfAborted();
      if (!remaining) break;
      if (child.uri.scheme !== 'file') continue;
      const local = await edtPath(root!, child.uri.fsPath).catch(() => undefined);
      if (!local || !/\.(?:bsl|os)$/i.test(local)) continue;
      const text = await vscode.workspace.openTextDocument(child.uri);
      // fromRanges always refers to the caller. For CALLEES, EDT groups
      // references by target method and inspects only the first call site.
      const incoming = direction === 'CALLERS';
      for (const site of incoming && ranges?.length ? ranges : [ranges?.[0]]) {
        if (!remaining) break;
        remaining--;
        const recursive = seen.has(key(child));
        const truncated = !recursive && (!remaining || seen.size >= maxDepth);
        entries.push({ project_name: project, module_path: slash(path.relative(root!, local)),
          line_number: child.selectionRange.start.line + 1, method_signature: child.name,
          offset: 0, length: 0, in_loop: inLoop(incoming ? text : parent, site), recursive, truncated,
          children: truncated || recursive ? [] : await visit(child, text, new Set(seen).add(key(child))) });
      }
    }
    return entries;
  }
  const first = candidates.find(c => c.uri.scheme === 'file' && !path.relative(file, c.uri.fsPath));
  if (!first) throw new Error('Поставщик вернул метод другого модуля.');
  return { entries: await visit(first, doc, new Set([key(first)])) };
}

export async function manualEdit(form: boolean, args: Args, ctx: ToolExecutionContext) {
  if (typeof args.description !== 'string' || !args.description.trim()) throw new Error('Нет описания изменений.');
  const done = 'Готово, изменения внесены';
  const choice = await vscode.window.showInformationMessage(
    form ? 'Вручную измените форму 1С' : 'Вручную измените состав метаданных 1С',
    { modal: true, detail: args.description }, done);
  ctx.signal?.throwIfAborted();
  return choice === done ? { status: 'ok' as const, content: 'User selected: \x60?\x60 - done' }
    : { status: 'rejected' as const, content: 'User rejected: \x60?\x60 - (no answer)' };
}
