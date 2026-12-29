export type UiLanguage = 'ru' | 'en';
export type ScriptLanguage = 'ru' | 'en';
export type MessageRole = 'user' | 'assistant' | 'tool';
export type ApiMode = 'auto' | 'chat_api' | 'public_v1';
export type ConversationSource = 'chat_api' | 'public_v1';
export type ToolApprovalMode = 'confirm' | 'changes' | 'auto' | 'readonly';
export type ChatWorkMode = 'build' | 'plan';

export type ToolStatus =
  | 'ok'
  | 'accepted'
  | 'rejected'
  | 'error'
  | 'timeout'
  | 'ignored';

export interface TalksRule { path: string; content: string }
export interface TalksRules {
  common_rules: TalksRule | null;
  workspace_rules: TalksRule | null;
  projects_rules: Record<string, TalksRule>;
}

export interface CreateConversationRequest {
  user_instruct?: TalksRules;
  title_mode?: 'smart' | 'always' | 'manual';
  parent_uuid?: string;
  ui_language?: UiLanguage;
  programming_language?: string;
  script_language?: ScriptLanguage;
  title?: string | null;
  skill_name?: string;
}

export interface CreateConversationResponse {
  uuid: string;
  create_time: string;
  source?: ConversationSource;
}

export interface ConversationSummary {
  uuid: string;
  local?: boolean;
  linked?: boolean;
  skill_name?: string;
  title?: string | null;
  create_time: string;
  last_activity: string;
  ui_group?: string;
  parent_uuid?: string | null;
  is_subagent?: boolean;
  /** Folder name when this dialog belongs to an EDT / web chat folder */
  folder_title?: string;
  /** Backend API that returned/owns this dialog */
  source?: ConversationSource;
}

export interface ListConversationsResponse {
  conversations: ConversationSummary[];
}

export interface ClientTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCallFunction {
  name: string;
  arguments: string;
}

export interface ToolCall {
  id: string;
  function: ToolCallFunction;
}

export interface ToolCallDelta {
  index?: number;
  id?: string | null;
  function?: {
    name?: string | null;
    arguments?: string | null;
  } | null;
}

export interface ToolContent {
  name?: string;
  role?: 'tool';
  durationMs?: number;
  plain_content?: string;
  content?: string | null;
  structured_content?: Record<string, unknown>;
  details?: Record<string, unknown>;
  tool_call_id: string;
  status: ToolStatus;
}

export interface AssistantMessageContent {
  content?: string | null;
  reasoning_content?: string | null;
  tool_calls?: ToolCall[] | null;
}

export interface AssistantMessageContentDelta {
  content?: string | null;
  reasoning_content?: string | null;
  tool_calls?: ToolCallDelta[] | null;
  /** Present on server tool progress packets (uuid === "") */
  tool_call_id?: string | null;
  name?: string | null;
}

export interface ChatApiCodeAttachment {
  path?: string;
  content?: string;
}

export interface ChatApiUserMessageContent {
  attachments?: { uuid: string }[];
  source_run_uuid?: string;
  content?: {
    instruction?: string;
    code?: ChatApiCodeAttachment[];
  };
  instruction?: string;
  code?: ChatApiCodeAttachment[];
  tools?: ClientTool[];
}

export interface ConversationFeedback {
  type: string;
  content?: {
    score?: number;
    comment?: string;
  };
}

export interface ConversationMessage {
  uuid: string;
  details?: { source_run_uuid?: string };
  modelLabel?: string;
  providerId?: string;
  displayText?: string;
  parent_uuid: string | null;
  role: MessageRole;
  content:
    | string
    | ChatApiUserMessageContent
    | AssistantMessageContent
    | ToolContent
    | ToolContent[]
    | null;
  create_time?: string;
  feedbacks?: ConversationFeedback[];
}

export interface ConversationDetails {
  uuid: string;
  is_subagent?: boolean;
  parent_uuid?: string | null;
  create_time: string;
  skill_name?: string;
  title?: string | null;
  current_branch_uuid?: string | null;
  context_tokens?: ContextTokensResponse;
  details?: {
    ui_language?: string;
    script_language?: string;
    programming_language?: string;
    title_mode?: 'manual' | 'smart' | 'always';
    plan_file_path?: string;
    plan_file_exists?: boolean;
  };
  messages: ConversationMessage[];
  source?: ConversationSource;
}

export interface TalksUserFields {
  code?: ChatApiCodeAttachment[];
  attachments?: { uuid: string }[];
  send_method?: 'command' | 'text' | 'voice' | 'subagent';
  source?: 'subagent';
  source_run_uuid?: string;
  command_name?: string;
  command_args?: string;
  plan_file_path?: string;
  plan_file_exists?: boolean;
  plan_view?: string;
  auto_memory_enabled?: boolean;
}

