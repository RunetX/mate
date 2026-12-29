import type { ProjectStateService, State } from './service';
import { stamp } from './model';
import { stale } from './providers';

interface UpdateOptions {
  fullReload: boolean;
  permitted: () => boolean;
  signal?: AbortSignal;
}

export async function updateInfobase(
  service: ProjectStateService,
  { fullReload, permitted, signal }: UpdateOptions,
): Promise<void> {
  const { session } = service;
  const { binding, provider } = session;
  function checkAccess() {
    signal?.throwIfAborted();
    if (!permitted() || !session.valid()) throw new Error('Проект или разрешения изменились');
    if (!binding || !provider || binding !== session.binding || provider !== session.provider)
      throw new Error('Проверьте привязку информационной базы');
    if (binding.mode === 'read' || binding.role === 'production')
      throw new Error('Политика привязки запрещает обновление этой базы из чата');
    if (session.component.extension) throw new Error('Выберите основную конфигурацию проекта');
    if (session.dirty().length) throw new Error('Сохраните или отмените несохранённые правки');
  }
  function validateWrite(state: State) {
    checkAccess();
    if (!state.key || state.phase !== 'ready') throw new Error(stale);
    if (state.interrupted) throw new Error('Проверьте незавершённую операцию в панели «Проект»');
    if (state.git?.conflicts) throw new Error('Разрешите конфликты Git');
    if (!state.local.root?.files['Configuration.xml']) throw new Error('В проекте нет Configuration.xml');
    if (!state.probe || state.probe.pending === null)
      throw new Error('Не удалось определить состояние конфигурации БД');
    if (state.probe.pending && !service.ownsPending(state.probe) && !service.isPristine(state))
      throw new Error('В базе есть неприменённые изменения другого сеанса. Проверьте их в панели «Проект»');
    if (state.changes.some(d => d.direction !== 'local') && !service.isPristine(state))
      throw new Error('Согласуйте входящие изменения и конфликты в панели «Проект»');
  }

  checkAccess();
  let state = await service.refresh(signal);
  validateWrite(state);
  if (service.isPristine(state) && state.changes.length) fullReload = true;
  const original = stamp(state.local);
  const verify = () => {
    state = service.state;
    validateWrite(state);
    if (state.changes.length || stamp(state.local) !== original) throw new Error(stale);
  };
  // Both stages go through the normal project locks, approvals and revision checks.
  // The second stage must apply exactly the revision verified after import.
  if (!fullReload && !state.changes.length && !state.probe?.pending) return;
  if (provider?.kind === 'native' && !binding?.exe)
    throw new Error('Для применения конфигурации БД укажите путь к Конфигуратору');
  if (fullReload || state.changes.length) {
    await service.run({ action: 'import', expected: state.key, signal, validateWrite, fullReload });
    verify();
  }
  if (state.probe?.pending) {
    await service.run({ action: 'update', expected: state.key, signal, validateWrite });
    verify();
    if (state.probe?.pending) throw new Error('Не удалось подтвердить применение конфигурации БД');
  }
}
