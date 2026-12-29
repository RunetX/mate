import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import type { ReadOnlyPathGuard } from '../tools/fileTracker';
import type { ToolRegistry } from '../tools/registry';
import type { Unwrapper } from '../unwrapper/engine';
import { selectRoot, selectedWorkspace } from './active';
import { canCopyTestBase, configurationFolders, installedRuntimes, projectInfobases, type Infobases } from './infobases';
import { Component, message, owner, persist, Project, safe, slash, titleOf } from './model';
import { Panel, approve } from './panel';
import { Declined, Operation, ProjectStateService } from './service';
import { gitStatus, openProject, projectFile } from './storage';
import { createProjectTools } from './tools';
import { addComponent, choose, detectComponent, home, keys, layout, manage, providerFor, Settings, wizard } from './wizard';

function folders() {
  return vscode.workspace.workspaceFolders?.filter((f) => f.uri.scheme === 'file') ?? [];
}
function within(dir: string, file: string) {
  const rel = path.relative(dir, file);
  return rel !== '' && !path.isAbsolute(rel) && !rel.startsWith('..') ? slash(rel) : undefined;
}
async function progress<T>(title: string, fn: (signal: AbortSignal) => Promise<T>) {
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Кент · ' + title, cancellable: true },
    async (_, token) => {
      const ctrl = new AbortController();
      const sub = token.onCancellationRequested(() => ctrl.abort());
      try {
        return await fn(ctrl.signal);
      } finally {
        sub.dispose();
      }
    },
  );
}
interface GitExtension {
  getAPI(v: 1): {
    getRepository(
      uri: vscode.Uri,
    ): { state: { HEAD?: { name?: string; commit?: string }; onDidChange: vscode.Event<void> } } | null;
  };
}
export function registerProjects(
  ctx: vscode.ExtensionContext,
  cli: Unwrapper,
  guard: ReadOnlyPathGuard,
  registry: ToolRegistry,
  changed: () => void,
) {
  let service: ProjectStateService | undefined;
  let root: string | undefined;
  let problem: string | undefined;
  let epoch = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watchers: vscode.Disposable[] = [];
  const panel = new Panel(
    ctx,
    () => service,
    () => problem,
  );
  const current = (r: string) => (r === root && service?.session.valid() ? service : undefined);
  for (const tool of createProjectTools(current)) registry.register(tool);
  const settings = (r: string) => ctx.globalState.get<Settings>(keys(r)) ?? { bindings: [] };
  function clear() {
    clearTimeout(timer);
    for (const w of watchers) w.dispose();
    watchers = [];
    service?.invalidate();
    service = undefined;
  }
  function assertTrusted() {
    if (!vscode.workspace.isTrusted) throw new Error('Выберите доверенную рабочую область');
  }
  function requireService() {
    if (!service || !service.session.valid()) throw new Error('Сначала выберите проект Кента');
    return service;
  }
  function checkIdle() {
    if (service?.busy) throw new Error('Сначала дождитесь завершения операции с базой');
  }
  const infobases = projectInfobases(home(ctx), r => {
    assertTrusted();
    if (r !== selectedWorkspace(folders())) throw new Error('Выбран другой проект');
    return settings(r).bindings;
  }, async (r, binding, project) => {
    checkIdle();
    const config = settings(r);
    await ctx.globalState.update(keys(r), {
      ...config, bindings: [...config.bindings, binding], active: binding.id, layout: project && layout(project),
      component: project?.components.find(c => !c.extension)?.folder,
    });
    if (project && root === r) await activate(r);
    if (!project && !binding.emptyRevision) {
      // Record a common revision before a subsequent BSL edit in a plain XML folder.
      try {
        const target = await resolve(r, binding);
        await target.service?.refresh();
      } catch (err) {
        void vscode.window.showWarningMessage('База создана. Не удалось выполнить первую сверку. ' + message(err));
      }
    }
    void vscode.window.showInformationMessage(
      'Кент · Создана тестовая база «' + binding.label + '» в ' + binding.address, 'Скопировать путь',
    ).then(choice => {
      if (choice) void vscode.env.clipboard.writeText(binding.address);
    });
  });
  // Keep source selection local to VS Code. Model parameters may describe a
  // new stand, but cannot select a private source, connection or .dt file.
  const createStand: Infobases['create'] = async (r, options, confirm, signal, permitted) => {
    checkIdle();
    const before = settings(r);
    const snapshot = JSON.stringify(before);
    const valid = () => !signal?.aborted && (!permitted || permitted()) && vscode.workspace.isTrusted &&
      r === selectedWorkspace(folders()) && JSON.stringify(settings(r)) === snapshot && !service?.busy;
    if (!valid()) return;
    const project = await openProject(r);
    if (before.bindings.length && before.layout !== (project && layout(project)))
      throw Error('Изменился состав проекта. Сначала проверьте привязки в панели «Проект».');
    const sources = before.bindings.filter(b => canCopyTestBase(b) &&
      (path.basename(path.dirname(path.dirname(b.exe!))) + '.').startsWith(options.platformVersion + '.'));
    let copyFromId: string | undefined;
    if (sources.length) {
      const fresh = options.loadConfiguration ? 'Создать новую базу из XML без переноса данных' : 'Создать пустую базу';
      const answer = await vscode.window.showQuickPick([
        { label: fresh, id: undefined, description: '' },
        ...sources.map(b => ({ label: 'Создать копию тестовой базы «' + b.label + '»', id: b.id,
          description: b.address + (options.loadConfiguration ? ' · затем загрузить XML в копию' : '') })),
      ], { title: 'Источник для новой базы «' + options.infobaseName + '»', ignoreFocusOut: true });
      if (!answer || !valid()) return;
      copyFromId = answer.id;
    }
    return infobases.create(r, { ...options, copyFromId }, confirm, signal, valid);
  };
  async function pickRoot() {
    const items = folders();
    if (!items.length) {
      await vscode.commands.executeCommand('workbench.action.files.openFolder');
      throw new Declined();
    }
    return items.length === 1
      ? items[0].uri.fsPath
      : choose<string>(
          'Активный проект Кента',
          items.map((x) => [x.name, x.uri.fsPath, x.uri.fsPath]),
        );
  }
  function watch(s: ProjectStateService) {
    const { root: r, binding, project } = s.session;
    const touched = new Set<string>();
    let full = false;
    function schedule(file?: string) {
      if (s !== service || s.busy) return;
      if (file) touched.add(owner(file));
      else full = true;
      if (!s.state.checked || s.state.phase === 'checking' || s.state.phase === 'error') full = true;
      s.invalidate();
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (s !== service || s.busy) return;
        const partial = full ? undefined : new Set(touched);
        touched.clear();
        full = false;
        void s.refresh(undefined, false, partial).catch(() => {});
      }, 600);
    }
    function files(base: string, pattern: string, handle: (uri: vscode.Uri) => void) {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(base, pattern));
      watchers.push(
        watcher,
        watcher.onDidCreate(handle),
        watcher.onDidChange(handle),
        watcher.onDidDelete(handle),
      );
    }
    files(s.dir, '**/*', (uri) => {
      const f = within(s.dir, uri.fsPath);
      if (!f || /^(?:\.kent|\.git|\.vscode|node_modules)(?:\/|$)|\.tmp$/i.test(f)) return;
      // A checkout can replace a whole metadata directory with one event for its root.
      if (!f.includes('/') && path.extname(f) && !/^(?:Configuration\.xml|ParentConfigurations\.bin)$/i.test(f)) return;
      s.sourcesChanged();
      schedule(path.extname(f) ? f : undefined);
    });
    if (binding?.type === 'file' && s.session.provider?.kind === 'native') {
      files(binding.address, '1Cv8.{1CD,1CD.kent-journal}', () => schedule());
    }
    if (project.git) {
      files(r, '.git/{HEAD,index,packed-refs,refs/**}', () => schedule());
      const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
      if (ext)
        void ext.activate().then(
          (git) => {
            if (s !== service) return;
            const state = git.getAPI(1).getRepository(vscode.Uri.file(r))?.state;
            if (!state) return;
            let head = JSON.stringify(state.HEAD);
            watchers.push(
              state.onDidChange(() => {
                const next = JSON.stringify(state.HEAD);
                if (head !== next) {
                  head = next;
                  schedule();
                }
              }),
            );
          },
          () => {},
        );
    }
    const doc = (d: vscode.TextDocument) => d.uri.scheme === 'file' && within(s.dir, d.uri.fsPath);
    watchers.push(
      vscode.workspace.onDidChangeTextDocument((e) => {
        const file = doc(e.document);
        if (!file) return;
        s.dirtyChanged();
        if (!e.document.isDirty && e.contentChanges.length) {
          s.sourcesChanged();
          schedule(file);
        }
      }),
      vscode.workspace.onDidOpenTextDocument((d) => {
        if (doc(d) && !s.busy && s.state.phase !== 'checking') schedule();
      }),
      vscode.workspace.onDidCloseTextDocument((d) => {
        if (doc(d)) s.dirtyChanged();
      }),
      vscode.workspace.onDidSaveTextDocument((d) => {
        const f = doc(d);
        if (f) {
          s.sourcesChanged();
          schedule(f);
        }
      }),
      vscode.window.onDidChangeWindowState((e) => {
        if (e.focused && s.state.phase !== 'checking') schedule();
      }),
    );
  }
  function build(r: string, p: Project, c: Component, config: Settings, id: number, implicit = false) {
    const b = implicit || config.layout === layout(p) ? config.bindings.find((x) => x.id === config.active) : undefined;
    const dir = path.resolve(r, c.folder);
    if (b?.type === 'file' && (path.resolve(b.address) === dir || within(dir, b.address)))
      throw new Error('Расположите базу вне каталога выгрузки');
    return new ProjectStateService(
      {
        root: r,
        implicit,
        project: p,
        component: c,
        home: home(ctx),
        binding: b,
        provider: b ? providerFor(ctx, cli, b, c) : undefined,
        valid: () =>
          id === epoch &&
          vscode.workspace.isTrusted &&
          selectedWorkspace(folders()) === r &&
          JSON.stringify(config) === JSON.stringify(settings(r)),
        dirty: () =>
          vscode.workspace.textDocuments
            .filter((d) => d.isDirty && d.uri.scheme === 'file')
            .map((d) => within(dir, d.uri.fsPath))
            .filter((f): f is string => !!f),
        guard: (f) => guard.assertPathAllowed(r, f),
        approve,
      },
      () => panel.update(),
    );
  }
  // A standalone folder can already have a test database created by Kent, without a project file.
  // Never apply this fallback to a detached binding or to a changed project layout.
  const resolve: NonNullable<Infobases['resolve']> = async (r, binding) => {
    assertTrusted();
    checkIdle();
    const id = epoch;
    const config = settings(r);
    if (config.active !== binding.id || !config.bindings.some(b => JSON.stringify(b) === JSON.stringify(binding)))
      throw Error('Выберите эту базу в панели «Проект» перед запуском или обновлением.');
    const valid = () => id === epoch && vscode.workspace.isTrusted && r === selectedWorkspace(folders()) &&
      JSON.stringify(settings(r)) === JSON.stringify(config);
    const project = await openProject(r);
    if (project) {
      const selected = current(r);
      if (selected?.session.binding?.id !== binding.id ||
          JSON.stringify(selected.session.project) !== JSON.stringify(project))
        throw Error('Проверьте привязку и состав проекта в панели «Проект».');
      return { service: selected, valid };
    }
    if (config.layout || binding.type !== 'file' || binding.role !== 'test' ||
        path.relative(path.join(home(ctx), 'infobases', binding.id), binding.address))
      throw Error('Сначала настройте проект и привязку базы.');
    for (const folder of configurationFolders) {
      const c = await detectComponent(r, folder);
      if (!c || c.extension) continue;
      const implicit: Project = { name: path.basename(r), version: 1, git: false, components: [c] };
      return { service: build(r, implicit, c, config, id, true), valid };
    }
    return { valid };
  };
  async function activate(r?: string, offer = false) {
    checkIdle();
    const id = ++epoch;
    clear();
    root = r;
    problem = undefined;
    selectRoot(r);
    panel.update();
    if (!r || !vscode.workspace.isTrusted) return;
    try {
      const p = await openProject(r);
      if (id !== epoch) return;
      const plan = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(r, '.kent/project.json'),
      );
      const reload = () => {
        if (id !== epoch || service?.busy) return;
        clearTimeout(timer);
        service?.invalidate();
        timer = setTimeout(() => {
          if (id === epoch && !service?.busy) void activate(r);
        }, 350);
      };
      watchers.push(plan, plan.onDidChange(reload), plan.onDidCreate(reload), plan.onDidDelete(reload));
      if (!p) {
        if (offer && !ctx.workspaceState.get('kent.offered.' + keys(r))) {
          const hits = await vscode.workspace.findFiles(
            new vscode.RelativePattern(
              r,
              '{Configuration.xml,src/cf/Configuration.xml,src/cfe/*/Configuration.xml,src/Configuration/Configuration.mdo,*.cf,*.cfe,**/*.bsl}',
            ),
            '**/{node_modules,.git}/**',
            1,
          );
          if (hits.length && id === epoch) {
            await ctx.workspaceState.update('kent.offered.' + keys(r), true);
            if (
              (await vscode.window.showInformationMessage(
                'Настроить проект Кента для этой папки?',
                'Настроить',
                'Позже',
              )) === 'Настроить' &&
              id === epoch
            ) {
              await vscode.commands.executeCommand('mate1c.projectSetup');
            }
          }
        }
        return;
      }
      const config = settings(r);
      if (config.active && config.layout !== layout(p)) {
        void vscode.window.showWarningMessage(
          'Состав проекта изменён. Для восстановления привязки выберите базу в панели «Проект».',
        );
      }
      const c = p.components.find((x) => x.folder === config.component) ?? p.components[0];
      await safe(r, c.folder);
      if (id !== epoch) return;
      selectRoot(r, c.folder);
      service = build(r, p, c, config, id);
      watch(service);
      panel.update();
      void service.refresh().catch(() => {});
    } catch (e) {
      if (id === epoch) {
        problem = message(e);
        panel.update();
      }
    }
  }
  async function switchTo(r: string) {
    checkIdle();
    await ctx.workspaceState.update('kent.root', r);
    const ready = activate(r);
    changed();
    await ready;
  }
  async function openOrSetup(r: string, action: 'select' | 'setup') {
    const p = await openProject(r);
    checkIdle();
    if (p) {
      if (action === 'setup') await manage(ctx, r, p, settings(r));
      await switchTo(r);
      return;
    }
    ++epoch;
    clear();
    root = r;
    selectRoot(r);
    changed();
    try {
      const download = await wizard(ctx, r, cli);
      if (download) {
        const project = (await openProject(r))!,
          config = settings(r);
        for (const component of project.components) {
          const s = (service = build(r, project, component, config, epoch));
          const state = await progress('Сверка · ' + titleOf(component), (signal) => s.refresh(signal));
          if (!Object.keys(state.local).length && state.changes.length) {
            await progress('Выгрузка · ' + titleOf(component), (signal) =>
              s.run({ action: 'export', expected: state.key, signal }),
            );
          }
        }
      }
    } finally {
      await switchTo(r);
    }
  }
  async function run(action: Operation) {
    const s = requireService();
    const request: { action: Operation; ids?: string[]; expected?: string; auto: boolean } = {
      action,
      auto: true,
    };
    if (action === 'export' || action === 'import') {
      const state = await progress('Сверка', (signal) => s.refresh(signal));
      const items = state.changes.filter((d) => d.direction === (action === 'export' ? 'incoming' : 'local'));
      if (!items.length) throw new Error('Нет подходящих изменений. Конфликты можно открыть в сравнении.');
      const choice = await vscode.window.showQuickPick(
        items.map((d) => ({
          label: d.name,
          description: 'Файлов ' + d.paths.length,
          picked: true,
          id: d.id,
        })),
        {
          canPickMany: true,
          ignoreFocusOut: true,
          title: action === 'export' ? 'Получить изменения из базы' : 'Загрузить в основную конфигурацию',
        },
      );
      if (!choice?.length) throw new Declined();
      request.ids = choice.map((x) => x.id);
      request.expected = state.key;
    }
    const result = await progress('Операция с базой', (signal) => s.run({ ...request, signal }));
    void vscode.window.showInformationMessage(result);
  }
  async function changeGit() {
    const s = requireService();
    const { root: r, project: p } = s.session;
    const exists = !!(await gitStatus(r).catch(() => undefined));
    const answer = await choose(
      'Git проекта',
      p.git
        ? [
            ['Открыть управление версиями', 'open'],
            ['Отключить сверку Git', 'off'],
          ]
        : exists
          ? [['Подключить существующий репозиторий', 'on']]
          : [
              ['Создать репозиторий в папке проекта', 'init'],
              ['Клонировать…', 'clone'],
            ],
    );
    if (answer === 'open') return vscode.commands.executeCommand('workbench.view.scm');
    if (answer === 'clone') return vscode.commands.executeCommand('git.clone');
    if (answer === 'init') await promisify(execFile)('git', ['init'], { cwd: r, windowsHide: true });
    if (JSON.stringify(await openProject(r)) !== JSON.stringify(p))
      throw new Error('Описание проекта изменилось');
    await persist(await projectFile(r), { ...p, git: answer !== 'off' });
    await switchTo(r);
  }
  const commands: Record<string, (...a: any[]) => Promise<unknown>> = {
    projectCreateInfobase: async () => {
      const r = selectedWorkspace(folders());
      if (!r) throw new Error('Сначала выберите проект Кента');
      checkIdle();
      const existing = infobases.bindings(r);
      const runtimes = await installedRuntimes();
      if (!runtimes.length) throw new Error('В Program Files не найден установленный Конфигуратор 1С.');
      const platformVersion = await choose<string>('Платформа для новой базы',
        runtimes.map(t => [t.version, t.version, t.exe]));
      const loadConfiguration = await choose('Тестовая база', [
        ['Загрузить основную конфигурацию из XML проекта', true],
        ['Без загрузки XML (пустая база или копия)', false],
      ]);
      const infobaseName = await vscode.window.showInputBox({
        title: 'Название тестовой базы', value: path.basename(r) + (existing.length ? '-' + (existing.length + 1) : ''), ignoreFocusOut: true,
      });
      if (!infobaseName) return;
      await progress('Создание тестовой базы', signal =>
        createStand(r, { platformVersion, loadConfiguration, infobaseName: infobaseName.trim() },
          async detail => await vscode.window.showWarningMessage('Создать файловую базу 1С для тестирования?',
            { modal: true, detail }, 'Создать') === 'Создать', signal));
    },
    projectSetup: async () => openOrSetup(root ?? (await pickRoot()), 'setup'),
    projectSelect: async () => openOrSetup(await pickRoot(), 'select'),
    projectBinding: async () => {
      checkIdle();
      const selected = selectedWorkspace(folders());
      if (!service && selected && !await openProject(selected)) {
        const original = settings(selected);
        const available = infobases.bindings(selected);
        if (!original.layout && available.length) {
          const active = await choose('Активная тестовая база', available.map(b => [b.label, b.id, b.address]));
          if (!vscode.workspace.isTrusted || selected !== selectedWorkspace(folders()) ||
              JSON.stringify(settings(selected)) !== JSON.stringify(original) || await openProject(selected))
            throw Error('Изменился проект или список баз.');
          await ctx.globalState.update(keys(selected), { ...original, active });
          return;
        }
      }
      const { root: r, project } = requireService().session;
      await manage(ctx, r, project, settings(r));
      await switchTo(r);
    },
    projectComponent: async () => {
      checkIdle();
      const { root: r, project, provider } = requireService().session;
      const choices: [string, string, string?][] = project.components.map((c) => [
        titleOf(c),
        c.folder,
        c.folder,
      ]);
      choices.push(['$(add) Добавить компонент…', '']);
      const component = await choose('Активный компонент', choices);
      if (component) await ctx.globalState.update(keys(r), { ...settings(r), component });
      else await addComponent(ctx, r, project, settings(r), provider);
      await switchTo(r);
    },
    projectRefresh: async () => {
      if (
        !service?.session.valid() ||
        JSON.stringify(await openProject(service.session.root)) !== JSON.stringify(service.session.project)
      )
        return activate(root);
      const s = service;
      return progress('Сверка', (signal) => s.refresh(signal));
    },
    projectRebuild: async () =>
      progress('Перестроение снимка', (signal) => requireService().refresh(signal, true)),
    projectDiff: async (id?: string, key?: string) => panel.diff(requireService(), id, key),
    projectPending: async () => panel.pending(requireService()),
    projectOpen: async (file: string) => {
      const s = requireService();
      if (s.session.dirty().includes(file))
        await vscode.window.showTextDocument(vscode.Uri.file(await safe(s.dir, file)));
    },
    projectGit: changeGit,
    projectLog: async () => {
      const s = requireService();
      if (!(await fs.stat(s.log).catch(() => undefined)))
        return vscode.window.showInformationMessage('Журнал операций пока пуст');
      return vscode.window.showTextDocument(vscode.Uri.file(s.log), { preview: true });
    },
    projectBackups: async () => {
      const dir = path.join(requireService().storage, 'backups');
      if (!(await fs.stat(dir).catch(() => undefined)))
        return vscode.window.showInformationMessage('Копий файлов пока нет');
      return vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(dir));
    },
    ibExport: () => run('export'),
    ibImport: () => run('import'),
    ibUpdate: () => run('update'),
    ibCheck: () => run('check'),
    ibRecover: () => run('recover'),
    projectMenu: async () => {
      const names = new Set(
        Object.keys(commands)
          .filter((x) => x !== 'projectMenu' && x !== 'projectOpen')
          .map((k) => 'mate1c.' + k),
      );
      const items = (
        ctx.extension.packageJSON.contributes.commands as { command: string; title: string }[]
      ).filter((x) => names.has(x.command));
      await vscode.commands.executeCommand(
        await choose<string>(
          'Кент · Проект',
          items.map((x) => [x.title, x.command]),
        ),
      );
    },
  };
  for (const [name, cmd] of Object.entries(commands))
    ctx.subscriptions.push(
      vscode.commands.registerCommand('mate1c.' + name, async (...args) => {
        try {
          assertTrusted();
          return await cmd(...args);
        } catch (e) {
          if (!(e instanceof Declined) && !(e instanceof Error && e.name === 'AbortError'))
            void vscode.window.showErrorMessage('Кент · ' + message(e));
          if (service?.state.phase === 'error' && !service.busy) void service.refresh().catch(() => {});
        }
      }),
    );
  function initial() {
    const list = folders();
    const selected = list.find((x) => x.uri.fsPath === ctx.workspaceState.get('kent.root'));
    const editor = vscode.window.activeTextEditor;
    const active = editor && vscode.workspace.getWorkspaceFolder(editor.document.uri);
    const chosen = selected ?? (list.length === 1 ? list[0] : list.find((x) => x === active));
    void activate(chosen?.uri.fsPath, true).catch(() => {});
  }
  ctx.subscriptions.push(
    vscode.workspace.onDidGrantWorkspaceTrust(initial),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      changed();
      initial();
    }),
    {
      dispose: () => {
        epoch++;
        clear();
        selectRoot();
      },
    },
  );
  initial();
  return { current, infobases: { ...infobases, create: createStand, active: (r: string) => settings(r).active, current, resolve } };
}
