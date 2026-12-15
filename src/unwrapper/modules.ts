// The CLI prints two spaces per level, then "· <role> [<entry>]" for attached files.
export function listModules(tree: string): { label: string; description: string; entry: string }[] {
  const parents: string[] = [];
  const modules = [];
  for (const line of tree.split(/\r?\n/)) {
    const text = line.trimStart();
    if (!text) continue;
    const depth = Math.floor((line.length - text.length) / 2);
    if (!text.startsWith('· ')) {
      parents.length = depth;
      parents.push(text);
      continue;
    }
    const match = /^· (Модуль[^\[]*|Форма) \[([^\]]+)\]$/.exec(text);
    if (!match) continue;
    modules.push({
      label: (parents[depth - 1] ?? '') + ' · ' + match[1],
      description: parents.slice(0, depth - 1).join(' / '),
      entry: match[2],
    });
  }
  return modules;
}
