import type { ChatWorkMode } from '../api/types';
import { numberedContent } from './edtWorkspace';
import type { RegisteredTool } from './registry';

export const planTools = new Set(['ReadPlanFile', 'WritePlanFile', 'EditPlanFile', 'DeletePlanFile']);

// One private, bounded draft per dialog. A server-supplied path is never a local
// file capability. Plan mode cannot mutate the workspace, even through a wrapper.
export class PlanDraft {
  private content?: string;

  get text() { return this.content; }

  action(name: string, mode: () => ChatWorkMode): RegisteredTool['execute'] {
    return async (args, ctx) => {
      ctx.signal?.throwIfAborted();
      if (mode() !== 'plan') throw Error('План доступен только в режиме планирования.');
      const keys = name === 'EditPlanFile' ? ['old_content', 'new_content'] : name === 'WritePlanFile' ? ['content'] : [];
      if (Object.keys(args).some(k => !keys.includes(k)) || keys.some(k => typeof args[k] !== 'string')) {
        throw Error('Недопустимые параметры файла плана.');
      }
      if (name !== 'WritePlanFile' && this.content === undefined) throw Error('Plan file does not exist.');
      let next: string | undefined;
      if (name === 'ReadPlanFile') return { status: 'ok', content: numberedContent('plan.md', this.content!) };
      if (name === 'WritePlanFile') {
        if (this.content) throw Error('File already exists and is not empty.');
        next = args.content as string;
      } else if (name === 'EditPlanFile') {
        const before = args.old_content as string;
        const offset = this.content!.indexOf(before);
        if (!before || offset === -1 || offset !== this.content!.lastIndexOf(before)) {
          throw Error('Нужно одно точное вхождение old_content.');
        }
        next = this.content!.slice(0, offset) + args.new_content + this.content!.slice(offset + before.length);
      } else if (name !== 'DeletePlanFile') throw Error('Неизвестная операция с планом.');
      if (next && next.length > 256 * 1024) throw Error('Превышен размер плана.');
      this.content = next;
      return { status: 'ok', content: next === undefined ? 'Plan file deleted.' : 'Plan file updated.' };
    };
  }
}
