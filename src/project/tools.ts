import type { RegisteredTool } from '../tools/registry';
import { message, titleOf } from './model';
import { Declined, Operation, ProjectStateService } from './service';

const descriptions = {
  project_info:
    'Показывает активный проект Кента, компоненты, режим доступа и тип привязанной базы без адресов и учётных данных.',
  project_status:
    'Сверяет проект, активную базу и Git. Возвращает revision, изменения по объектам (id) и наличие неприменённых изменений БД.',
  project_refresh:
    'Повторно читает конфигурацию и перестраивает снимок активного компонента. Не меняет базу или исходники.',
  project_diff:
    'Сравнивает объект с базой и общей версией. Передай id из project_status. Для текстового сравнения добавь file из paths.',
  ib_export:
    'Переносит входящие изменения из базы в исходники проекта. Нужны revision и ids из project_status. Конфликты разрешает пользователь.',
  ib_import:
    'Загружает выбранные локальные объекты в основную конфигурацию базы. Не применяет конфигурацию БД. Передай revision и ids из project_status.',
  ib_update:
    'Применяет все ожидающие изменения конфигурации БД через Конфигуратор. Только по прямому запросу пользователя. Передай revision из project_status.',
  ib_check: 'Проверяет структуру конфигурации и при доступности Конфигуратора логическую целостность.',
};
export function summary(service: ProjectStateService) {
  const s = service.state,
    { project, binding, provider, component } = service.session;
  return {
    project: project.name,
    component: titleOf(component),
    folder: component.folder,
    components: project.components.map(titleOf),
    database: binding
      ? {
          type: binding.type,
          role: binding.role,
          mode: binding.mode,
          provider: provider?.kind,
          designer: !!binding.exe,
          experimentalWrite:
            provider?.kind === 'native' &&
            binding.mode !== 'read' &&
            binding.role !== 'production' &&
            !component.extension &&
            component.format !== '2.17',
        }
      : null,
    phase: s.phase,
    checked: s.checked && new Date(s.checked).toISOString(),
    unsaved: s.dirty.length,
  };
}
export function status(service: ProjectStateService, offset = 0) {
  const s = service.state;
  return {
    ...summary(service),
    revision: s.key,
    pending: s.probe?.pending,
    branchChanged: s.branchChanged,
    interrupted: s.interrupted,
    git: s.git && {
      branch: s.git.branch,
      head: s.git.head,
      changed: s.git.changed,
      conflicts: s.git.conflicts,
      ahead: s.git.ahead,
      behind: s.git.behind,
    },
    objects: Object.keys(s.local).length,
    total: s.changes.length,
    offset,
    changes: s.changes.slice(offset, offset + 60).map((d) => ({ ...d, paths: d.paths.slice(0, 12) })),
  };
}
function excerpt(b: Buffer | undefined, start: number) {
  if (!b) return null;
  if (b.includes(0)) return '[двоичный файл]';
  return b.toString('utf8').slice(start, start + 6000);
}
export function createProjectTools(
  current: (root: string) => ProjectStateService | undefined,
): RegisteredTool[] {
  return Object.entries(descriptions).map(([name, description]) => {
    const readOnly = name.startsWith('project_') || name === 'ib_check';
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    if (!readOnly) {
      properties.revision = { type: 'string' };
      required.push('revision');
      if (name !== 'ib_update') {
        properties.ids = { type: 'array', items: { type: 'string' }, minItems: 1 };
        required.push('ids');
      }
    }
    if (name === 'project_diff') {
      properties.id = { type: 'string' };
      properties.file = { type: 'string' };
      required.push('id');
    }
    if (['project_diff', 'project_status', 'project_refresh'].includes(name))
      properties.offset = { type: 'integer', minimum: 0 };
    return {
      definition: {
        name,
        description,
        parameters: { type: 'object', properties, required, additionalProperties: false },
      },
      readOnly,
      selfConfirming: !readOnly,
      timeoutMs: 600_000,
      async execute(args, ctx) {
        const service = ctx.workspaceRoot && current(ctx.workspaceRoot);
        if (!service || !service.session.valid())
          return { status: 'error', content: 'Выберите активный проект в панели Кента' };
        const ok = (value: unknown) => ({ status: 'ok' as const, content: JSON.stringify(value) });
        try {
          if (Object.keys(args).some((k) => !Object.hasOwn(properties, k)))
            throw new Error('Лишние параметры');
          const offset =
            Number.isSafeInteger(args.offset) && Number(args.offset) > 0 ? Number(args.offset) : 0;
          if (name === 'project_info') return ok(summary(service));
          if (name === 'project_status' || name === 'project_refresh') {
            await service.refresh(ctx.signal, name === 'project_refresh');
            return ok(status(service, offset));
          }
          if (name === 'project_diff') {
            const s = await service.refresh(ctx.signal);
            const d = s.changes.find((x) => x.id === args.id);
            if (!d) throw new Error('Нет такого изменения. Повторите project_status');
            if (typeof args.file !== 'string')
              return ok({ ...d, paths: d.paths.slice(offset, offset + 150), total: d.paths.length });
            const sides = await service.sides(d.id, args.file);
            return ok({
              file: args.file,
              direction: d.direction,
              local: excerpt(sides.local, offset),
              database: excerpt(sides.remote, offset),
              base: excerpt(sides.base, offset),
            });
          }
          if (!readOnly && (typeof args.revision !== 'string' || !args.revision))
            throw new Error('Сначала выполните project_status');
          if (
            required.includes('ids') &&
            (!Array.isArray(args.ids) || !args.ids.length || !args.ids.every((x) => typeof x === 'string'))
          )
            throw new Error('Укажите ids');
          const result = await service.run({
            action: name.slice(3) as Operation,
            ids: args.ids as string[] | undefined,
            expected: args.revision as string | undefined,
            signal: ctx.signal,
            auto: ctx.autoApprove,
          });
          return ok({ result, ...status(service) });
        } catch (e) {
          const diagnostic = message(e);
          return {
            status: e instanceof Declined ? 'rejected' : 'error',
            content: /[A-Za-z]:[\\/]|\\\\|^\s*\{|(?:ENOENT|EACCES|EPERM|EIO)/.test(diagnostic)
              ? 'Операция не выполнена. Проверьте состояние проекта в Кенте.'
              : diagnostic.slice(0, 500),
          };
        }
      },
    };
  });
}
