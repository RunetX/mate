import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { identifyXmlRoot, Unwrapper, XmlFormat, xmlFormats } from '../unwrapper/engine';
import { resolveContainer } from './cfRead';
import { ReadOnlyPathGuard } from './fileTracker';
import { resolveWorkspacePath } from './pathSafety';
import { RegisteredTool, ToolExecutionContext } from './registry';

function relativePath(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || /^[/\\]|[:\0]/.test(value)) {
    throw new Error('Укажите относительный путь внутри проекта.');
  }
  const parts = value.trim().replace(/\\/g, '/').split('/');
  if (parts.some(part => part !== '.' && (/[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)))) {
    throw new Error('Недопустимый путь. Переходы через .. и системные имена запрещены.');
  }
  return parts.join('/');
}

// Resolve each existing component before launching the CLI. Do not follow junctions
// or symlinks through a path that was approved under a different name.
async function checkedPath(root: string, relative: string, output = false): Promise<string> {
  const target = resolveWorkspacePath(root, relative);
  const parent = output ? path.dirname(target) : target;
  if (output && target === root) throw new Error('Укажите новый файл или каталог.');
  let current = root;
  for (const part of path.relative(root, parent).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
      throw new Error('Для Развертки выберите путь без ссылок.');
    }
  }
  return target;
}

async function checkTree(dir: string, signal?: AbortSignal, check?: (file: string) => void): Promise<void> {
  signal?.throwIfAborted();
  for (const item of await fs.readdir(dir, { withFileTypes: true })) {
    if (!item.isFile() && !item.isDirectory()) throw new Error('Ссылки в дереве выгрузки запрещены.');
    const file = path.join(dir, item.name);
    check?.(file);
    if (item.isDirectory()) await checkTree(file, signal, check);
  }
}

async function importRoot(root: string, value: unknown, signal?: AbortSignal) {
  let file = await checkedPath(root, relativePath(value));
  if ((await fs.stat(file)).isDirectory()) {
    file = await checkedPath(root, path.join(path.relative(root, file), 'Configuration.xml'));
  }
  const input = await identifyXmlRoot(file);
  if (input.extension === '.epf') {
    // An external processor only reads its own sibling directory, which may be absent.
    const dir = file.slice(0, -4);
    const stat = await fs.lstat(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (stat?.isSymbolicLink()) throw new Error('Папка обработки не должна быть ссылкой.');
    if (stat?.isDirectory()) await checkTree(dir, signal);
  } else {
    await checkTree(input.source, signal);
  }
  return input;
}

export function createCfWriteTools(engine: Unwrapper, guard: ReadOnlyPathGuard): RegisteredTool[] {
  const destination = async (args: Record<string, unknown>, ctx: ToolExecutionContext) => {
    ctx.signal?.throwIfAborted();
    if (!ctx.workspaceRoot) throw new Error('Откройте папку проекта.');
    const root = await fs.realpath(ctx.workspaceRoot);
    const target = await checkedPath(root, relativePath(args.output), true);
    guard.assertPathAllowed(root, target);
    return { root, target, output: path.relative(root, target).replace(/\\/g, '/') };
  };
  const write = { readOnly: false, timeoutMs: 10 * 60_000 };
  const output = { type: 'string', description: 'Новый путь в проекте. Родительская папка должна существовать.' };
  const input = { type: 'string', description: 'Путь к исходнику относительно корня проекта' };
  return [
    {
      ...write,
      definition: {
        name: 'cf_export',
        description: 'Выгрузить .cf, .cfe или .epf через Развертку в новую папку XML и BSL. Для просмотра папки используйте list_files, для чтения кода — read_file. Возвращает путь для cf_import.',
        parameters: {
          type: 'object', additionalProperties: false, required: ['path', 'output'],
          properties: { path: input, output, format: { type: 'string', enum: xmlFormats, default: '2.21' } },
        },
      },
      execute: async (args, ctx) => {
        const { root, target, output } = await destination(args, ctx);
        const file = await resolveContainer(root, args.path);
        const format = (args.format ?? '2.21') as XmlFormat;
        let xml = '';
        const report = await engine.exportXml(file, target, format, ctx.signal, async staging => {
          await checkTree(staging, ctx.signal, entry => {
            const relative = path.relative(staging, entry);
            guard.assertPathAllowed(root, path.join(target, relative));
            if (path.dirname(relative) !== '.') return;
            if (/\.epf$/i.test(file) ? /\.xml$/i.test(relative) : /^Configuration\.xml$/i.test(relative)) xml = relative;
          });
          if (!xml) throw new Error('В выгрузке отсутствует корневой XML.');
        });
        const filePath = path.posix.join(output, xml);
        return {
          status: 'ok', content: `Выгрузка XML ${format} в ${output}. ${report}\nДля просмотра используйте list_files с path="${output}". Для cf_import укажите path="${filePath}".`,
          meta: { filePath },
        };
      },
    },
    {
      ...write,
      definition: {
        name: 'cf_import',
        description: 'Собрать сохранённые XML и BSL в новый файл .cf, .cfe или .epf. Укажите каталог конфигурации, Configuration.xml или корневой XML обработки. Оригинал не заменяется.',
        parameters: {
          type: 'object', additionalProperties: false, required: ['path', 'output'],
          properties: { path: input, output },
        },
      },
      execute: async (args, ctx) => {
        const { root, target, output } = await destination(args, ctx);
        const source = await importRoot(root, args.path, ctx.signal);
        await engine.buildFile(source, target, ctx.signal);
        return { status: 'ok', content: `Собран файл ${output}. Для проверки используйте cf_read с action="verify".` };
      },
    },
    {
      ...write,
      definition: {
        name: 'cf_new_epf',
        description: 'Создать новую пустую внешнюю обработку .epf через Развертку. Для добавления кода выгрузите её через cf_export.',
        parameters: {
          type: 'object', additionalProperties: false, required: ['name', 'output'],
          properties: {
            name: { type: 'string', description: 'Имя объекта без расширения, из букв, цифр и подчёркиваний' },
            output,
          },
        },
      },
      execute: async (args, ctx) => {
        const { target, output } = await destination(args, ctx);
        const name = args.name;
        if (typeof name !== 'string' || !/^[\p{L}_][\p{L}\p{N}_]*$/u.test(name)) {
          throw new Error('Укажите имя обработки без расширения, начиная с буквы или подчёркивания.');
        }
        await engine.buildFile({ name }, target, ctx.signal);
        return { status: 'ok', content: `Создана внешняя обработка ${name} в файле ${output}.` };
      },
    },
  ];
}
