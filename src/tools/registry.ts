import { ClientTool, ToolCall, ToolContent } from '../api/types';

export interface ToolExecutionContext {
  workspaceRoot: string | undefined;
  signal?: AbortSignal;
  /** When true, self-confirming tools apply changes directly without modal/diff confirmation prompts (rollback stack is still recorded). */
  autoApprove?: boolean;
  /** Recheck the resolved target immediately before committing a reviewed change. */
  validateWrite?: (file: string, expected?: string) => Promise<void>;
}

export interface ToolExecutionMeta {
  /** Console, limits and nested calls observed by the isolated talks Code tool. */
  codeDetails?: Record<string, unknown>;
  /** Set exclusively by the host deadline, never derived from guest error fields. */
  codeTimedOut?: boolean;
  /** First hit per file for EDT's files_with_matches / count Markdown, omitted from the JSON data. */
  searchLines?: number[];
  svg?: { source: string; warnings: string[]; viewBox?: string; count: number };
  planFile?: string;
  mutation?: { removedLines?: number; startColumn?: number; endColumn?: number; firstLine?: number; lastLine?: number };
  filePath?: string;
  startLine?: number;
  endLine?: number;
  rollbackId?: string;
  hasDiff?: boolean;
}

export interface RegisteredTool {
  definition: ClientTool;
  readOnly: boolean;
  /** Override the default 30 s deadline for long-running processes that honor ctx.signal. */
  timeoutMs?: number;
  /**
   * Optional fine-grained check for tools that support both read-only and mutating calls (e.g. `git`).
   */
  isReadOnlyArgs?: (args: Record<string, unknown>) => boolean;
  /**
   * True when the tool already asks for explicit user confirmation itself (e.g. diff preview or modal dialog),
   * avoiding a duplicate approval card in chat.
   */
  selfConfirming?: boolean;
  execute: (
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => Promise<{
    status: 'ok' | 'rejected' | 'error';
    content: string;
    plain_content?: string;
    meta?: ToolExecutionMeta;
  }>;
}

function parseArgsSafe(rawArguments?: string): Record<string, unknown> | null {
  if (!rawArguments || rawArguments.trim().length === 0) {
    return {};
  }
  try {
    const parsed = JSON.parse(rawArguments);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  public register(tool: RegisteredTool): void {
    this.tools.set(tool.definition.name, tool);
  }

  public get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  public has(name: string): boolean {
    return this.tools.has(name);
  }

  public isReadOnly(name: string): boolean {
    return this.tools.get(name)?.readOnly ?? false;
  }

  public isSelfConfirming(name: string): boolean {
    return this.tools.get(name)?.selfConfirming ?? false;
  }

  public isCallReadOnly(call: ToolCall): boolean {
    const tool = this.tools.get(call.function.name);
    if (!tool) {
      return false;
    }
    if (tool.readOnly) {
      return true;
    }
    if (tool.isReadOnlyArgs) {
      const parsed = parseArgsSafe(call.function.arguments);
      return parsed !== null && tool.isReadOnlyArgs(parsed);
    }
    return false;
  }

  /**
   * Returns registered tool definitions, optionally restricted to an explicit allowlist
   * (e.g., from a skill's `allowed-tools`). Passing an empty Set returns `[]`.
   */
  public getClientToolDefinitions(allowedTools?: ReadonlySet<string>): ClientTool[] {
    if (allowedTools === undefined) {
      return [...this.tools.values()].map((t) => t.definition);
    }
    const lowerAllowed = new Set([...allowedTools].map((n) => n.toLowerCase()));
    return [...this.tools.values()]
      .filter((t) => lowerAllowed.has(t.definition.name.toLowerCase()))
      .map((t) => t.definition);
  }

  /**
   * Executes a strictly read-only tool call directly (used for SKILL.md `!tool()` pre-processing).
   */
  public async executeReadOnlyDirect(
    toolName: string,
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
    timeoutMs = 20_000,
  ): Promise<{ status: 'ok' | 'rejected' | 'error'; content: string }> {
    const tool =
      this.tools.get(toolName) ??
      [...this.tools.values()].find(
        (t) => t.definition.name.toLowerCase() === toolName.toLowerCase(),
      );
    if (!tool) {
      return { status: 'error', content: `Инструмент "${toolName}" не зарегистрирован.` };
    }
    const allowedReadOnly = tool.readOnly || (tool.isReadOnlyArgs?.(args) ?? false);
    if (!allowedReadOnly) {
      return {
        status: 'rejected',
        content: `Вызов "${toolName}" запрещён на этапе препроцессинга !tool() — разрешены только read-only операции.`,
      };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        tool.execute(args, ctx),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('__TIMEOUT__')), timeoutMs);
        }),
      ]);
    } catch (err) {
      if (err instanceof Error && err.message === '__TIMEOUT__') {
        return {
          status: 'error',
          content: `Превышено время выполнения ${toolName} (${Math.round(timeoutMs / 1000)}с).`,
        };
      }
      return {
        status: 'error',
        content: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  public async executeToolCallWithMeta(
    call: ToolCall,
    ctx: ToolExecutionContext,
    timeoutMs?: number,
  ): Promise<{ toolContent: ToolContent; meta?: ToolExecutionMeta }> {
    const tool = this.tools.get(call.function.name);
    if (!tool) {
      return {
        toolContent: {
          tool_call_id: call.id,
          status: 'error',
          content: `Неизвестный клиентский инструмент: ${call.function.name}`,
        },
      };
    }

    let parsedArgs: Record<string, unknown> = {};
    if (call.function.arguments && call.function.arguments.trim().length > 0) {
      try {
        const raw = JSON.parse(call.function.arguments);
        if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
          parsedArgs = raw as Record<string, unknown>;
        } else {
          return {
            toolContent: {
              tool_call_id: call.id,
              status: 'error',
              content: 'Аргументы инструмента должны быть JSON-объектом.',
            },
          };
        }
      } catch (err) {
        return {
          toolContent: {
            tool_call_id: call.id,
            status: 'error',
            content: `Некорректный JSON аргументов инструмента: ${err instanceof Error ? err.message : String(err)}`,
          },
        };
      }
    }

    const deadline = timeoutMs ?? tool.timeoutMs ?? 30_000;
    const timeout = new AbortController();
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout.signal]) : timeout.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        tool.execute(parsedArgs, { ...ctx, signal }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error('__TIMEOUT__'));
            timeout.abort();
          }, deadline);
        }),
      ]);

      return {
        toolContent: {
          tool_call_id: call.id,
          status: result.status,
          content: result.content,
          ...(result.plain_content !== undefined && { plain_content: result.plain_content }),
        },
        meta: result.meta,
      };
    } catch (err) {
      if (err instanceof Error && err.message === '__TIMEOUT__') {
        return {
          toolContent: {
            tool_call_id: call.id,
            status: 'timeout',
            content: `Превышено время выполнения инструмента ${call.function.name} (${Math.round(deadline / 1000)}с).`,
          },
        };
      }
      return {
        toolContent: {
          tool_call_id: call.id,
          status: 'error',
          content: err instanceof Error ? err.message : String(err),
        },
      };
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  public async executeToolCall(
    call: ToolCall,
    ctx: ToolExecutionContext,
    timeoutMs?: number,
  ): Promise<ToolContent> {
    const { toolContent } = await this.executeToolCallWithMeta(call, ctx, timeoutMs);
    return toolContent;
  }
}
