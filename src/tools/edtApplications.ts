import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { runEnterprise } from '../project/enterprise';
import { databaseIdentity, type Infobases } from '../project/infobases';
import { type Binding, digest, message } from '../project/model';
import { Declined, type ProjectStateService } from '../project/service';
import { updateInfobase } from '../project/updateInfobase';
import { confirmAction, declined } from './edtExternal';
import { edtPath, walk } from './edtWorkspace';
import type { ToolExecutionContext } from './registry';

export const launches = ['launch', 'launchByProjectNameAndAppId', 'launchByConfigName', 'launchByProjectAndObjectNames'];
const ok = (data: unknown) => ({ status: 'ok' as const, content: JSON.stringify(data) });
const error = (error: string) => ok({ success: false, error });
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';

export function updateState(s?: ProjectStateService) {
  if (!s || s.session.component.extension) return 'UNKNOWN';
  const state = s.state;
  if (state.phase === 'writing') return 'UPDATING';
  if (state.phase !== 'ready' || state.interrupted || !state.probe || state.probe.pending === null) return 'UNKNOWN';
  if (state.dirty.length || state.changes.length || state.probe.pending) return 'INCREMENTAL_UPDATE_REQUIRED';
  return 'UPDATED';
}

// VS Code launch entries are aliases only. Never run an adapter, task, command or arguments from launch.json.
function configurations(root: string, project: string, bindings: Binding[]) {
  const items: { name: string; project: string; applicationId: string; platformAuto: boolean; platform?: string }[] = [];
  const add = (name: string, b: Binding) => {
    const platform = b.exe && /[\\/](\d+\.\d+\.\d+\.\d+)[\\/]bin[\\/]1cv8\.exe$/i.exec(b.exe)?.[1];
    items.push({ name, project, applicationId: b.id, platformAuto: !platform, ...(platform && { platform }) });
  };
  for (const b of bindings) {
    const duplicate = bindings.filter(x => x.label.toLowerCase() === b.label.toLowerCase()).length > 1;
    add(duplicate ? b.label + ' (' + b.id + ')' : b.label, b);
  }
  const aliases = vscode.workspace.getConfiguration('launch', vscode.Uri.file(root))
    .get<{ type?: string; name?: string; applicationId?: string; projectName?: string }[]>('configurations', []);
  for (const entry of aliases) {
    if (!entry || typeof entry.name !== 'string' || !entry.name.trim() ||
        !/^(1c|bsl|onec|1c-enterprise|1c-debug|1cDebugger|1c-platform)$/i.test(entry.type ?? '') ||
        (entry.projectName && entry.projectName !== project)) continue;
    const b = bindings.find(b => b.id === entry.applicationId);
    if (b && !items.some(x => x.name === entry.name && x.applicationId === b.id)) add(entry.name, b);
  }
  return items;
}

async function externalObject(root: string, objectName: string, signal?: AbortSignal) {
  const shortName = objectName.replace(/^(ExternalDataProcessor|ExternalReport)\./, '');
  if (/[\\/:\x00-\x1f]/.test(shortName) || shortName.includes('..')) throw Error('Укажите имя объекта без пути.');
  const matches = [];
  for await (const { file, directory } of walk(root, signal)) {
    if (directory || !/\.(epf|erf)$/i.test(file)) continue;
    const name = path.basename(file, path.extname(file));
    const fqn = (/\.epf$/i.test(file) ? 'ExternalDataProcessor.' : 'ExternalReport.') + name;
    if (!objectName || objectName === name || objectName === fqn) matches.push({ file, fqn });
    if (matches.length > 1) throw Error('Найдено несколько внешних объектов. Укажите однозначное имя обработки или отчёта.');
  }
  if (!matches.length) throw Error('В проекте не найдена собранная внешняя обработка EPF или отчёт ERF.');
  const { file, fqn } = matches[0];
  const read = async () => {
    const target = await edtPath(root, file);
    const stat = await fs.lstat(target);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024 * 1024) throw Error('Недопустимый файл EPF или ERF.');
    return fs.readFile(target, { signal });
  };
  const hash = digest(await read());
  return { file, fqn, verify: async () => {
    const bytes = await read();
    if (digest(bytes) !== hash) throw Error('После подтверждения изменился файл внешнего объекта.');
    return { file, bytes };
  } };
}

