import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { confirmAction, declined } from './edtExternal';
import { interpretShell, shellBindings } from './edtShellInterpreter';
import { edtPath } from './edtWorkspace';
import type { ToolExecutionContext } from './registry';
import workspaceManual from './edtManuals.json';

type Args = Record<string, unknown>;
const ok = (data: unknown) => ({ status: 'ok' as const, content: JSON.stringify(data, null, 2) });
// Keep examples for UI and command access inside the interpreter's
// supported read-only subset. No Eclipse command can be executed.
const manuals = [
  ...[
    ['active_workbench', 'Inspect Active Workbench UI', 'workbench',
      'Read active window, page, and editor from the running Eclipse UI.',
      'System.out.println(workbench.getActiveWorkbenchWindow().getActivePage());'],
    ['eclipse_overview', 'Eclipse JShell Overview', 'workspaceRoot',
      'Choose bindings and guardrails for Eclipse UI and workspace automation.',
      'Use workspace_projects, active_workbench or execute_command to inspect the current VS Code snapshot.'],
    ['execute_command', 'Execute IDE Commands via JShell', 'commandService',
      'Check a command in the current editor.',
      'var cmd = commandService.getCommand("editor.action.formatDocument"); System.out.println(cmd.isDefined());'],
  ].map(([manual_id, title, binding, summary, example]) => ({
    manual_id, scope: 'eclipse', category: 'misc', title, recommended_bindings: [binding],
    summary, guide_markdown: 'Read-only VS Code snapshot. No command execution, class loading or file access.\n' + example,
  })),
  ...workspaceManual,
];
type Manual = (typeof manuals)[number];
// EclipsePlatformBindingProvider keywords are used for ranking, but are
// never part of the JSON returned by JShellManualMcpTool.
const keywords: Record<string, string[]> = {
  eclipse_overview: ['overview', 'eclipse', 'ui', 'workspace', 'bindings'],
  active_workbench: ['active window', 'active editor', 'workbench', 'selection'],
  workspace_projects: ['workspace', 'project', 'resource', 'projects'],
  execute_command: ['command', 'execute command', 'handler', 'ide action', 'run command', 'parameterized'],
};

function score(entry: Manual, query: string) {
  if (entry.manual_id === query) return 200;
  const title = entry.title.toLowerCase();
  if (title === query) return 180;
  if (title.includes(query)) return 140;
  if (entry.summary.toLowerCase().includes(query)) return 80;
  const words = keywords[entry.manual_id];
  if (words.includes(query)) return 160;
  return words.some(word => word.includes(query) || query.includes(word)) ? 110 : 0;
}

function findManual(args: Args) {
  const invalid = () => { throw Error('Cannot deserialize arguments. Use {} to list scenarios or provide {"scenario":"execute_command"}.'); };
  function field(value: unknown) {
    if (value == null) return;
    if (typeof value === 'object') invalid();
    return String(value);
  }
  const scenario = field(args.scenario), category = field(args.category);
  const query = scenario?.trim().toLowerCase() ?? '';
  const filter = category?.trim().toLowerCase();
  const scope = field(args.api_scope)?.trim().toLowerCase();
  const api_scope = scope === 'eclipse' || scope === 'edt' ? scope : 'both';
  const limit = args.max_results ?? 5;
  if (!['number', 'string'].includes(typeof limit) || !String(limit).trim() || !Number.isInteger(Number(limit)) ||
      Number(limit) < -2147483648 || Number(limit) > 2147483647) invalid();
  const entries = manuals.filter(m => (api_scope === 'both' || api_scope === m.scope) && (!filter || m.category === filter));
  const compact = ({ manual_id, category }: Manual) => ({ manual_id, category });
  const base = { query: scenario, api_scope, category };
  if (!query && filter) return ok({ status: 'browse', ...base, matched_scenarios: entries });
  const available_scenarios = entries.map(compact);
  if (!query) return ok({ status: 'directory', ...base, available_scenarios, matched_scenarios: [] });
  const ranked = entries.map(entry => ({ entry, score: score(entry, query) })).filter(r => r.score > 0)
    .sort((a, b) => b.score - a.score || (a.entry.title < b.entry.title ? -1 : 1));
  if (!ranked.length) {
    const tokens = query.split(/\s+|_/).filter(t => t.length >= 3);
    const suggestions = entries.filter(m => tokens.some(t => m.manual_id.includes(t) || m.title.toLowerCase().includes(t)))
      .slice(0, 3).map(compact);
    return ok({ status: 'not_matched', ...base, suggestions, available_scenarios, matched_scenarios: [] });
  }
  if (ranked[0].score >= 180) return ok({ status: 'exact', ...base, matched_scenarios: [ranked[0].entry] });
  const matched_scenarios = ranked.slice(0, Number(limit) > 0 ? Number(limit) : 5).map(r => r.entry);
  return ok({ status: 'fuzzy', ...base, available_scenarios, matched_scenarios });
}

interface Session {
  history: string[];
  tail: Promise<void>;
}

export class ShellSessions {
  private readonly sessions = new Map<string, Session>();

  async invoke(name: string, args: Args, ctx: ToolExecutionContext, permitted: () => boolean, project?: string) {
    if (name === 'JShellManual') return findManual(args);
    if (name === 'JShellSession') {
      if (Object.keys(args).length) throw Error('JShellSession takes no parameters.');
      const id = randomUUID();
      if (this.sessions.size >= 8) this.sessions.delete(this.sessions.keys().next().value!);
      this.sessions.set(id, { history: [], tail: Promise.resolve() });
      return ok({ repl_session_id: id, available_bindings: shellBindings });
    }
    for (const key of ['repl_session_id', 'code', 'scope', 'request_description', 'response_description']) {
      const value = args[key];
      if (typeof value === 'string' && value.trim()) continue;
      const hint = key === 'scope' ? ' Allowed values: eclipse.'
        : key === 'repl_session_id' ? ' Use JShellSession tool to create a session first.' : '';
      throw Error('Missing required parameter \x60' + key + '\x60.' + hint);
    }
    if (String(args.scope).toLowerCase().trim() !== 'eclipse') {
      throw Error('Unsupported \x60scope\x60: ' + args.scope + '. Allowed values: eclipse.');
    }
    if (!Array.isArray(args.manual_ids) || !args.manual_ids.length) {
      throw Error('Missing required parameter \x60manual_ids\x60. Call JShellManual first and pass back the \x60manual_id\x60 value(s) you received. This parameter forces you to load the scenario-specific guide before any EDT metadata or project CRUD via JShell.');
    }
    const id = String(args.repl_session_id);
    const state = this.sessions.get(id);
    if (!state) throw Error('Session not found. Use JShellSession tool to create a session first.');
    const code = args.code as string;
    if (code.length > 4096 || args.manual_ids.some(v => !manuals.some(m => m.manual_id === v))) {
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
