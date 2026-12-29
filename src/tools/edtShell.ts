import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { confirmAction, declined } from './edtExternal';
import { edtPath, projectInfo } from './edtWorkspace';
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
  manual_id, title, category: 'eclipse', scope: 'eclipse', recommended_bindings: [binding],
  summary: title, guide_markdown: 'Read-only VS Code snapshot. No command execution, class loading or file access.\n' + example,
}));
const bindings = ['workspaceRoot', 'workbench', 'commandService'];
const encode = (data: string) => Buffer.from(data).toString('base64');
const ok = (data: unknown) => ({ status: 'ok' as const, content: JSON.stringify(data) });

export async function findShell(root?: string) {
  const home = process.env.JAVA_HOME;
  const bin = home && path.isAbsolute(home) ? path.join(home, 'bin') : process.platform !== 'win32' ? '/usr/bin' : undefined;
  if (!bin) return;
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const java = path.join(bin, 'java' + suffix);
  const file = path.resolve(__dirname, path.basename(__dirname) === 'dist' ? '..' : '../..', 'media/edt/KentShell.java');
  try {
    await Promise.all([java, path.join(bin, 'jshell' + suffix), file].map(p => fs.access(p)));
    const exe = await fs.realpath(java);
    const release = await fs.readFile(path.resolve(path.dirname(exe), '../release'), 'utf8');
    const version = /^JAVA_VERSION="(\d+)/m.exec(release);
    if (!version || Number(version[1]) < 17) return;
    if (root) {
      const rel = path.relative(root, exe);
      if (!path.isAbsolute(rel) && !rel.startsWith('..' + path.sep)) return;
    }
    return { exe, file };
  } catch { return; }
}

type Runtime = NonNullable<Awaited<ReturnType<typeof findShell>>>;
export class ShellSessions {
  private readonly sessions = new Map<string, string[]>();

  async invoke(name: string, args: Args, ctx: ToolExecutionContext, runtime: Runtime, permitted: () => boolean) {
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
      this.sessions.set(id, []);
      return ok({ repl_session_id: id, available_bindings: bindings });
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
    if (state.length >= 12 || state.join('').length > 16000) throw Error('Create a new JShell session.');
    if (!await confirmAction('Выполнить ограниченный фрагмент Java в JShell?', code, ctx, permitted)) return declined;
    const root = ctx.workspaceRoot;
    const project = projectInfo(root);
    const editor = vscode.window.activeTextEditor?.document.uri;
    const active = root && editor?.scheme === 'file' && await edtPath(root, editor.fsPath).catch(() => undefined);
    const ids = (await vscode.commands.getCommands(true)).filter(key => /^(mate1c|workbench|editor|vscode)\.[\w.-]+$/.test(key));
    const snapshot = [project?.name ?? '', root ?? '', active || '', ids.join(',')];
    if (snapshot.some(s => /[\r\n]/.test(s))) throw Error('Invalid snapshot.');
    ctx.signal?.throwIfAborted();
    if (!permitted()) return declined;
    // No user classpath, JAVA_TOOL_OPTIONS, shell, startup file, command-line
    // fragments or workspace cwd. KentShell re-emits only a small Java grammar.
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile(runtime.exe, ['-Xmx128m', '-XX:+DisableAttachMechanism', '--source', '17', runtime.file], {
        windowsHide: true, cwd: path.dirname(runtime.file), signal: ctx.signal, timeout: 20000, maxBuffer: 65536,
        env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP }, encoding: 'utf8',
      }, (error, output, stderr) => {
        if (error) reject(Error(stderr.match(/Unsupported JShell operation: \w+/)?.[0] ?? 'JShell rejected the snippet or the JDK is unavailable.'));
        else resolve(output);
      });
      child.stdin?.on('error', reject);
      child.stdin?.end([...snapshot, ...state, encode(code)].join('\n') + '\n');
    });
    ctx.signal?.throwIfAborted();
    if (!permitted()) return declined;
    state.push(encode(code));
    return ok({ repl_session_id: id, available_bindings: bindings, std_out: stdout, std_err: '',
      compilation_errors: [], runtime_errors: [] });
  }
}