export async function applicationCommand(command: string, p: Record<string, unknown>, project: string, root: string,
  bases: Infobases, ctx: ToolExecutionContext, permitted: () => boolean) {
  const start = Date.now();
  const filter = text(p.projectName);
  const bindings = bases.bindings(root);
  const updating = command === 'updateInfobase';
  const configs = updating ? [] : configurations(root, project, bindings);
  if (command === 'listConfigurations') {
    const list = filter && filter !== project ? [] : configs;
    return ok({ success: true, action: command, configurations: list, count: list.length,
      ...(filter && { projectFilter: filter }), hint: list.length
        ? 'To launch one of them: command=launchByConfigName + launchConfigurationName=<name from the list> (projectName/applicationId are then not needed).'
        : 'There are no launch configurations. A project without an infobase gets one with command=createInfobase.' });
  }
  if (!permitted()) return declined;
  if (['args', 'arguments', 'additionalParameters', 'commandLine', 'executable', 'password', 'connectionString']
    .some(key => Object.hasOwn(p, key))) return error('Запуск принимает только параметры привязки и имя объекта. Произвольная командная строка и реквизиты не поддерживаются.');
  for (const key of ['projectName', 'applicationId', 'launchConfigurationName', 'objectName', 'mode']) {
    if (p[key] != null && typeof p[key] !== 'string') return error('Invalid parameter: ' + key);
  }
  for (const key of ['updateBeforeLaunch', 'fullReload', 'terminateSessions', 'terminateSuspended']) {
    if (p[key] != null && typeof p[key] !== 'boolean') return error('Invalid parameter: ' + key);
  }
  if (filter && filter !== project) return error('Project not found or not open: ' + filter);
  if (updating && !filter) return error("Parameter 'projectName' is required for command 'updateInfobase'.");
  if (!updating && text(p.mode).toLowerCase() !== 'run')
    return error('По умолчанию используется режим debug. Для запуска без отладки укажите mode="run". Запуск отладчика из Кента недоступен.');
  const configName = updating ? '' : text(p.launchConfigurationName);
  if (!updating && !filter && !configName)
    return error("Parameter 'projectName' is required for command 'launch' (or pass launchConfigurationName - the project is then taken from the launch configuration)");
  let applicationId = text(p.applicationId);
  let launchConfigName = '';
  if (configName) {
    const exact = configs.filter(c => c.name === configName);
    const found = exact.length ? exact : configs.filter(c => c.name.toLowerCase() === configName.toLowerCase());
    if (found.length !== 1) return ok({ success: false,
      error: "Launch configuration not found or ambiguous: '" + configName + "'. Use command=listConfigurations.",
      ...(configs.length && { availableConfigurations: configs.map(({ name, project, applicationId }) =>
        ({ name, project, applicationId })) }) });
    if (applicationId && applicationId !== found[0].applicationId)
      return error('Конфигурация запуска относится к другой базе.');
    applicationId = found[0].applicationId;
    launchConfigName = found[0].name;
  }
  if (!applicationId && updating) applicationId = bases.active?.(root) || (bindings.length === 1 ? bindings[0].id : '');
  if (!applicationId) return error(updating
    ? "Project '" + project + "' has no infobase to update, or has several and none is the default one - name it with applicationId (command=listApplications)."
    : "Parameter 'applicationId' is required. Use listApplications to get ids (or pass launchConfigurationName - the infobase is then taken from the launch configuration). A project with no infobase at all gets one with command=createInfobase.");
  const binding = bindings.find(b => b.id === applicationId);
  if (!binding) return updating
    ? ok({ error: "Application '" + applicationId + "' not found in project '" + project + "'. Use listApplications to refresh.", errorClass: 'ApplicationNotFound' })
    : error("Infobase with applicationId '" + applicationId + "' of project '" + project + "' not found. Get a current id with listApplications (or launch by launch configuration name - launchConfigurationName, see command=listConfigurations).");
  if (binding.role === 'production' || binding.mode === 'read') return error('Политика привязки запрещает запуск или обновление этой базы из чата.');
  if (!bases.resolve || !binding.exe) return error('Выберите проект и настройте платформу 1С в привязке базы.');
  const update = updating || p.updateBeforeLaunch !== false;
  const fullReload = updating && p.fullReload === true;
  try {
    const { service, valid } = await bases.resolve(root, binding);
    const database = databaseIdentity(binding);
    const allowed = () => permitted() && valid() && !ctx.signal?.aborted && databaseIdentity(binding) === database;
    if (update && !service)
      return error('Для обновления нужна основная конфигурация XML. Для запуска пустой базы укажите updateBeforeLaunch=false.');
    if (service && (service.session.binding?.id !== applicationId || service.session.component.extension))
      return error('Выберите нужную базу и основную конфигурацию в панели «Проект».');
    const object = !updating && (command === 'launchByProjectAndObjectNames' || text(p.objectName))
      ? await externalObject(root, text(p.objectName), ctx.signal) : undefined;
    const detail = [
      'Проект · ' + root, 'База · ' + binding.label + ' · ' + binding.address, 'Платформа · ' + binding.exe,
      update && (fullReload ? 'Полная загрузка основной конфигурации и обновление БД.' : 'Сверка, загрузка изменений и обновление БД.'),
      !updating && 'Запуск 1С:Предприятия. Прикладной код может изменить данные.',
      object && 'Будет выполнен код внешнего объекта · ' + object.file,
    ].filter(Boolean).join('\n');
    if (!await confirmAction(updating ? 'Обновить базу 1С?' : 'Запустить 1С:Предприятие?', detail, ctx, allowed)) return declined;
    const reviewed = await object?.verify();
    if (!allowed()) return declined;
    if (update && service) {
      await updateInfobase(service, { fullReload, permitted: allowed, signal: ctx.signal });
    } else if (service) {
      const state = await service.refresh(ctx.signal);
      if (!state.probe || state.probe.pending === null) return error('Не удалось проверить состояние конфигурации БД.');
      if (state.interrupted || state.probe.pending || state.dirty.length ||
          (state.local.root && state.changes.length)) return ok({ success: false,
        error: 'Перед запуском нужно синхронизировать конфигурацию с базой.',
        updateState: 'INCREMENTAL_UPDATE_REQUIRED', hint: 'Use command=updateInfobase before launch.' });
    }
    if (updating) return ok({ action: command, projectName: project, applicationId, success: true, updateState: 'UPDATED' });
    const canLaunch = () => allowed() && (!service || (service.session.valid() && !service.busy &&
      service.state.phase === 'ready' && service.session.dirty().length === 0));
    if (!canLaunch()) throw Error('Проект или права изменились. Повторите запуск.');
    await runEnterprise(binding, reviewed && { ...reviewed, valid: canLaunch }, ctx.signal);
    return ok({ success: true, action: 'launch', projectName: project, applicationId, applicationName: binding.label,
      launchConfigName: launchConfigName || configs.find(c => c.applicationId === applicationId)?.name, mode: 'run',
      ...(object && { externalObjectProject: project, externalObject: object.fqn,
        externalObjectNote: 'The 1C client has been started together with this external object.' }),
      message: 'Application launched in run mode.', durationMs: Date.now() - start });
  } catch (err) {
    ctx.signal?.throwIfAborted();
    if (err instanceof Declined) return declined;
    return error(message(err).replaceAll(binding.address, '[ИБ]'));
  }
}
