import { componentPath, selectedWorkspace } from '../project/active';
import * as vscode from 'vscode';
import { ModelRouter } from '../api/modelRouter';
import { ToolCall, ToolContent } from '../api/types';
import { ChatController } from '../chat/chatController';
import { ChatViewProvider } from '../chat/chatViewProvider';
import { getConfig } from '../config';
import { loadWorkmateRules, talksRules } from '../chat/workmateRules';
import { edtRegistry, edtResult } from '../tools/edtTools';
import { ToolRegistry } from '../tools/registry';
import { looksLikeRawToolJson, SkillDefinition, stripCompletionMarker } from './skillParser';
import { renderSkillPrompt } from './skillRenderer';

export interface SkillRunnerDeps {
  client: ModelRouter;
  toolRegistry: ToolRegistry;
  chatController: ChatController;
  chatViewProvider: ChatViewProvider;
  onApiActivity?: () => void;
}

export class SkillRunner {
  constructor(private readonly deps: SkillRunnerDeps) {}

  private getWorkspaceRoot(): string | undefined {
    return selectedWorkspace(vscode.workspace.workspaceFolders);
  }

  /**
   * Renders a skill (executing read-only `!tool()` directives) and runs it interactively in the chat view.
   */
  public async runInChat(
    skill: SkillDefinition,
    vars: Record<string, string>,
    displayLabel?: string,
  ): Promise<void> {
    const selection = this.deps.client.signal;
    const workspaceRoot = this.getWorkspaceRoot();
    const rendered = await renderSkillPrompt(skill, vars, (toolName, args) =>
      this.deps.toolRegistry.executeReadOnlyDirect(toolName, args, { workspaceRoot }),
    );

    await this.deps.chatViewProvider.reveal();
    selection.throwIfAborted();
    await this.deps.chatController.sendSkillPrompt({
      prompt: rendered.prompt,
      commandName: '/' + skill.name,
      commandArgs: vars.user_text ?? '',
      displayLabel: displayLabel ?? `Навык: ${skill.name}`,
      allowedTools: skill.allowedTools,
      startFresh: true,
    });
  }

  /**
   * Executes a skill in headless mode (temporary conversation, read-only tool loop, `#END#` marker
   * and `reject-tool-like-json` enforcement) and returns the clean final assistant text.
   */
  public async runHeadless(
    skill: SkillDefinition,
    vars: Record<string, string>,
    signal?: AbortSignal,
    maxToolRounds = 10,
  ): Promise<string> {
    const workspaceRoot = this.getWorkspaceRoot();
    const client = this.deps.client.temporary();
    signal = signal ? AbortSignal.any([client.signal, signal]) : client.signal;
    signal.throwIfAborted();
    const cfg = getConfig();

    const rendered = await renderSkillPrompt(skill, vars, (toolName, args) =>
      this.deps.toolRegistry.executeReadOnlyDirect(toolName, args, { workspaceRoot, signal }),
    );

    signal.throwIfAborted();
    const talks = client.defaultSource === 'chat_api';
    const root = talks && !vscode.workspace.isTrusted ? undefined : workspaceRoot;
    const created = await client.createConversation(
      talks ? {
        ui_language: cfg.uiLanguage,
        user_instruct: await talksRules(await loadWorkmateRules(root, undefined, true),
          root, root && componentPath(root), vscode.workspace.workspaceFolders?.find(f => f.uri.fsPath === root)?.name),
      } : {
        ui_language: cfg.uiLanguage,
        programming_language: cfg.programmingLanguage,
        script_language: cfg.scriptLanguage,
        title: null,
      },
      signal,
    );

    const allowedSet = skill.allowedTools ? new Set(skill.allowedTools.map(n => n.toLowerCase())) : undefined;
    const registry = talks ? await edtRegistry(this.deps.toolRegistry, {
      root, identity: client.talksIdentity, readOnly: () => true,
    }, allowedSet) : this.deps.toolRegistry;
    const rawTools = cfg.enableTools && client.profile.tools && (!talks || vscode.workspace.isTrusted)
      ? registry.getClientToolDefinitions(talks ? undefined : allowedSet)
        .filter(t => !talks || registry.isReadOnly(t.name) && !registry.isSelfConfirming(t.name))
      : undefined;
    const clientTools = rawTools && rawTools.length > 0 ? rawTools : undefined;

    let lastUuid: string | null = null;
    let finalText = '';

    const consumeOnce = async (
      request: Parameters<ModelRouter['streamMessage']>[1],
    ): Promise<ToolCall[]> => {
      signal.throwIfAborted();
      let pendingCalls: ToolCall[] = [];
      for await (const ev of client.streamMessage(created.uuid, request, signal)) {
        if (ev.type === 'echo' && ev.uuid) {
          lastUuid = ev.uuid;
        } else if (ev.type === 'assistant_final') {
          if (ev.uuid) {
            lastUuid = ev.uuid;
          }
          finalText = ev.content;
          pendingCalls = ev.toolCalls;
        }
      }
      return pendingCalls;
    };

    try {
      let pendingToolCalls = await consumeOnce({
        parent_uuid: null,
        role: 'user',
        content: rendered.prompt,
        ...(talks && { mode: 'build' as const, send_method: 'command' as const,
          command_name: '/' + skill.name, command_args: vars.user_text ?? '' }),
        tools: clientTools,
      });

      let round = 0;
      while (pendingToolCalls.length > 0 && !signal?.aborted && round < maxToolRounds) {
        round += 1;
        const toolResults: ToolContent[] = [];

        for (const call of pendingToolCalls) {
          const isAllowed = talks ?
            clientTools?.some(t => t.name === call.function.name) && root === this.getWorkspaceRoot() && vscode.workspace.isTrusted :
            allowedSet === undefined ||
            [...allowedSet].some((a) => a.toLowerCase() === call.function.name.toLowerCase());
          const isReadOnly = registry.isCallReadOnly(call);

          if (signal?.aborted || !client.profile.tools || !cfg.enableTools || !isAllowed || !isReadOnly) {
            toolResults.push({
              tool_call_id: call.id,
              status: 'rejected',
              content: !isAllowed
                ? `Инструмент "${call.function.name}" не разрешён навыком "${skill.name}".`
                : `В фоновом режиме навыка разрешены только read-only вызовы ("${call.function.name}" отклонён).`,
            });
            continue;
          }

          const started = performance.now();
          const { toolContent: res, meta } = await registry.executeToolCallWithMeta(call, {
            workspaceRoot,
            signal,
          });
          toolResults.push(talks ? edtResult(call.function.name, res, Math.floor(performance.now() - started),
            call.function.arguments, cfg.uiLanguage, meta) : res);
        }

        pendingToolCalls = await consumeOnce({
          parent_uuid: lastUuid,
          role: 'tool',
          content: toolResults,
        });
      }

      // Enforce `reject-tool-like-json` once if the model printed a raw tool JSON instead of final text
      if (!talks && skill.rejectToolLikeJson && looksLikeRawToolJson(finalText) && !signal?.aborted) {
        await consumeOnce({
          parent_uuid: lastUuid,
          role: 'user',
          content:
            'Не печатай вызов инструмента как JSON-текст. Либо выполни настоящий function call, либо верни итоговый текстовый результат по инструкции.',
        });
      }

      signal.throwIfAborted();
      if (!talks) this.deps.onApiActivity?.();
      const cleaned = stripCompletionMarker(finalText, skill.completionMarker);
      return cleaned.text;
    } finally {
      client.deleteConversation(created.uuid).catch(() => {
        // Ignore cleanup errors
      });
    }
  }
}
