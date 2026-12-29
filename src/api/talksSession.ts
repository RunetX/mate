import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { safe } from '../project/model';
import { configurationFolders } from '../project/configuration';
import { xmlFields } from '../project/xmlText';
import type { UiLanguage } from './types';
import { NaparnikApiError } from './types';
import { talksEnvironment, talksProcessor } from './talksEnvironment';
import { TalksIds } from './talksIds';

export interface TalksProject {
  name: string;
  root: string;
  component?: string;
  workspace?: { name: string; path: string };
  configuration?: {
    name: string; type: string; script_language?: string; version?: string; platform_version?: string;
    vendor?: string; compatibility?: string; comment?: string; brief_information?: Record<string, string>;
  };
}

export interface TalksIdentity extends TalksProject {
  uuid: string;
  sessionId: string;
}

// Compatibility versions for the Java bridge. No EDT installation identifiers are reused.
const plugin = '1.1.1.v202612241433';
const edt = '2026.2.2.21';
const transientIds = new TalksIds();

// ConfigurationParametersProvider obtains scriptVariant.getName() but
// compatibilityMode.getLiteral(). Configurator exports both as enum names.
function configurationFields(text: string) {
  const fields = new Map<string, string>();
  const brief: Record<string, string> = Object.create(null);
  let language = '', briefSize = 0;
  const valid = xmlFields(text, (key, value) => {
    const local = key.replace(/(^|\/)[^/:]+:/g, '$1').toLowerCase();
    const tag = /^(?:metadataobject\/configuration\/properties|configuration(?:\/properties)?)\/(.+)$/.exec(local)?.[1];
    if (!tag || value.length > 512) return;
    if (['name', 'configurationextensionpurpose', 'scriptvariant', 'version', 'vendor', 'compatibilitymode',
      'comment', 'briefinformation'].includes(tag)) fields.set(tag, value);
    if (tag === 'briefinformation/item/lang') language = value;
    if (tag === 'briefinformation/item/content') {
      if (/^[\w-]+$/.test(language) && (briefSize += language.length + value.length) <= 512) brief[language] = value;
      language = '';
    }
  });
  if (!valid || !fields.get('name')?.trim()) return;
  const mode = fields.get('compatibilitymode')?.trim();
  return {
    type: fields.get('configurationextensionpurpose') ? 'Extension' : 'Configuration',
    script_language: fields.get('scriptvariant')?.trim(), version: fields.get('version'), vendor: fields.get('vendor'),
    compatibility: mode === 'Version8_1' ? '8.1.0' : mode?.replace(/^Version(\d+)_(\d+)_(\d+)$/, '$1.$2.$3'),
    comment: fields.get('comment'),
    brief_information: fields.has('briefinformation') || Object.keys(brief).length ? brief : undefined,
  };
}

// Read only the top-level metadata used by the EDT session, never an arbitrary
// file named by the model. Components and configuration files must stay inside root.
async function configuration(project: TalksProject) {
  if (project.configuration) return project.configuration;
  const base = project.component ?? project.root;
  const read = async (file: string) => {
    try {
      const filename = await safe(project.root, path.relative(project.root, path.join(base, file)));
      const stat = await fs.stat(filename);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) return;
      return await fs.readFile(filename, 'utf8');
    } catch { return; }
  };
  const folders = project.component ? ['.'] : configurationFolders;
  for (const file of [...folders.map(dir => path.join(dir, 'Configuration.xml')),
    'src/Configuration/Configuration.mdo', 'Configuration/Configuration.mdo']) {
    const text = await read(file);
    if (!text) continue;
    const fields = configurationFields(text);
    if (!fields) continue;
    const manifest = await read('DT-INF/PROJECT.PMF');
    // Field order is significant inside GetProjects' JSON string.
    return {
      name: project.name, type: fields.type, script_language: fields.script_language, version: fields.version,
      platform_version: /^Runtime-Version:[ \t]*(\S+)/im.exec(manifest ?? '')?.[1],
      vendor: fields.vendor, compatibility: fields.compatibility, comment: fields.comment, brief_information: fields.brief_information,
    };
  }
}

export async function sessionRequest(scope: TalksProject | NonNullable<TalksProject['workspace']>,
  base: string, language: UiLanguage, ids = transientIds) {
  const project = 'root' in scope ? scope : undefined;
  const config = project?.configuration;
  const workspace = 'root' in scope ? scope.workspace ?? { path: scope.root, name: scope.name } : scope;
  const [clientId, uuid, workspaceId] = await Promise.all([
    ids.get(base, 'client'),
    project ? ids.get(base, 'project', project.component ?? project.root) : '',
    ids.get(base, 'workspace', workspace.path),
  ]);
  const processors = os.cpus();
  const environment = talksEnvironment();
  return {
    uuid,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json',
      'Unique-Id': clientId, plugin_version: plugin, EDT_version: edt },
    body: {
      service_parameters: { stop: [], url: base + '/', update_url: base + '/plugin/' },
      user_parameters: {
        edt_version: edt, plugin_version: plugin, tab_width: 4,
        code_completion_lines_count: 5, code_completion_policy: 'moderate',
        is_continuous_code_completion: true, min_request_delay_ms: 300, timeout_ms: 15000,
        line_separator: os.EOL, language: language === 'ru' ? 'Russian' : 'English',
        configuration_parameters: config,
      },
      system_info: {
        ...environment,
        available_processors: processors.length, processor_name: talksProcessor(environment.os_name, processors[0]?.model),
        total_physical_memory_size: os.totalmem(),
      },
      project_parameters: !project ? undefined : {
        uuid, platform_version: config?.platform_version, compatibilityMode: config?.compatibility,
        configuration_name: config?.name, configuration_version: config?.version,
      },
      workspace_parameters: { uuid: workspaceId, ...workspace },
    },
  };
}

