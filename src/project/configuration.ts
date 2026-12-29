import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { componentPath } from './active';
import { safe } from './model';

// Use the same Configurator layout in the project panel, talks and metadata tools.
export const configurationFolders = ['.', 'src/cf', 'cf', 'src'];

export async function xmlConfigurationRoot(root: string) {
  const component = componentPath(root);
  const folders = component ? [path.relative(root, component) || '.'] : configurationFolders;
  for (const folder of folders) {
    const file = await safe(root, path.join(folder, 'Configuration.xml'));
    const stat = await fs.lstat(file).catch(error => {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    });
    if (stat?.isFile() && stat.nlink === 1) return path.dirname(file);
  }
}
