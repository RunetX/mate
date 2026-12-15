import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { titleOf, Difference } from './model';
import { Approval, Declined, ProjectStateService, State } from './service';
import { choose, labelEngine, labelMode, labelRole } from './wizard';

const labels = {
  export: 'Выгрузить в проект',
  import: 'Загрузить в базу',
  update: 'Применить к БД',
  recover: 'Восстановить по журналу',
  check: 'Проверить конфигурацию',
};
export async function approve(a: Approval) {
  const { binding: b } = a;
  const lines = [
    b.label + ' · ' + labelRole[b.role] + ' · ' + titleOf(a.component),
    'Подключение к ' + b.address,
    a.branchChanged ? 'После последней синхронизации изменилась ветка Git.' : '',
    a.pending ? 'В основной конфигурации есть неприменённые изменения.' : '',
    a.conflict ? 'Выбранная сторона заменит конфликтующие изменения.' : '',
    a.action === 'import' && a.provider === 'native'
      ? 'Экспериментальная запись в CONFIGSAVE закрытой базы. Постраничный журнал не заменяет резервную копию.'
      : '',
    a.action === 'import'
      ? 'Изменится основная конфигурация. Для обновления БД нужна отдельная команда.'
      : '',
    a.action === 'update'
      ? 'Конфигуратор применит все изменения компонента, включая изменения других разработчиков. Возможна реструктуризация данных.'
      : '',
    a.action === 'recover' ? 'Будут восстановлены исходные страницы CONFIGSAVE. Закройте все сеансы.' : '',
    a.names.length ? 'Объектов ' + a.names.length + ', файлов ' + a.files + '.' : '',
    ...a.names.slice(0, 12),
    a.names.length > 12 ? '…' : '',
  ].filter(Boolean);
  const label = labels[a.action];
  return (
    (await vscode.window.showWarningMessage(
      label + '?',
      { modal: true, detail: lines.join('\n') },
      label,
    )) === label
  );
}
const directions = { incoming: 'Из базы', local: 'Из проекта', conflict: 'Конфликты', equal: 'Совпадают' };
const icons = { incoming: 'arrow-down', local: 'arrow-up', conflict: 'warning', equal: 'check' };
function status(s: State) {
  if (s.phase === 'error') return 'Ошибка сверки';
  if (s.phase === 'checking') return 'Сверка…';
  if (s.phase === 'writing') return 'Запись…';
  if (s.phase !== 'ready') return 'Нужна сверка';
  if (s.interrupted) return 'Проверьте прерванную операцию';
  if (s.dirty.length) return 'Не сохранено · ' + s.dirty.length;
  if (s.git?.conflicts) return 'Конфликты Git · ' + s.git.conflicts;
  if (!s.probe) return 'Без базы';
  const count = (dir: string) => s.changes.filter((x) => x.direction === dir).length;
  if (s.changes.length)
    return '↑ ' + count('local') + '  ↓ ' + count('incoming') + '  ⚠ ' + count('conflict');
  return s.probe.pending === true
    ? 'Требуется обновление БД'
    : s.probe.pending === null
      ? 'Состояние БД неизвестно'
      : 'Совпадает с базой';
}
export class Node extends vscode.TreeItem {
  constructor(
    label: string,
    icon: string,
    cmd?: string,
    description?: string,
    readonly children?: Node[],
    args: unknown[] = [],
  ) {
    super(label, children ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    this.iconPath = new vscode.ThemeIcon(icon);
    if (cmd) this.command = { title: label, command: 'mate1c.' + cmd, arguments: args };
    this.description = description;
  }
}
export class Panel implements vscode.TreeDataProvider<Node> {
  private readonly events = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.events.event;
  private readonly bar = vscode.window.createStatusBarItem(
    'kent.project',
    vscode.StatusBarAlignment.Left,
    47,
  );
  private readonly docs = new Map<string, string>();
  private view: vscode.TreeView<Node>;
  constructor(
    ctx: vscode.ExtensionContext,
    private active: () => ProjectStateService | undefined,
    private failure: () => string | undefined,
  ) {
    this.view = vscode.window.createTreeView('mate1c.project', {
      treeDataProvider: this,
      showCollapseAll: true,
    });
    this.bar.name = 'Кент · Проект';
    this.bar.command = 'mate1c.projectMenu';
    ctx.subscriptions.push(
      this.events,
      this.bar,
      this.view,
      vscode.workspace.registerTextDocumentContentProvider('kent-snapshot', {
        provideTextDocumentContent: (uri) => this.docs.get(uri.query),
      }),
      vscode.workspace.onDidCloseTextDocument((d) => {
        if (d.uri.scheme === 'kent-snapshot') this.docs.delete(d.uri.query);
      }),
    );
  }
  update() {
    const service = this.active();
    this.events.fire(undefined);
    if (!service) {
      this.bar.hide();
      this.view.description = undefined;
      return;
    }
    const { binding, project } = service.session,
      s = service.state;
    const name = binding?.label ?? project.name;
    this.view.description = project.name;
    const icon =
      s.phase === 'checking' || s.phase === 'writing'
        ? 'sync~spin'
        : s.phase === 'error' || s.changes.some((d) => d.direction === 'conflict')
          ? 'warning'
          : 'database';
    this.bar.text = '$(' + icon + ') Кент · ' + name + ' · ' + status(s);
    this.bar.tooltip = [
      project.name,
      titleOf(service.session.component),
      s.error ?? status(s),
      s.checked && 'Последняя сверка ' + new Date(s.checked).toLocaleString(),
    ]
      .filter(Boolean)
      .join('\n');
    this.bar.show();
  }
  getTreeItem(node: Node) {
    return node;
  }
  getChildren(node?: Node): Node[] {
    if (node) return node.children || [];
    const service = this.active();
    const rows = [new Node('Выбрать проект', 'root-folder', 'projectSelect')];
    if (!service) {
      const error = this.failure();
      if (error) rows.unshift(new Node(error, 'warning', 'projectRefresh'));
      rows.push(new Node('Настроить проект…', 'tools', 'projectSetup'));
      return rows;
    }
    const s = service.state,
      { component, binding, provider, project } = service.session;
    rows[0] = new Node(project.name, 'root-folder', 'projectSelect', path.basename(service.session.root));
    rows.push(
      new Node(titleOf(component), 'package', 'projectComponent', component.folder),
      new Node(
        binding?.label ?? 'Привязать базу…',
        'database',
        'projectBinding',
        binding && labelRole[binding.role] + ' · ' + labelMode[binding.mode],
      ),
    );
    if (provider)
      rows.push(
        new Node(
          labelEngine[provider.kind],
          'plug',
          'projectBinding',
          binding?.exe && path.basename(path.dirname(path.dirname(binding.exe))),
        ),
      );
    rows.push(
      new Node(
        status(s),
        'sync',
        'projectRefresh',
        s.checked ? new Date(s.checked).toLocaleTimeString() : undefined,
      ),
    );
    if (s.error) rows.push(new Node(s.error, 'error', 'projectRefresh'));
    if (s.phase !== 'ready') {
      if (s.error?.includes('восстановление')) rows.push(new Node(labels.recover, 'history', 'ibRecover'));
      return rows;
    }
    if (s.git)
      rows.push(
        new Node(
          s.git.branch,
          'git-branch',
          'projectGit',
          s.git.changed +
            ' изм. · ' +
            s.git.conflicts +
            ' конфл.' +
            (s.branchChanged ? ' · ветка сменилась' : ''),
        ),
      );
    else rows.push(new Node('Подключить Git…', 'source-control', 'projectGit'));
    if (s.dirty.length)
      rows.push(
        new Node(
          'Не сохранено',
          'circle-filled',
          undefined,
          String(s.dirty.length),
          s.dirty.map((f) => new Node(f, 'edit', 'projectOpen', undefined, undefined, [f])),
        ),
      );
    if (!binding) return rows;
    rows.push(
      new Node(
        s.probe?.pending === null
          ? 'Применение не проверено'
          : s.probe?.pending
            ? 'Сравнить с конфигурацией БД'
            : 'Конфигурация БД актуальна',
        'server',
        s.probe?.pending ? 'projectPending' : 'ibCheck',
      ),
    );
    if (s.probe?.pending && binding.mode !== 'read')
      rows.push(new Node(labels.update, 'database', 'ibUpdate'));
    for (const dir of ['conflict', 'incoming', 'local'] as const) {
      const changes = s.changes.filter((d) => d.direction === dir);
      if (changes.length)
        rows.push(
          new Node(
            directions[dir],
            icons[dir],
            undefined,
            String(changes.length),
            changes.map(
              (d) =>
                new Node(d.name, 'diff', 'projectDiff', String(d.paths.length), undefined, [d.id, s.key]),
            ),
          ),
        );
    }
    if (s.changes.some((d) => d.direction === 'incoming'))
      rows.push(new Node(labels.export, 'cloud-download', 'ibExport'));
    if (s.changes.some((d) => d.direction === 'local') && binding.mode !== 'read')
      rows.push(new Node(labels.import, 'cloud-upload', 'ibImport'));
    rows.push(
      new Node(labels.check, 'checklist', 'ibCheck'),
      new Node('Журнал операций', 'history', 'projectLog'),
    );
    return rows;
  }
  private doc(name: string, data?: Buffer) {
    const query = randomUUID();
    if (data?.includes(0)) throw new Error('Для двоичного файла доступен только статус изменения');
    this.docs.set(query, data?.toString('utf8') ?? '');
    return vscode.Uri.from({ scheme: 'kent-snapshot', path: '/' + name, query });
  }
  async pending(service: ProjectStateService) {
    await service.pendingDiff(async (items, read, report) => {
      if (report) {
        await vscode.window.showTextDocument(
          this.doc('Сравнение основной конфигурации с БД.txt', Buffer.from(report)),
        );
        return;
      }
      if (!items.length) {
        void vscode.window.showInformationMessage(
          service.state.probe?.pending
            ? 'Изменены внутренние записи, различий в XML нет'
            : 'Конфигурация БД уже применена',
        );
        return;
      }
      const item = await choose<Difference>(
        'Изменения основной конфигурации перед применением',
        items.map((d) => [d.name, d]),
      );
      const file =
        item.paths.length === 1
          ? item.paths[0]
          : await choose<string>(
              item.name,
              item.paths.map((f) => [f, f]),
            );
      const sides = await read(item, file);
      await vscode.commands.executeCommand(
        'vscode.diff',
        this.doc('Применено/' + file, sides.applied),
        this.doc('Основная/' + file, sides.main),
        'Конфигурация БД ↔ Основная · ' + file,
      );
    });
  }
  async diff(service: ProjectStateService, id?: string, expected?: string) {
    const s = await service.refresh();
    if (expected && expected !== s.key) throw new Error('Изменения обновились. Выберите объект ещё раз.');
    if (!s.changes.length) throw new Error('Различий в сохранённых файлах нет');
    const d = id
      ? s.changes.find((x) => x.id === id)
      : await choose<Difference>(
          'Сравнить объект',
          s.changes.map((x) => [x.name, x, directions[x.direction]]),
        );
    if (!d) throw new Declined();
    const file =
      d.paths.length === 1
        ? d.paths[0]
        : await choose<string>(
            d.name,
            d.paths.map((f) => [f, f]),
          );
    const sides = await service.sides(d.id, file);
    const opts: [string, string][] = [['База ↔ Проект', 'both']];
    if (sides.base) opts.push(['Общая версия ↔ Проект', 'local'], ['Общая версия ↔ База', 'remote']);
    if (d.direction === 'conflict') {
      const structural =
        !s.local[d.id] || !s.remote[d.id] || s.local[d.id].name !== s.remote[d.id].name || d.id === 'root';
      const all = structural && s.changes.length > 1;
      opts.push([
        all ? 'Взять все связанные изменения из базы…' : 'Взять объект из базы…',
        all ? 'export-all' : 'export',
      ]);
      if (service.session.binding?.mode !== 'read')
        opts.push([
          all ? 'Заменить все связанные объекты в базе…' : 'Заменить в базе версией проекта…',
          all ? 'import-all' : 'import',
        ]);
    }
    const pair = opts.length === 1 ? 'both' : await choose('Сравнение сохранённых версий', opts);
    if (pair.startsWith('import') || pair.startsWith('export')) {
      const ids = pair.endsWith('-all') ? s.changes.map((x) => x.id) : [d.id];
      await service.run({
        action: pair.startsWith('import') ? 'import' : 'export',
        ids,
        resolve: true,
        expected: s.key,
      });
      return;
    }
    const left = this.doc(
      (pair === 'both' ? 'База/' : 'Общая/') + file,
      pair === 'both' ? sides.remote : sides.base,
    );
    const right = this.doc(
      (pair === 'remote' ? 'База/' : 'Проект/') + file,
      pair === 'remote' ? sides.remote : sides.local,
    );
    await vscode.commands.executeCommand(
      'vscode.diff',
      left,
      right,
      d.name + ' · ' + path.basename(file) + ' · ' + opts.find((x) => x[1] === pair)?.[0],
    );
  }
}
