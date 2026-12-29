import * as vscode from 'vscode';
import type { ChatWorkMode, UiLanguage } from '../api/types';
import type { RegisteredTool, ToolRegistry } from './registry';
import { profileJson, profiling } from './edtAnalysis';
import { validateQuery } from './edtValidateQuery';
import { multiTool } from './edtCode';
import { executeProcess, fetchPage } from './edtExternal';
import { planTools, PlanDraft } from './edtPlan';
import { debug1C, importProjects, readDebug } from './edtProjectTools';
import { WriteRefusals } from './edtMutations';
import { ShellSessions } from './edtShell';

export class EdtDialog {
  constructor(readonly refusal: (file: string) => ReturnType<WriteRefusals['forDialog']>) {}
  readonly plan = new PlanDraft();
  readonly shell = new ShellSessions();
}

// Drafts and REPL state never cross accounts, workspace roots or chat ids.
export class EdtDialogs {
  private readonly open = new Map<string, EdtDialog>();
  private readonly refusals = new WriteRefusals();
  clear() { this.open.clear(); this.refusals.clear(); }
  get(uuid: string, root?: string) {
    const key = JSON.stringify([uuid, root]);
    const dialog = this.open.get(key) ?? new EdtDialog(file => this.refusals.forDialog(uuid, file));
    this.open.delete(key);
    if (this.open.size >= 32) this.open.delete(this.open.keys().next().value!);
    this.open.set(key, dialog);
    return dialog;
  }
}

export interface DialogContext {
  state: EdtDialog;
  infobases?: import('../project/infobases').Infobases;
  platformVersion?: string;
  instruction?: string;
  planPath?: () => string | undefined;
  language?: UiLanguage;
  conversationTools?: () => Promise<string[]>;
  mode: () => ChatWorkMode;
  permitExternal: () => boolean;
  permitNested: () => boolean;
}

type Action = Omit<RegisteredTool, 'definition'>;
export function dialogTools(dialog: DialogContext, registry: ToolRegistry, project?: string) {
  const actions = new Map<string, Action>();
  const { state, mode, permitExternal, permitNested } = dialog;
  const interactive = typeof vscode.window?.showWarningMessage === 'function';
  for (const name of planTools) actions.set(name, {
    execute: state.plan.action(name, mode, dialog.planPath, dialog.language, dialog.instruction), readOnly: name === 'ReadPlanFile',
  });
  // NoCall has no IDE action. The web client acknowledges this specific test
  // tool as accepted after the Java bridge returns it in unknownCalls.
  actions.set('NoCall', { readOnly: true, execute: async args => {
    if (Object.keys(args).length) throw Error('NoCall takes no arguments.');
    return { status: 'ok', content: '' };
  } });
  actions.set('GetProfilingHistory', { readOnly: true, execute: async (args, ctx) =>
    ({ status: 'ok', content: profileJson(await profiling(args, ctx)) }) });
  actions.set('ValidateQuery', { readOnly: true, execute: async (args, ctx) =>
    ({ status: 'ok', content: JSON.stringify(await validateQuery(args, ctx, project ?? '')) }) });
  actions.set('Code', { readOnly: true, timeoutMs: 62000, execute: multiTool(registry, permitNested, dialog.conversationTools) });
  if (!interactive) return actions;
  const external = { readOnly: false, selfConfirming: true, timeoutMs: 300000 };
  actions.set('Fetch', { ...external, execute: (args, ctx) => fetchPage(args, ctx, permitExternal) });
  actions.set('Execute', { ...external, execute: (args, ctx) => executeProcess(args, ctx, permitExternal) });
  if (typeof vscode.workspace.updateWorkspaceFolders === 'function') actions.set('ImportProjects', {
    ...external, isReadOnlyArgs: args => args.operation === 'scan' && !args.delete_contents,
    execute: (args, ctx) => importProjects(args, ctx, permitExternal),
  });
  if (vscode.debug) actions.set('1c_debug', { ...external, timeoutMs: 1_260_000, isReadOnlyArgs: readDebug,
    execute: (args, ctx) => debug1C(args, ctx, permitExternal, dialog.infobases, project, dialog.platformVersion) });
  if (typeof vscode.commands?.getCommands === 'function') {
    for (const name of ['JShellManual', 'JShellSession', 'JShell']) actions.set(name, {
      ...(name === 'JShell' ? external : { readOnly: true }),
      execute: (args, ctx) => state.shell.invoke(name, args, ctx, permitExternal, project),
    });
  }
  return actions;
}
