import * as path from 'node:path';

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
  return target;
}
