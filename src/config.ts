import * as vscode from 'vscode';
import { ApiMode, ScriptLanguage, ToolApprovalMode, UiLanguage } from './api/types';

export type InlineCompletionMode = 'manual' | 'auto' | 'disabled';
export type BackgroundReviewMode = 'manual' | 'onSave' | 'disabled';

export interface NaparnikConfig {
  apiBaseUrl: string;
  apiMode: ApiMode;
  uiLanguage: UiLanguage;
  scriptLanguage: ScriptLanguage;
  programmingLanguage: string;
  enableTools: boolean;
  debugAccess: boolean;
  toolApprovalMode: ToolApprovalMode;
  autoApproveReadOnlyTools: boolean;
  autoApproveAllTools: boolean;
  inlineCompletionMode: InlineCompletionMode;
  inlineCompletionDebounceMs: number;
  budgetRefreshMinutes: number;
  readOnlyPaths: string[];
  backgroundReviewMode: BackgroundReviewMode;
  maxAutoContinues: number;
}

export function getConfig(): NaparnikConfig {
  const cfg = vscode.workspace.getConfiguration('mate1c');
  const apiModeRaw = cfg.get<string>('apiMode', 'auto');
  const uiLang = cfg.get<string>('uiLanguage', 'ru');
  const scriptLang = cfg.get<string>('scriptLanguage', 'ru');
  const inlineMode = cfg.get<string>('inlineCompletion.mode', 'manual');
  const bgReviewMode = cfg.get<string>('backgroundReview.mode', 'manual');

  const autoApproveReadOnly = cfg.get<boolean>('autoApproveReadOnlyTools', true);
  const autoApproveAll = cfg.get<boolean>('autoApproveAllTools', false);
  const rawToolMode = cfg.get<string>('toolApprovalMode');
  let toolApprovalMode: ToolApprovalMode;
  if (
    rawToolMode === 'confirm' ||
    rawToolMode === 'changes' ||
    rawToolMode === 'auto' ||
    rawToolMode === 'readonly'
  ) {
    toolApprovalMode = rawToolMode;
  } else if (autoApproveAll) {
    toolApprovalMode = 'auto';
  } else if (!autoApproveReadOnly) {
    toolApprovalMode = 'confirm';
  } else {
    toolApprovalMode = 'changes';
  }

  return {
    // A repository must never control where a user's credentials are sent.
    apiBaseUrl: cfg.inspect?.<string>('apiBaseUrl')?.globalValue?.trim() || 'https://code.1c.ai',
    apiMode: apiModeRaw === 'chat_api' || apiModeRaw === 'public_v1' ? apiModeRaw : 'auto',
    uiLanguage: uiLang === 'en' ? 'en' : 'ru',
    scriptLanguage: scriptLang === 'en' ? 'en' : 'ru',
    programmingLanguage: cfg.get<string>('programmingLanguage', '1c') || '1c',
    enableTools: cfg.get<boolean>('enableTools', true),
    debugAccess: cfg.get<boolean>('debugAccess', false) === true,
    toolApprovalMode,
    autoApproveReadOnlyTools: autoApproveReadOnly,
    autoApproveAllTools: toolApprovalMode === 'auto',
    inlineCompletionMode:
      inlineMode === 'auto' || inlineMode === 'disabled' ? inlineMode : 'manual',
    inlineCompletionDebounceMs: Math.max(
      200,
      Math.min(3000, cfg.get<number>('inlineCompletion.debounceMs', 600)),
    ),
    budgetRefreshMinutes: Math.max(
      1,
      Math.min(60, cfg.get<number>('budgetRefreshMinutes', 5)),
    ),
    readOnlyPaths: cfg
      .get<string[]>('readOnlyPaths', [])
      .filter((p): p is string => typeof p === 'string' && p.trim().length > 0),
    backgroundReviewMode:
      bgReviewMode === 'onSave' || bgReviewMode === 'disabled' ? bgReviewMode : 'manual',
    maxAutoContinues: Math.max(
      0,
      Math.min(5, cfg.get<number>('chat.maxAutoContinues', 2)),
    ),
  };
}
