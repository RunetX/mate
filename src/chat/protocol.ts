import { ContextTokensResponse, ConversationSummary, ToolCall, ToolStatus } from '../api/types';

export interface UiToolExecution {
  toolCallId: string;
  name: string;
  arguments: string;
  isServerTool: boolean;
  status: 'pending_approval' | 'running' | ToolStatus;
  result?: string | null;
}

export interface UiMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoningContent?: string;
  toolCalls?: ToolCall[];
  toolExecutions?: UiToolExecution[];
  streaming?: boolean;
}

export interface UiAttachment {
  id: string;
  label: string;
  kind: 'file' | 'selection' | 'diagnostics';
  content: string;
}

export interface ChatStateSnapshot {
  hasToken: boolean;
  conversations: ConversationSummary[];
  activeConversationId: string | null;
  activeTitle: string | null;
  messages: UiMessage[];
  isStreaming: boolean;
  toolProgress: { toolCallId: string; name: string } | null;
  contextTokens: ContextTokensResponse | null;
  error: string | null;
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
  | { type: 'attachmentAdded'; attachment: UiAttachment }
  | { type: 'workspaceFiles'; files: string[] }
  | { type: 'toast'; level: 'info' | 'error'; message: string };

export type WebviewToHostMessage =
  | { type: 'ready' }
  | { type: 'setApiKey' }
  | { type: 'newConversation' }
  | { type: 'selectConversation'; uuid: string }
  | { type: 'deleteConversation'; uuid: string }
  | { type: 'renameConversation'; uuid: string; title: string }
  | { type: 'refreshConversations' }
  | { type: 'sendMessage'; text: string; attachments: UiAttachment[] }
  | { type: 'cancelGeneration' }
  | { type: 'compactConversation'; instruction?: string }
  | { type: 'resolveToolApproval'; requestId: string; approved: boolean; comment?: string }
  | { type: 'requestAttachment'; kind: 'file' | 'selection' | 'diagnostics' }
  | { type: 'attachWorkspaceFile'; path: string }
  | { type: 'searchWorkspaceFiles'; query: string }
  | { type: 'codeAction'; action: 'copy' | 'insert' | 'diff'; code: string; language?: string };
