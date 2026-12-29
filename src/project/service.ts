import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  Binding,
  Component,
  Project,
  Manifest,
  Difference,
  compare,
  confirmed,
  contentHash,
  digest,
  inspectTree,
  message,
  parallel,
  persist,
  readJson,
  safe,
  selectChanges,
  stamp,
  titleOf,
} from './model';
import { Probe, Provider, stale, temporary } from './providers';
import { GitStatus, gitStatus, locked, materialize, openProject, publish, checkedRead } from './storage';

export type Operation = 'export' | 'import' | 'update' | 'check' | 'recover';
export interface Request {
  action: Operation;
  ids?: string[];
  resolve?: boolean;
  auto?: boolean;
  expected?: string;
  signal?: AbortSignal;
  fullReload?: boolean;
  validateWrite?: (state: State) => void;
}
export interface Approval {
  action: Operation;
  binding: Binding;
  component: Component;
  names: string[];
  files: number;
  provider: Provider['kind'];
  branchChanged: boolean;
  pending: boolean | null;
  conflict: boolean;
}
export interface Session {
  root: string;
  home: string;
  project: Project;
  implicit?: boolean;
  component: Component;
  binding?: Binding;
  provider?: Provider;
  dirty: () => string[];
  guard: (absolute: string) => void;
  approve: (prompt: Approval) => Promise<boolean>;
  valid: () => boolean;
}
export interface State {
  phase: 'unknown' | 'checking' | 'ready' | 'writing' | 'error';
  error?: string;
  checked?: number;
  git?: GitStatus;
  probe?: Probe;
  local: Manifest;
  remote: Manifest;
  base: Manifest;
  changes: Difference[];
  dirty: string[];
  key?: string;
  branchChanged?: boolean;
  interrupted?: boolean;
}
interface History {
  base: Manifest;
  branch?: string;
  imported?: string;
  checked?: number;
}
interface Cache {
  revision: string;
  manifest: Manifest;
  folder: string;
  aligned?: boolean;
}

// Designer indents metadata on export. Compare only line breaks between tags,
// preserving leaf text (including whitespace), attribute values and child order.
export function sameMetadataXml(a: Buffer, b: Buffer) {
  const key = (data: Buffer) => {
    const xml = data.toString('utf8');
    if (!/^\uFEFF?(?:<\?xml[^>]+>\s*)?<MetaDataObject\b/.test(xml) ||
        /<!|xml:space|\uFFFD/.test(xml)) return;
    return xml.replace(/\r\n/g, '\n').replace(/\n+$/, '')
      .replace(/(<[^<>]+>)\n[\t ]*(?=<)/g, (whole, tag: string, index: number, input: string) =>
        !tag.startsWith('</') && !tag.endsWith('/>') && input.startsWith('</', index + whole.length) ? whole : tag);
  };
  const left = key(a);
  return left !== undefined && left === key(b);
}