export interface SendMessageRequest extends TalksUserFields {
  /** Confirmed server anchors in this branch, for talks 404 recovery only. */
  previousParents?: string[];
  user_content?: TalksUserFields & { content: string; tools?: ClientTool[]; mode?: ChatWorkMode; modeSwitch?: boolean; steer?: boolean };
  parent_uuid: string | null;
  /** Text for the timeline, excluding injected rules and attachment bodies. */
  displayText?: string;
  role?: 'user' | 'tool';
  content?: string | ToolContent[];
  tools?: ClientTool[];
  no_generate?: boolean;
  /** True for `/chat_api/v1` server-side answer regeneration (`{ parent_uuid, regenerate: true }`) */
  regenerate?: boolean;
  /** Optional EDT work mode (`build` | `plan`) sent on `/chat_api/v1` user messages */
  mode?: ChatWorkMode;
}

export interface SseRawPacket {
  render_info?: unknown[] | null;
  details?: { finish_reason?: string; max_context_length?: number };
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  interrupted?: boolean;
  uuid?: string;
  parent_uuid?: string | null;
  role?: MessageRole | null;
  content?: AssistantMessageContent | ToolContent | string | null;
  content_delta?: AssistantMessageContentDelta | null;
  finished?: boolean;
  error?: string | Record<string, unknown>;
  error_type?: string;
}

export interface ContextTokensResponse {
  token_count: number;
  max_context_length: number;
}

export interface CompactRequest {
  instruction?: string;
}

export interface CompactResponse {
  success: boolean;
  result?: {
    status: 'compact_finished' | 'compact_limited' | 'COMPACT_FINISHED' | 'COMPACT_LIMITED';
    input_token_count?: number | string;
    result_token_count?: number | string;
  } | null;
}

export interface TitleResponse {
  title: string;
}

export interface BudgetLimitWindow {
  used_percent: number;
  resets_at: string | null;
}

export interface BudgetResponse {
  limits: {
    sliding_5h: BudgetLimitWindow;
    weekly: BudgetLimitWindow;
  };
}

export interface ApiErrorResponse {
  error: string | Record<string, unknown>;
  error_type: string;
}

export class NaparnikApiError extends Error {
  public readonly statusCode: number;
  public readonly errorType: string;
  public readonly rawError: string | Record<string, unknown>;

  constructor(
    statusCode: number,
    errorType: string,
    rawError: string | Record<string, unknown>,
    message?: string,
  ) {
    super(message ?? formatApiErrorMessage(statusCode, errorType, rawError));
    this.name = 'NaparnikApiError';
    this.statusCode = statusCode;
    this.errorType = errorType;
    this.rawError = rawError;
  }
}

export function formatApiErrorMessage(
  statusCode: number,
  errorType: string,
  rawError: string | Record<string, unknown>,
): string {
  const details =
    typeof rawError === 'string'
      ? rawError
      : rawError
        ? JSON.stringify(rawError)
        : '';

  switch (errorType) {
    case 'no_token':
    case 'invalid_token':
    case 'token_not_found':
      return 'Недействительный или отсутствующий API-ключ code.1c.ai. Проверьте ключ в команде «Кент: Задать API-ключ».';
    case 'budget_exceeded':
      return 'Исчерпан лимит использования code.1c.ai (5-часовое окно или недельный лимит). Проверьте время сброса в Status Bar.';
    case 'no_active_tariff':
      return 'У API-ключа нет активного тарифа на code.1c.ai.';
    case 'access_denied':
    case 'user_conversation_conflict':
      return 'Нет доступа к указанному диалогу.';
    case 'resource_not_found':
      return 'Диалог или сообщение не найдено на сервере.';
    case 'conflict':
      return 'Конфликт состояния: возможно, генерация в этом диалоге ещё не завершена.';
    case 'validation':
      return `Ошибка валидации запроса${details ? `: ${details}` : ''}.`;
    case 'insufficient_context':
      return 'Недостаточно контекста для генерации заголовка диалога.';
    case 'rate_limit_exceeded':
      return 'Превышен лимит частоты запросов. Повторите попытку через несколько секунд.';
    case 'llm':
      return 'Сервис генерации code.1c.ai временно недоступен. Попробуйте позже.';
    case 'internal':
    case 'connection':
    case 'database':
      return `Внутренняя ошибка сервера code.1c.ai (${errorType}).`;
    default:
      if (statusCode === 401) {
        return 'Ошибка авторизации (401). Проверьте API-ключ code.1c.ai.';
      }
      if (statusCode === 402) {
        return 'Ограничение тарифа или бюджета (402).';
      }
      if (statusCode === 429) {
        return 'Слишком много запросов (429). Повторите попытку позже.';
      }
      return `Ошибка API code.1c.ai (${statusCode}${errorType ? `, ${errorType}` : ''})${details ? `: ${details}` : ''}`;
  }
}
