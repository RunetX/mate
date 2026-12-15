import * as path from 'node:path';
import { privateFile } from '../project/model';

/**
 * Resolves `relativePath` safely inside `workspaceRoot`.
 * Throws if the resolved path escapes the workspace boundary.
 */
export function resolveWorkspacePath(workspaceRoot: string, relativePath: string): string {
  const rootResolved = path.resolve(workspaceRoot);
  const cleaned = relativePath.trim().replace(/^[/\\]+/, '');
  const target = path.resolve(rootResolved, cleaned || '.');

  const rel = path.relative(rootResolved, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Доступ за пределы рабочего пространства запрещён: "${relativePath}"`);
  }
  if (privateFile(rel)) throw new Error('Файл базы или служебный файл проекта доступен только через команды Кента.');
  return target;
}
