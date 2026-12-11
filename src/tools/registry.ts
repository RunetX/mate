import { ClientTool, ToolCall, ToolContent } from '../api/types';

export interface ToolExecutionContext {
  workspaceRoot: string | undefined;
  signal?: AbortSignal;
}

export interface RegisteredTool {
  definition: ClientTool;
  readOnly: boolean;
  execute: (
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => Promise<{
    status: 'ok' | 'rejected' | 'error';
    content: string;
  }>;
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

  public getClientToolDefinitions(): ClientTool[] {
    return [...this.tools.values()].map((t) => t.definition);
  }

  public async executeToolCall(
    call: ToolCall,
    ctx: ToolExecutionContext,
    timeoutMs = 30000,
  ): Promise<ToolContent> {
    const tool = this.tools.get(call.function.name);
    if (!tool) {
      return {
        tool_call_id: call.id,
        status: 'error',
        content: `Неизвестный клиентский инструмент: ${call.function.name}`,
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
            tool_call_id: call.id,
            status: 'error',
            content: 'Аргументы инструмента должны быть JSON-объектом.',
          };
        }
      } catch (err) {
        return {
          tool_call_id: call.id,
          status: 'error',
          content: `Некорректный JSON аргументов инструмента: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        tool.execute(parsedArgs, ctx),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('__TIMEOUT__')), timeoutMs);
        }),
      ]);

      return {
        tool_call_id: call.id,
        status: result.status,
        content: result.content,
      };
    } catch (err) {
      if (err instanceof Error && err.message === '__TIMEOUT__') {
        return {
          tool_call_id: call.id,
          status: 'timeout',
          content: `Превышено время выполнения инструмента ${call.function.name} (${Math.round(timeoutMs / 1000)}с).`,
        };
      }
      return {
        tool_call_id: call.id,
        status: 'error',
        content: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }
}
