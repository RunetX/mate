import * as path from 'node:path';
let current: { root: string; folder?: string } | undefined;
export function selectRoot(root?: string, folder?: string) {
  current = root ? { root, folder } : undefined;
}
export function selectedWorkspace(folders: readonly { uri: { fsPath: string } }[] | undefined) {
  if (folders?.length === 1) return folders[0].uri.fsPath;
  return folders?.find((f) => f.uri.fsPath === current?.root)?.uri.fsPath;
}
export function componentPath(root: string) {
  return current?.root === root && current.folder ? path.resolve(root, current.folder) : undefined;
}
