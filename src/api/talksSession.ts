import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { safe } from '../project/model';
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
    name: string; type: string; version?: string; platform_version?: string;
    compatibility?: string; script_language?: string; vendor?: string;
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

// Read only the top-level metadata used by the EDT session, never an arbitrary
// file named by the model. Components and configuration files must stay inside root.
async function configuration(project: TalksProject) {
  if (project.configuration) return project.configuration;
  const base = project.component ?? project.root;
  const read = async (file: string) => {
    try {
      const filename = await safe(project.root, path.relative(project.root, path.join(base, file)));
      const stat = await fs.stat(filename);
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return;
      return await fs.readFile(filename, 'utf8');
    } catch { return; }
  };
  for (const file of ['src/Configuration/Configuration.mdo', 'Configuration/Configuration.mdo',
    'Configuration.xml', 'src/cf/Configuration.xml']) {
    const text = await read(file);
    if (!text) continue;
    const xml = text.replace(/<!--[\s\S]*?-->/g, '').split(/<childObjects\b/i, 1)[0];
    const tag = (name: string) => new RegExp('<' + name + '>([^<]{1,512})</' + name + '>', 'i').exec(xml)?.[1].trim();
    if (!tag('name')) continue;
    const manifest = await read('DT-INF/PROJECT.PMF');
    return {
      name: project.name, type: tag('configurationExtensionPurpose') ? 'Extension' : 'Configuration',
      platform_version: /^Runtime-Version:[ \t]*(\S+)/im.exec(manifest ?? '')?.[1],
      compatibility: tag('compatibilityMode'), script_language: tag('scriptVariant'),
      version: tag('version'), vendor: tag('vendor'),
    };
  }
}

export async function sessionRequest(project: TalksProject, base: string, language: UiLanguage, ids = transientIds) {
  const config = project.configuration;
  const workspace = project.workspace ?? { path: project.root, name: project.name };
  const [clientId, uuid, workspaceId] = await Promise.all([
    ids.get(base, 'client'),
    ids.get(base, 'project', project.component ?? project.root),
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
      project_parameters: {
        uuid, platform_version: config?.platform_version, compatibilityMode: config?.compatibility,
        configuration_name: config?.name, configuration_version: config?.version,
      },
      workspace_parameters: { uuid: workspaceId, ...workspace },
    },
  };
}

export class TalksSession {
  private active?: { key: string; token: string; pending: Promise<TalksIdentity>; identity?: TalksIdentity };

  constructor(private readonly getProject?: () => TalksProject | undefined, private readonly ids?: TalksIds) {}

  get current() {
    const value = this.active?.identity;
    const project = this.getProject?.();
    return value && value.root === project?.root && value.component === project.component ? value : undefined;
  }

  async get(base: string, token: string, language: UiLanguage, fetchImpl: typeof fetch, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const project = this.getProject?.();
    if (!project) {
      this.active = undefined;
      return '';
    }
    const key = JSON.stringify([base, language, project]);
    if (this.active?.key !== key || this.active.token !== token) {
      const pending = (async () => {
        const details = { ...project, configuration: await configuration(project) };
        const req = await sessionRequest(details, base, language, this.ids);
        signal?.throwIfAborted();
        if (JSON.stringify(this.getProject?.()) !== JSON.stringify(project)) {
          throw new Error('Изменился выбранный проект.');
        }
        const response = await fetchImpl(base + '/api/v1/create_session', {
          method: 'POST', redirect: 'error', headers: { ...req.headers, Authorization: token },
          body: JSON.stringify(req.body), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
        });
        if (!response.ok) throw new NaparnikApiError(response.status, 'session', 'Ошибка создания сессии проекта.');
        const data = await response.json() as { session_id?: string };
        if (typeof data.session_id !== 'string' || !data.session_id.trim()) {
          throw new NaparnikApiError(502, 'session', 'Сервис не вернул идентификатор сессии проекта.');
        }
        return { ...details, uuid: req.uuid, sessionId: data.session_id };
      })();
      this.active = { key, token, pending };
    }
    const active = this.active;
    try {
      const info = await active.pending;
      signal?.throwIfAborted();
      if (active !== this.active || JSON.stringify(this.getProject?.()) !== JSON.stringify(project)) {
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
