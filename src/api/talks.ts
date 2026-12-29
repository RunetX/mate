import type { CreateConversationRequest, SendMessageRequest, TalksRules, ToolContent, UiLanguage } from './types';

export function talksLanguage(language: UiLanguage) {
  return language === 'ru' ? 'russian' : 'english';
}

export function emptyRules(): TalksRules {
  return { common_rules: null, workspace_rules: null, projects_rules: {} };
}

// startNewChat receives empty programming/script languages for a normal chat.
// The values returned by loadChat have already been normalized by the service.
export function createTalksBody(req: CreateConversationRequest, language: UiLanguage) {
  return {
    skill_name: req.skill_name ?? 'custom',
    ui_language: talksLanguage(req.ui_language ?? language),
    programming_language: req.programming_language ?? '',
    is_chat: true,
    ...(req.script_language && { script_language: req.script_language }),
    user_instruct: req.user_instruct ?? emptyRules(),
    title_mode: req.title_mode ?? 'smart',
    ...(req.parent_uuid && { parent_uuid: req.parent_uuid }),
  };
}

function userContent(req: Omit<SendMessageRequest, 'parent_uuid'>, modeSwitch = false, steer = false) {
  return {
    content: {
      instruction: typeof req.content === 'string' ? req.content : '',
      ...(req.code?.length && { code: req.code }),
    },
    ...(!modeSwitch && { tools: steer ? null : req.tools ?? [] }),
    ...(req.attachments?.length && { attachments: req.attachments }),
    ...(req.mode && { mode: req.mode }),
    ...(!modeSwitch && !steer && { send_method: req.send_method ?? 'text' }),
    ...(req.command_name && { command_name: req.command_name }),
    ...(req.command_args !== undefined && { command_args: req.command_args }),
    ...(req.plan_file_path && { plan_file_path: req.plan_file_path }),
    ...(req.plan_file_exists !== undefined && { plan_file_exists: req.plan_file_exists }),
    plan_view: req.plan_view || 'chat',
    auto_memory_enabled: req.auto_memory_enabled ?? true,
    ...(req.source && { source: req.source }),
    ...(req.source_run_uuid && { source_run_uuid: req.source_run_uuid }),
  };
}

function plainResult(item: ToolContent) {
  if (!item.plain_content || item.tool_call_id.startsWith('_silent_')) return item;
  const result = { ...item, content: item.plain_content };
  if (typeof item.content !== 'string') return result;
  let data;
  try { data = JSON.parse(item.content); } catch { return result; }
  if (!data || typeof data !== 'object') return result;
  const fields = data.details && typeof data.details === 'object' ? data.details : {};
  const details = { ...fields, ...item.details };
  for (const prefix of ['request_', 'response_']) {
    const key = prefix + 'markdown', alias = prefix + 'markdwon';
    const value = data[key] ?? data[alias] ?? fields[key] ?? fields[alias];
    if (details[key] === undefined && value !== undefined) details[key] = value;
  }
  if (Object.keys(details).length) result.details = details;
  return result;
}

export function talksMessage(req: SendMessageRequest) {
  const parent_uuid = req.parent_uuid ?? null;
  if (req.regenerate) return { parent_uuid, regenerate: true };
  if (req.role !== 'tool') return { parent_uuid, role: 'user', content: userContent(req) };
  return {
    parent_uuid, role: 'tool', content: Array.isArray(req.content) ? req.content.map(plainResult) : req.content,
    ...(req.user_content && { user_content: userContent(req.user_content, req.user_content.modeSwitch, req.user_content.steer) }),
    ...(req.no_generate !== undefined && { no_generate: req.no_generate }),
  };
}
