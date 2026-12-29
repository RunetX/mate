import * as os from 'node:os';
import * as path from 'node:path';
import type { ChatWorkMode, UiLanguage } from '../api/types';
import { numberedContent } from './edtWorkspace';
import { mutationLocation } from './edtMutations';
import type { RegisteredTool, ToolExecutionMeta } from './registry';

export const planTools = new Set(['ReadPlanFile', 'WritePlanFile', 'EditPlanFile', 'DeletePlanFile']);

export function planPath(created?: string) {
  if (!created) return;
  const time = new Date(created);
  if (Number.isNaN(time.getTime())) return;
  const stamp = [time.getFullYear(), time.getMonth() + 1, time.getDate(), time.getHours(), time.getMinutes(), time.getSeconds()]
    .map(n => String(n).padStart(2, '0')).join('_');
  return path.join(os.homedir(), '.workmate', 'plans', stamp + '.md');
}

export function planInstruction(mode: ChatWorkMode, language: UiLanguage) {
  if (mode === 'plan') return language === 'en'
    ? 'Draft an implementation plan for this task and show it to me — do not change anything yet'
    : 'Составь план реализации этой задачи и покажи его мне — приступать к изменениям пока не нужно';
  return language === 'en' ? 'The plan has been approved, execute the plan' : 'План одобрен — приступай к выполнению';
}

export function missingPlanPath(language: UiLanguage) {
  return language === 'en'
    ? 'Plan file is unavailable in this dialog: the IDE did not provide its path. Do not call ReadPlanFile/WritePlanFile/EditPlanFile. Write the plan directly in your answer and finish with PlanExit.'
    : 'Файл плана в этом диалоге недоступен: IDE не передала путь. Не вызывай ReadPlanFile/WritePlanFile/EditPlanFile. Изложи план прямо в ответе и заверши вызовом PlanExit.';
}

// One private, bounded draft per dialog. A server-supplied path is never a local
// file capability. Plan mode cannot mutate the workspace, even through a wrapper.
export class PlanDraft {
  private content?: string;

  get text() { return this.content; }

  action(name: string, mode: () => ChatWorkMode, currentPath?: () => string | undefined,
    language: UiLanguage = 'ru'): RegisteredTool['execute'] {
    return async (args, ctx) => {
      ctx.signal?.throwIfAborted();
      // Only the display path enters the receipt. Never open it on disk.
      const file = currentPath ? currentPath() : 'plan.md';
      if (!file) throw Error(missingPlanPath(language));
      if (/[\x00-\x1f"<>]/.test(file)) throw Error('Недопустимый путь плана.');
      const meta: ToolExecutionMeta = { planFile: file };
      if (mode() !== 'plan') throw Error('План доступен только в режиме планирования.');
      const keys = name === 'EditPlanFile' ? ['old_content', 'new_content'] : name === 'WritePlanFile' ? ['content'] : [];
      if (Object.keys(args).some(k => !keys.includes(k)) || keys.some(k => typeof args[k] !== 'string')) {
        throw Error('Недопустимые параметры файла плана.');
      }
      if (name !== 'WritePlanFile' && this.content === undefined) throw Error('Plan file does not exist.');
      let next: string | undefined;
      if (name === 'ReadPlanFile') return { status: 'ok', content: numberedContent(file, this.content!), meta };
      if (name === 'WritePlanFile') {
        if (this.content) throw Error('File already exists and is not empty.');
        next = args.content as string;
      } else if (name === 'EditPlanFile') {
        const before = args.old_content as string;
        const offset = this.content!.indexOf(before);
        if (!before || offset === -1 || offset !== this.content!.lastIndexOf(before)) {
          throw Error('Нужно одно точное вхождение old_content.');
        }
        meta.mutation = mutationLocation(this.content!, offset, before.length);
        next = this.content!.slice(0, offset) + args.new_content + this.content!.slice(offset + before.length);
      } else if (name === 'DeletePlanFile') {
        meta.mutation = { removedLines: this.content ? this.content.split(/\r\n?|\n/).length : 0 };
      } else throw Error('Неизвестная операция с планом.');
      if (next && next.length > 256 * 1024) throw Error('Превышен размер плана.');
      this.content = next;
      const content = name === 'WritePlanFile' ? 'File written: "' + file + '".\n'
        : (next === undefined ? 'File deleted: "' : 'File updated: "') + path.basename(file) + '".';
      return { status: 'ok', content, meta };
    };
  }
}
