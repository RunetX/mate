import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { confirmAction, declined } from './edtExternal';
import { interpretShell, shellBindings } from './edtShellInterpreter';
import { edtPath } from './edtWorkspace';
import type { ToolExecutionContext } from './registry';

type Args = Record<string, unknown>;
const manuals = [
  ['eclipse_overview', 'Eclipse JShell Overview', 'workspaceRoot', 'Use workspace_projects, active_workbench or execute_command to inspect the current VS Code snapshot.'],
  ['workspace_projects', 'Workspace projects', 'workspaceRoot',
    'for (IProject p : workspaceRoot.getProjects()) { System.out.println(p.getName()); }'],
  ['active_workbench', 'Active workbench', 'workbench', 'System.out.println(workbench.getActiveWorkbenchWindow().getActivePage());'],
  ['execute_command', 'Check a command', 'commandService',
    'var cmd = commandService.getCommand("editor.action.formatDocument"); System.out.println(cmd.isDefined());'],
].map(([manual_id, title, binding, example]) => ({
  manual_id, title, category: 'misc', scope: 'eclipse', recommended_bindings: [binding],
  summary: title, guide_markdown: 'Read-only VS Code snapshot. No command execution, class loading or file access.\n' + example,
}));
const ok = (data: unknown) => ({ status: 'ok' as const, content: JSON.stringify(data) });

interface Session {
  history: string[];
  tail: Promise<void>;
}

export class ShellSessions {
  private readonly sessions = new Map<string, Session>();

  async invoke(name: string, args: Args, ctx: ToolExecutionContext, permitted: () => boolean, project?: string) {
    if (name === 'JShellManual') {
      const query = String(args.scenario ?? '').trim().toLowerCase();
      const available = manuals.filter(m => (!args.category || args.category === m.category) &&
        (!args.api_scope || ['both', 'eclipse'].includes(String(args.api_scope))));
      const exact = available.find(m => m.manual_id === query);
      const status = query ? exact ? 'exact' : 'fuzzy' : args.category ? 'browse' : 'directory';
      const matches = exact ? [exact] : status === 'directory' ? [] : available.filter(m =>
        m.manual_id.includes(query) || m.title.toLowerCase().includes(query)).slice(0, Math.max(1, Number(args.max_results) || 5));
      return ok({ status: query && !matches.length ? 'not_matched' : status, query: args.scenario, api_scope: args.api_scope ?? 'both',
        category: args.category, matched_scenarios: matches,
        ...(!exact && { available_scenarios: available.map(({ manual_id, category, title }) => ({ manual_id, category, title })) }) });
    }
    if (name === 'JShellSession') {
      if (Object.keys(args).length) throw Error('JShellSession takes no parameters.');
      const id = randomUUID();
      if (this.sessions.size >= 8) this.sessions.delete(this.sessions.keys().next().value!);
      this.sessions.set(id, { history: [], tail: Promise.resolve() });
      return ok({ repl_session_id: id, available_bindings: shellBindings });
    }
    const id = String(args.repl_session_id);
    const state = this.sessions.get(id);
    if (!state) throw Error('Unknown JShell session.');
    const code = args.code;
    if (typeof code !== 'string' || !code.trim() || code.length > 4096 || args.scope !== 'eclipse' ||
        !Array.isArray(args.manual_ids) || !args.manual_ids.length ||
        args.manual_ids.some(v => !manuals.some(m => m.manual_id === v)) ||
        ![args.request_description, args.response_description].every(s => typeof s === 'string' && s.trim())) {
      throw Error('Invalid JShell request. Load a supported eclipse manual first.');
    }
    // Serialize calls per session, including parallel calls in one tool batch.
    // Only successful, confirmed snippets become visible to later calls.
    const task = state.tail.then(async () => {
      if (!this.sessions.has(id)) throw Error('Unknown JShell session.');
      const history = state.history;
      if (history.length >= 12 || Buffer.byteLength(history.join('') + code) > 16000) throw Error('Create a new JShell session.');
      if (!await confirmAction('Вычислить выражения JShell на данных VS Code?', code, ctx, permitted)) return declined;
      const root = ctx.workspaceRoot;
      const editor = vscode.window.activeTextEditor?.document.uri;
      const active = root && editor?.scheme === 'file' && await edtPath(root, editor.fsPath).catch(() => undefined);
      const ids = await vscode.commands.getCommands(true);
      ctx.signal?.throwIfAborted();
      if (!permitted() || vscode.workspace.isTrusted === false || !this.sessions.has(id)) return declined;
      const stdout = interpretShell(history, code, {
        project: root && project ? { name: project, path: root } : undefined,
        active: active || '',
        commands: new Set(ids.filter(key => /^(mate1c|workbench|editor|vscode)\.[\w.-]+$/.test(key))),
      });
      history.push(code);
      return ok({ repl_session_id: id, available_bindings: shellBindings, std_out: stdout, std_err: '',
        compilation_errors: [], runtime_errors: [] });
    });
    state.tail = task.then(() => {}, () => {});
    return task;
  }
}
