import {
  ChatWorkMode,
  ContextTokensResponse,
  ConversationSummary,
  ToolApprovalMode,
  ToolCall,
  ToolStatus,
} from '../api/types';

export interface UiToolExecution {
  toolCallId: string;
  name: string;
  arguments: string;
  isServerTool: boolean;
  status: 'pending_approval' | 'running' | ToolStatus;
  result?: string | null;
  filePath?: string;
  startLine?: number;
  endLine?: number;
  rollbackId?: string;
  hasDiff?: boolean;
  rolledBack?: boolean;
}

export interface UiMessage {
  modelLabel?: string;
  id: string;
  parentUuid?: string | null;
  role: 'user' | 'assistant';
  content: string;
  reasoningContent?: string;
  toolCalls?: ToolCall[];
  toolExecutions?: UiToolExecution[];
  streaming?: boolean;
  like?: boolean | null;
}

export interface UiAttachment {
  id: string;
  label: string;
  kind: 'file' | 'selection' | 'diagnostics';
  code?: { path?: string; content: string };
  uuid?: string;
  content: string;
}

export interface UiSkillSummary {
  name: string;
  description: string;
  source: 'builtin' | 'workspace';
}

export interface UiWorkmateRuleSummary {
  scope: 'global' | 'workspace';
  path: string;
}

export interface CompactStatus {
  phase: 'pending' | 'running' | 'done' | 'warning' | 'error';
  message: string;
}

export interface ChatStateSnapshot {
  modelLabel: string;
  nativeModel: boolean;
  talks?: boolean;
  textOnly: boolean;
  localConversation: boolean;
  hasToken: boolean;
  conversations: ConversationSummary[];
  archivedConversations: ConversationSummary[];
  isLoadingConversations: boolean;
  workspaceFilterCount?: number;
  hasMoreChats?: boolean;
  isLoadingArchived: boolean;
  archivedLoaded: boolean;
  activeConversationId: string | null;
  activeSubagents?: number;
  activeTitle: string | null;
  messages: UiMessage[];
  isStreaming: boolean;
  activityStatus: string | null;
  toolApprovalMode: ToolApprovalMode;
  chatAutoApproved: boolean;
  workMode: ChatWorkMode;
  toolProgress: { toolCallId: string; name: string } | null;
  contextTokens: ContextTokensResponse | null;
  compactStatus: CompactStatus | null;
  error: string | null;
  workmateRules: UiWorkmateRuleSummary[];
  skills: UiSkillSummary[];
  supportsFeedback: boolean;
  canRetryError: boolean;
  pendingApproval: {
    requestId: string;
    toolCallId: string;
    name: string;
    arguments: string;
    isServerTool: boolean;
  } | null;
}

export type HostToWebviewMessage =
  | { type: 'state'; state: ChatStateSnapshot }
  | { type: 'projectChanged' }
  | { type: 'attachmentAdded'; attachment: UiAttachment }
  | { type: 'workspaceFiles'; files: string[] }
  | { type: 'toast'; level: 'info' | 'error'; message: string };

export type WebviewToHostMessage =
  | { type: 'ready' }
  | { type: 'selectModel' }
  | { type: 'setApiKey' }
  | { type: 'newConversation' }
  | { type: 'selectConversation'; uuid: string }
  | { type: 'deleteConversation'; uuid: string }
  | { type: 'requestRenameConversation'; uuid: string }
  | { type: 'renameConversation'; uuid: string; title: string }
  | { type: 'refreshConversations' }
  | { type: 'filterWorkspaces'; archived: boolean }
  | { type: 'moreConversations' }
  | { type: 'historyVisibility'; visible: boolean }
  | { type: 'loadArchivedConversations' }
  | { type: 'sendMessage'; text: string; attachments: UiAttachment[] }
  | { type: 'cancelGeneration' }
  | { type: 'regenerateMessage'; messageId: string }
  | { type: 'likeMessage'; messageId: string; score: 1 | -1 | 0 }
  | { type: 'retryLastMessage' }
  | { type: 'copyMessage'; text: string }
  | { type: 'compactConversation'; instruction?: string }
  | { type: 'cancelCompact' }
  | {
      type: 'resolveToolApproval';
      requestId: string;
      approved: boolean;
      dontAskInChat?: boolean;
      comment?: string;
    }
  | { type: 'setToolApprovalMode'; mode: ToolApprovalMode }
  | { type: 'setWorkMode'; mode: ChatWorkMode }
  | { type: 'requestAttachment'; kind: 'file' | 'selection' | 'diagnostics' }
  | { type: 'uploadTalksAttachment' }
  | { type: 'attachWorkspaceFile'; path: string }
  | { type: 'searchWorkspaceFiles'; query: string }
  | { type: 'openFileLink'; path: string; line?: number; endLine?: number }
  | { type: 'openExternalLink'; url: string }
  | { type: 'openToolDiff'; rollbackId: string }
  | { type: 'rollbackToolEdit'; rollbackId: string }
  | { type: 'openWorkmateRules' }
  | { type: 'runSkillFromChat'; name: string; extraInput?: string }
  | { type: 'codeAction'; action: 'copy' | 'insert' | 'diff'; code: string; language?: string };
