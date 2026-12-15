import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { componentPath } from '../project/active';

export type Project1CType = 'edt' | 'configurator' | 'onescript' | 'unknown';

export interface MetadataObjectSummary {
  kind: string;
  name: string;
  path: string;
}

export interface Project1CSummary {
  type: Project1CType;
  rootPath: string;
  configurationName?: string;
  metadataKinds: Record<string, string[]>;
  totalObjects: number;
}

const KNOWN_1C_METADATA_DIRS = new Set([
  'CommonModules',
  'Catalogs',
  'Documents',
  'DocumentJournals',
  'Enums',
  'Reports',
  'DataProcessors',
  'InformationRegisters',
  'AccumulationRegisters',
  'AccountingRegisters',
  'CalculationRegisters',
  'BusinessProcesses',
  'Tasks',
  'ExchangePlans',
  'Constants',
  'Subsystems',
  'Roles',
  'HTTPServices',
  'WebServices',
  'ScheduledJobs',
  'EventSubscriptions',
  'CommonForms',
  'CommonCommands',
  'DefinedTypes',
  'SessionParameters',
  'FunctionalOptions',
  'ChartsOfCharacteristicTypes',
  'ChartsOfAccounts',
  'ChartsOfCalculationTypes',
]);

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readXmlTagValue(filePath: string, tagName: string): Promise<string | undefined> {
  try {
    const content = await fs.readFile(filePath, 'utf8');
    const regex = new RegExp(`<${tagName}[^>]*>([^<]+)</${tagName}>`, 'i');
    const match = content.match(regex);
    return match?.[1]?.trim();
  } catch {
    return undefined;
  }
}

/**
 * Pure filesystem detector for 1C project structure (EDT, Configurator XML dump, or OneScript).
 */
export async function inspect1CWorkspace(
  rootPath: string,
  maxPerKind = 50,
): Promise<Project1CSummary> {
  const metadataKinds: Record<string, string[]> = {};
  let type: Project1CType = 'unknown';
  let configurationName: string | undefined;
  let searchRoot = rootPath;

  const edtConfigPath = path.join(rootPath, 'src', 'Configuration', 'Configuration.mdo');
  const edtDirectConfigPath = path.join(rootPath, 'Configuration', 'Configuration.mdo');
  const cfXmlPath = path.join(rootPath, 'Configuration.xml');
  const cfSrcXmlPath = path.join(rootPath, 'src', 'cf', 'Configuration.xml');
  const osPackageDef = path.join(rootPath, 'packagedef');

  const component = componentPath(rootPath);
  if (component && await exists(path.join(component, 'Configuration.xml'))) {
    type = 'configurator';
    searchRoot = component;
    configurationName = await readXmlTagValue(path.join(component, 'Configuration.xml'), 'Name');
  } else if (await exists(edtConfigPath)) {
    type = 'edt';
    searchRoot = path.join(rootPath, 'src');
    configurationName = await readXmlTagValue(edtConfigPath, 'name');
  } else if (await exists(edtDirectConfigPath)) {
    type = 'edt';
    searchRoot = rootPath;
    configurationName = await readXmlTagValue(edtDirectConfigPath, 'name');
  } else if (await exists(cfXmlPath)) {
    type = 'configurator';
    searchRoot = rootPath;
    configurationName = await readXmlTagValue(cfXmlPath, 'Name');
  } else if (await exists(cfSrcXmlPath)) {
    type = 'configurator';
    searchRoot = path.join(rootPath, 'src', 'cf');
    configurationName = await readXmlTagValue(cfSrcXmlPath, 'Name');
  } else if (await exists(osPackageDef)) {
    type = 'onescript';
    searchRoot = rootPath;
  }

  let totalObjects = 0;

  if (type === 'edt' || type === 'configurator') {
    try {
      const entries = await fs.readdir(searchRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !KNOWN_1C_METADATA_DIRS.has(entry.name)) {
          continue;
        }
        const kindDir = path.join(searchRoot, entry.name);
        const childEntries = await fs.readdir(kindDir, { withFileTypes: true });
        const names: string[] = [];

        for (const child of childEntries) {
          if (child.isDirectory()) {
            names.push(child.name);
          } else if (child.isFile() && child.name.endsWith('.xml')) {
            const base = child.name.slice(0, -4);
            if (!names.includes(base)) {
              names.push(base);
            }
          }
        }

        names.sort((a, b) => a.localeCompare(b, 'ru'));
        totalObjects += names.length;
        if (names.length > 0) {
          metadataKinds[entry.name] = names.slice(0, maxPerKind);
        }
      }
    } catch {
      // Directory unreadable
    }
  } else if (type === 'onescript') {
    try {
      const srcDir = (await exists(path.join(rootPath, 'src')))
        ? path.join(rootPath, 'src')
        : rootPath;
      const entries = await fs.readdir(srcDir, { withFileTypes: true });
      const modules = entries
        .filter((e) => e.isFile() && e.name.endsWith('.os'))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b, 'ru'));
      if (modules.length > 0) {
        metadataKinds['OneScriptModules'] = modules.slice(0, maxPerKind);
        totalObjects = modules.length;
      }
    } catch {
      // Ignore
    }
  }

  return {
    type,
    rootPath,
    configurationName,
    metadataKinds,
    totalObjects,
  };
}

export function formatProject1CSummary(summary: Project1CSummary, filterKind?: string): string {
  const typeLabel: Record<Project1CType, string> = {
    edt: '1C:EDT (формат *.mdo)',
    configurator: 'Выгрузка Конфигуратора (формат *.xml)',
    onescript: 'OneScript (проект *.os)',
    unknown: 'Не определён как стандартный проект 1С',
  };

  const lines: string[] = [
    `Тип проекта: ${typeLabel[summary.type]}`,
    summary.configurationName ? `Конфигурация: ${summary.configurationName}` : '',
    `Всего объектов метаданных: ${summary.totalObjects}`,
  ].filter(Boolean);

  const kinds = Object.entries(summary.metadataKinds).filter(([kind]) =>
    filterKind ? kind.toLowerCase().includes(filterKind.toLowerCase()) : true,
  );

  if (kinds.length === 0) {
    lines.push(
      filterKind
        ? `Объекты метаданных по фильтру "${filterKind}" не найдены.`
        : 'Объекты метаданных не найдены.',
    );
  } else {
    for (const [kind, names] of kinds) {
      lines.push(`\n## ${kind} (${names.length})`);
      lines.push(names.join(', '));
    }
  }

  return lines.join('\n');
}