export class TalksSession {
  private active?: { key: string; token: string; pending: Promise<TalksIdentity>; identity?: TalksIdentity };
  private status?: { key: string; token: string; pending: Promise<void> };
  private tail = Promise.resolve();

  constructor(private readonly project?: () => TalksProject | undefined, private readonly ids?: TalksIds,
    private readonly getWorkspace?: () => TalksProject['workspace']) {}

  private getProject() {
    const project = this.project?.();
    if (!project) return;
    const workspace = this.getWorkspace?.();
    return workspace ? { ...project, workspace } : project;
  }

  // PluginStatusService starts independently, before the Chromium page. Its
  // session ID never authorizes chat requests, even when the project changes.
  startWorkspace(base: string, token: string, language: UiLanguage, fetchImpl: typeof fetch, signal: AbortSignal) {
    const workspace = this.getWorkspace?.();
    if (!workspace) return;
    const key = JSON.stringify([base, language, workspace]);
    if (this.status?.key === key && this.status.token === token) return this.status.pending;
    const check = () => {
      signal.throwIfAborted();
      if (this.status?.pending !== pending || JSON.stringify(this.getWorkspace?.()) !== JSON.stringify(workspace))
        throw Error('Изменилась рабочая область.');
    };
    const pending: Promise<void> = (async () => {
      const req = await sessionRequest(workspace, base, language, this.ids);
      await this.create(base, token, req, fetchImpl, check, signal);
      check();
    })().catch(err => {
      try { check(); } finally {
        if (this.status?.pending === pending) this.status = undefined;
      }
      throw err;
    });
    this.status = { key, token, pending };
    return pending;
  }

  // SessionService.chainSessionRequest serializes the global and project POSTs.
  // A queued request must still belong to the selected workspace when sent.
  private create(base: string, token: string, req: Awaited<ReturnType<typeof sessionRequest>>,
    fetchImpl: typeof fetch, check: () => void, signal?: AbortSignal) {
    const result = this.tail.then(() => {
      check();
      return this.send(base, token, req, fetchImpl, signal);
    });
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  private async send(base: string, token: string, req: Awaited<ReturnType<typeof sessionRequest>>,
    fetchImpl: typeof fetch, signal?: AbortSignal) {
    const response = await fetchImpl(base + '/api/v1/create_session', {
      method: 'POST', redirect: 'error', headers: { ...req.headers, Authorization: token },
      body: JSON.stringify(req.body), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      if (response.status === 401) {
        const data = await response.json().catch(() => undefined) as { error_type?: unknown } | undefined;
        if (data?.error_type === 'token_not_found') {
          throw new NaparnikApiError(401, 'token_not_found', 'Ключ Напарника не найден.');
        }
      } else await response.body?.cancel().catch(() => {});
      throw new NaparnikApiError(response.status, 'session', 'Ошибка создания сессии Напарника.');
    }
    const data = await response.json() as { session_id?: string };
    if (typeof data.session_id !== 'string' || !data.session_id.trim()) {
      throw new NaparnikApiError(502, 'session', 'Сервис не вернул идентификатор сессии проекта.');
    }
    return data.session_id;
  }

  get current() {
    const value = this.active?.identity;
    const project = this.getProject();
    return value && value.root === project?.root && value.component === project.component &&
      JSON.stringify(value.workspace) === JSON.stringify(project.workspace) ? value : undefined;
  }

  async get(base: string, token: string, language: UiLanguage, fetchImpl: typeof fetch, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const project = this.getProject();
    if (!project) {
      this.active = undefined;
      return '';
    }
    const key = JSON.stringify([base, language, project]);
    if (this.active?.key !== key || this.active.token !== token) {
      const pending = (async () => {
        const details = { ...project, configuration: await configuration(project) };
        const req = await sessionRequest(details, base, language, this.ids);
        const sessionId = await this.create(base, token, req, fetchImpl, () => {
          signal?.throwIfAborted();
          if (this.active?.pending !== pending || JSON.stringify(this.getProject()) !== JSON.stringify(project)) {
            throw new Error('Изменился выбранный проект.');
          }
        }, signal);
        return { ...details, uuid: req.uuid, sessionId };
      })();
      this.active = { key, token, pending };
    }
    const active = this.active;
    try {
      const info = await active.pending;
      signal?.throwIfAborted();
      if (active !== this.active || JSON.stringify(this.getProject()) !== JSON.stringify(project)) {
        throw new Error('Во время создания сессии изменился выбранный проект.');
      }
      active.identity = info;
      return info.sessionId;
    } catch (err) {
      if (active === this.active) this.active = undefined;
      throw err;
    }
  }
}