// Only the private, freshly exported comparison tree is adjusted. The workspace,
// approved file hashes and before-write checks keep their original bytes.
async function alignDesignerXml(dir: string, local: Manifest, mirror: string, remote: Manifest, signal?: AbortSignal) {
  await parallel(Object.entries(remote), async ([id, object]) => {
    const file = object.name + '.xml';
    const hash = local[id]?.files[file];
    if (!hash || !object.files[file] || hash === object.files[file]) return;
    signal?.throwIfAborted();
    const original = await checkedRead(dir, file, hash);
    const exported = await checkedRead(mirror, file, object.files[file]);
    if (original && exported && sameMetadataXml(original, exported)) {
      await fs.writeFile(await safe(mirror, file), original, { signal });
      object.files[file] = hash;
      object.hash = digest(JSON.stringify(object.files));
    }
  });
}
// Reloading an unchanged configuration still requires review of every source path.
function fullImport(state: State, pristine: boolean) {
  if (!pristine && state.changes.some(d => d.direction !== 'local'))
    throw new Error('Перед полной загрузкой согласуйте изменения в базе');
  const selected = compare(state.local, state.remote, state.base).map(d => ({
    ...d,
    paths: [...new Set([...d.paths, ...Object.keys(state.local[d.id]?.files ?? {})])],
  }));
  return { selected, structure: true };
}
export class Declined extends Error {
  constructor() {
    super('Операция отменена');
  }
}
export class ProjectStateService {
  state: State = { phase: 'unknown', local: {}, remote: {}, base: {}, changes: [], dirty: [] };
  private serial = 0;
  private event = 0;
  private working = false;
  private reading?: AbortController;
  private previousRead: Promise<unknown> = Promise.resolve();
  private remoteDir = '';
  private history: History = { base: {} };
  readonly storage: string;
  readonly log: string;
  readonly dir: string;
  private readonly historyPath: string;
  private readonly cachePath: string;
  private readonly pendingPath: string;
  constructor(
    readonly session: Session,
    private notify: () => void = () => {},
  ) {
    const { home, component, root, binding, provider } = session;
    this.dir = path.resolve(root, component.folder);
    this.storage = path.join(
      home,
      'state',
      digest(JSON.stringify([root, binding?.id, binding?.address, provider?.kind, component])),
    );
    this.log = path.join(this.storage, 'operations.jsonl');
    this.historyPath = path.join(this.storage, 'history.json');
    this.cachePath = path.join(this.storage, 'cache.json');
    this.pendingPath = path.join(this.storage, 'pending.json');
  }
  private set(next: Partial<State>) {
    this.state = { ...this.state, ...next, dirty: this.session.dirty() };
    this.notify();
  }
  get busy() {
    return this.working;
  }
  isPristine(state: State) {
    const { binding, component, provider } = this.session;
    return binding?.role === 'test' && binding.type === 'file' && !component.extension &&
      provider?.kind === 'designer' && !!state.probe && state.probe.pending !== null && !!binding.emptyRevision &&
      binding.emptyRevision === state.probe.revision;
  }
  ownsPending(probe: Probe) {
    return probe.pending === true && this.history.imported === probe.revision;
  }
  dirtyChanged() {
    this.set({});
  }
  sourcesChanged() {
    this.event++;
  }
  invalidate() {
    if (this.working) {
      this.set({});
      return;
    }
    this.serial++;
    this.reading?.abort();
    this.set({ phase: 'unknown', key: undefined });
  }
  private async validate() {
    const s = this.session;
    const expected = s.implicit ? undefined : s.project;
    if (!s.valid() || JSON.stringify(await openProject(s.root)) !== JSON.stringify(expected))
      throw new Error('Изменился проект или привязка. Откройте проект заново.');
    await safe(s.root, s.component.folder);
  }
  private async observe(
    signal: AbortSignal | undefined,
    rebuild = false,
    touched?: Set<string>,
  ): Promise<State> {
    const { component, provider, project, root } = this.session;
    await this.validate();
    const old = await readJson<History>(this.historyPath, { base: {} });
    if (!this.state.checked && old.checked) this.set({ checked: old.checked });
    const interrupted = !!(await readJson(this.pendingPath, null));
    const git = project.git ? await gitStatus(root, signal) : undefined;
    const local = await inspectTree(this.dir, signal, touched, this.state.local);
    let remote: Manifest = {};
    let probe: Probe | undefined;
    let cache: Cache | undefined;
    if (provider) {
      probe = await provider.probe(component, signal);
      const last = await readJson<Cache | undefined>(this.cachePath, undefined).catch(() => undefined);
      if (
        !rebuild &&
        !interrupted &&
        last?.revision === probe.revision &&
        (provider.kind !== 'designer' || last.aligned) &&
        /^tree-[0-9a-f-]+$/.test(last.folder) &&
        (await fs.stat(path.join(this.storage, last.folder, 'Configuration.xml')).catch(() => false))
      ) {
        cache = last;
        remote = last.manifest;
      } else {
        const folder = 'tree-' + randomUUID();
        const next = path.join(this.storage, folder);
        await fs.mkdir(this.storage, { recursive: true });
        try {
          await provider.export(component, next, probe, signal);
          remote = await inspectTree(next, signal);
          if (provider.kind === 'designer') await alignDesignerXml(this.dir, local, next, remote, signal);
          if (!remote.root?.files['Configuration.xml']) throw new Error('Выгрузка без Configuration.xml');
          if (
            provider.kind === 'native' &&
            (await provider.probe(component, signal)).revision !== probe.revision
          )
            throw new Error(stale);
          signal?.throwIfAborted();
          cache = { revision: probe.revision, manifest: remote, folder, aligned: true };
          await persist(this.cachePath, cache);
        } catch (e) {
          await fs.rm(next, { recursive: true, force: true, maxRetries: 3 });
          throw e;
        }
        // Old mirrors can be discarded. Confirmed files live separately by content hash.
        if (last && /^tree-[0-9a-f-]+$/.test(last.folder) && last.folder !== folder) {
          await fs
            .rm(path.join(this.storage, last.folder), { force: true, recursive: true, maxRetries: 3 })
            .catch(() => {});
        }
      }
    }
    signal?.throwIfAborted();
    await this.validate();
    const checked = Date.now();
    const base = provider ? confirmed(local, remote, old.base) : {};
    if (cache) {
      const mirror = path.join(this.storage, cache.folder);
      await fs.mkdir(path.join(this.storage, 'base'), { recursive: true });
      await parallel(Object.entries(base), async ([id, r]) => {
        if (!rebuild && old.base[id]?.hash === r.hash) return;
        if (remote[id]?.hash !== r.hash) return;
        for (const [file, hash] of Object.entries(r.files)) {
          signal?.throwIfAborted();
          const blob = path.join(this.storage, 'base', hash);
          await fs.copyFile(path.join(mirror, file), blob, fs.constants.COPYFILE_EXCL).catch((e) => {
            if (e.code !== 'EEXIST') throw e;
          });
        }
      });
      this.remoteDir = mirror;
    }
    const changes = provider ? compare(local, remote, base).filter((x) => x.direction !== 'equal') : [];
    const key = digest(
      JSON.stringify([this.storage, stamp(local), probe?.revision, stamp(base), git?.fingerprint]),
    );
    const branch = git?.branch === '(detached)' ? git.head : git?.branch;
    const branchChanged = !!git && old.branch !== undefined && old.branch !== branch;
    signal?.throwIfAborted();
    this.history = { ...old, base, checked, branch: old.branch ?? branch };
    await persist(this.historyPath, this.history);
    return {
      phase: 'ready',
      key,
      local,
      remote,
      base,
      probe,
      git,
      checked,
      changes,
      dirty: this.session.dirty(),
      branchChanged,
      interrupted,
    };
  }
  async refresh(signal?: AbortSignal, rebuild = false, touched?: Set<string>): Promise<State> {
    if (this.working) throw new Error('Дождитесь завершения операции');
    this.reading?.abort();
    this.reading = new AbortController();
    const id = ++this.serial;
    const combined = signal ? AbortSignal.any([signal, this.reading.signal]) : this.reading.signal;
    this.set({ phase: 'checking', key: undefined, error: undefined });
    try {
      const task = this.previousRead.then(() => {
        combined.throwIfAborted();
        return locked(this.session.home, this.storage, () => this.observe(combined, rebuild, touched));
      });
      this.previousRead = task.catch(() => {});
      const result = await task;
      combined.throwIfAborted();
      if (id !== this.serial) throw new Error(stale);
      this.set(result);
      return result;
    } catch (e) {
      if (id === this.serial) this.set({ phase: 'error', error: message(e), key: undefined });
      throw e;
    }
  }
  async sides(id: string, file: string) {
    const item = this.state.changes.find((x) => x.id === id);
    if (this.state.phase !== 'ready' || !item?.paths.includes(file)) throw new Error(stale);
    const { local, remote, base } = this.state;
    const hash = base[id]?.files[file];
    const original =
      hash && /^[0-9a-f]{64}$/.test(hash)
        ? await fs.readFile(path.join(this.storage, 'base', hash)).catch(() => undefined)
        : undefined;
    return {
      local: await checkedRead(this.dir, file, local[id]?.files[file]),
      remote: await checkedRead(this.remoteDir, file, remote[id]?.files[file]),
      base: original && contentHash(file, original) === hash ? original : undefined,
    };
  }
  async pendingDiff<T>(
    show: (
      changes: Difference[],
      read: (d: Difference, f: string) => Promise<{ main?: Buffer; applied?: Buffer }>,
      report?: string,
    ) => Promise<T>,
    signal?: AbortSignal,
  ) {
    const s = await this.refresh(signal);
    const { provider, component } = this.session;
    const probe = s.probe;
    if (!provider || !probe || probe.pending === null)
      throw new Error('Состояние применённой конфигурации неизвестно');
    if (!probe.pending || provider.kind === 'designer')
      return show([], async () => ({}), probe.pending ? probe.report : undefined);
    const mirror = this.remoteDir;
    return temporary(this.storage, async (dir) => {
      const applied = path.join(dir, 'applied');
      await provider.export(component, applied, probe, signal, true);
      const m = await inspectTree(applied, signal);
      if ((await provider.probe(component, signal)).revision !== probe.revision) throw new Error(stale);
      const changes = compare(s.remote, m, m).filter((x) => x.direction !== 'equal');
      return show(changes, async (d, f) => {
        if (this.state.key !== s.key || !changes.includes(d) || !d.paths.includes(f)) throw new Error(stale);
        return {
          applied: await checkedRead(applied, f, m[d.id]?.files[f]),
          main: await checkedRead(mirror, f, s.remote[d.id]?.files[f]),
        };
      });
    });
  }
  private async record(status: string, action: Operation, count: number) {
    await fs.mkdir(this.storage, { recursive: true });
    const event = {
      at: new Date().toISOString(),
      action,
      provider: this.session.provider?.kind,
      count,
      status,
    };
    await fs.appendFile(this.log, JSON.stringify(event) + '\n');
  }
  private async assertSame(state: State, signal?: AbortSignal) {
    const { project, root, dirty } = this.session;
    await this.validate();
    signal?.throwIfAborted();
    if (
      dirty().length ||
      (project.git && (await gitStatus(root, signal)).fingerprint !== state.git?.fingerprint) ||
      stamp(await inspectTree(this.dir, signal)) !== stamp(state.local)
    )
      throw new Error(stale);
    signal?.throwIfAborted();
  }
  async run(request: Request): Promise<string> {
    const { action, signal } = request;
    const { binding, provider, root, home } = this.session;
    if (!binding || !provider) throw new Error('Привяжите информационную базу');
    if (this.working) throw new Error('Операция уже выполняется');
    if (
      action !== 'check' &&
      ((binding.mode === 'read' && action !== 'export') ||
        (binding.mode === 'auto' && binding.role === 'production'))
    )
      throw new Error('Политика привязки запрещает запись');
    this.working = true;
    this.serial++;
    this.reading?.abort();
    this.set({ phase: 'checking', error: undefined, key: undefined });
    try {
      await this.previousRead;
      return await locked(home, 'project:' + root, () =>
        locked(home, binding.type + ':' + binding.address, () =>
          locked(home, this.storage, () => this.perform(request, binding, provider)),
        ),
      );
    } catch (e) {
      this.set({ phase: 'error', error: message(e), key: undefined });
      await this.record(
        e instanceof Declined ? 'cancelled' : signal?.aborted ? 'aborted' : 'failed',
        action,
        0,
      );
      throw e;
    } finally {
      this.working = false;
      this.notify();
    }
  }
  private async perform(req: Request, b: Binding, p: Provider) {
    const { action, ids, signal } = req;
    const { approve, component, guard } = this.session;
    const prompt: Approval = {
      action,
      binding: b,
      component,
      names: [],
      files: 0,
      provider: p.kind,
      branchChanged: false,
      pending: null,
      conflict: false,
    };
    let feedback = '';
    let expected: Manifest | undefined;
    let previous: State | undefined;
    if (action === 'recover') {
      await this.validate();
      if (!p.recover || b.role === 'production') throw new Error('Восстановление недоступно');
      if (!(await approve(prompt))) throw new Declined();
      await this.validate();
      signal?.throwIfAborted();
      await p.recover();
    } else {
      const s = (previous = await this.observe(signal));
      if (req.expected && req.expected !== s.key) throw new Error(stale);
      req.validateWrite?.(s);
      if (action === 'check') {
        feedback = await p.check(component, signal);
      } else {
        if (s.dirty.length) throw new Error('Сохраните или отмените несохранённые правки');
        if (s.git?.conflicts) throw new Error('Разрешите конфликты Git');
        const probe = s.probe!;
        prompt.pending = probe.pending;
        prompt.branchChanged = !!s.branchChanged;
        let confirm =
          b.mode !== 'auto' || !req.auto || b.role === 'production' || s.branchChanged || s.interrupted;
        if (action === 'update') {
          if (probe.pending !== true)
            throw new Error(
              probe.pending === null
                ? 'Не удалось определить необходимость обновления БД'
                : 'Конфигурация БД уже применена',
            );
          if (s.changes.some((x) => x.direction === 'conflict'))
            throw new Error('Сначала разрешите конфликты');
          confirm ||= this.history.imported !== probe.revision || !!s.changes.length;
        } else {
          const push = action === 'import';
          const plan = push && req.fullReload
            ? fullImport(s, this.isPristine(s))
            : selectChanges(s.local, s.remote, s.base, push ? 'local' : 'incoming', ids, req.resolve);
          prompt.names = plan.selected.map((x) => x.name);
          prompt.files = plan.selected.reduce((n, d) => n + d.paths.length, 0);
          prompt.conflict = plan.selected.some((x) => x.direction === 'conflict');
          confirm ||=
            s.changes.some((x) => x.direction === 'conflict') ||
            plan.structure ||
            (push && (probe.pending === null || (probe.pending && this.history.imported !== probe.revision)));
          const src = push ? s.local : s.remote;
          expected = { ...(push ? s.remote : s.local) };
          for (const { id, paths } of plan.selected) {
            if (src[id]) expected[id] = src[id];
            else delete expected[id];
            for (const file of paths) guard(await safe(this.dir, file));
          }
          if (!expected.root?.files['Configuration.xml'])
            throw new Error('Нельзя удалить корневую конфигурацию');
        }
        if (confirm && !(await approve(prompt))) throw new Declined();
        const before = async () => {
          const event = this.event;
          await this.assertSame(s, signal);
          if (
            (action !== 'import' || p.kind !== 'native') &&
            (await p.probe(component, signal)).revision !== probe.revision
          )
            throw new Error(stale);
          signal?.throwIfAborted();
          if (this.event !== event || this.session.dirty().length || !this.session.valid())
            throw new Error(stale);
          req.validateWrite?.(s);
          await persist(this.pendingPath, { action, key: s.key, at: Date.now() });
          await this.record('started', action, prompt.names.length);
          this.set({ phase: 'writing' });
          // The chat can be cancelled while the journal is being flushed.
          try {
            req.validateWrite?.(s);
          } catch (err) {
            if (!s.interrupted) await fs.rm(this.pendingPath, { force: true });
            throw err;
          }
        };
        if (action === 'export') {
          await publish(
            this.dir,
            this.remoteDir,
            path.join(this.storage, 'backups', randomUUID()),
            s.local,
            expected!,
            guard,
            before,
            signal,
          );
        } else if (action === 'import') {
          await temporary(this.storage, async (dir) => {
            const merged = path.join(dir, 'merged');
            await materialize(
              merged,
              expected!,
              (id) => (s.local[id]?.hash === expected![id].hash ? this.dir : this.remoteDir),
              signal,
            );
            if (stamp(await inspectTree(merged, signal)) !== stamp(expected!)) throw new Error(stale);
            await p.import(component, merged, probe, before, signal);
          });
        } else {
          await before();
          await p.update(component, signal);
        }
      }
    }
    const observedEvent = this.event;
    const next = await this.observe(undefined, action !== 'check');
    if (this.event !== observedEvent && stamp(await inspectTree(this.dir)) !== stamp(next.local))
      throw new Error(stale);
    if (expected && stamp(action === 'export' ? next.local : next.remote) !== stamp(expected))
      throw new Error('Результат записи отличается от ожидаемого. Требуется ручная сверка.');
    if (action === 'update' && next.probe?.pending !== false)
      throw new Error('Не удалось подтвердить применение конфигурации БД');
    if (action === 'import' && previous?.probe?.applied !== next.probe?.applied)
      throw new Error('Применённая конфигурация изменилась во время записи');
    if (action !== 'check') {
      this.history.branch = next.git?.branch === '(detached)' ? next.git.head : next.git?.branch;
      if (action === 'import')
        this.history.imported =
          previous?.probe?.pending !== false && this.history.imported !== previous?.probe?.revision &&
          !(previous && this.isPristine(previous))
            ? undefined
            : next.probe?.revision;
      if (action === 'update' || action === 'recover') delete this.history.imported;
      await persist(this.historyPath, this.history);
      await fs.rm(this.pendingPath, { force: true });
      next.branchChanged = false;
      next.interrupted = false;
    }
    this.set(next);
    await this.record('verified', action, prompt.names.length);
    return (
      feedback ||
      titleOf(component) + '. Операция проверена. Объектов обработано ' + prompt.names.length + '.'
    );
  }
}
