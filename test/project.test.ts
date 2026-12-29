import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Unwrapper } from '../src/unwrapper/engine';
import {
  Binding,
  Component,
  compare,
  inspectTree,
  parseProject,
  persist,
  planPath,
  Project,
  selectChanges,
  stamp,
} from '../src/project/model';
import { Designer, Native, pendingFromReport, Provider } from '../src/project/providers';
import { Declined, ProjectStateService, Session, sameMetadataXml } from '../src/project/service';
import { createProjectTools } from '../src/project/tools';
import { locked, publish } from '../src/project/storage';
import { databaseIdentity, projectInfobases } from '../src/project/infobases';
import { updateInfobase } from '../src/project/updateInfobase';
import { runEnterprise } from '../src/project/enterprise';

const c: Component = { folder: 'src/cf', format: '2.21' };
const project: Project = { version: 1, name: 'KentFixture', components: [c], git: false };
const moduleFile = 'CommonModules/KentModule1/Ext/Module.bsl';
const other = 'CommonModules/KentModule2/Ext/Module.bsl';
const binding: Binding = {
  type: 'file',
  address: 'private-address',
  label: 'private-label',
  user: 'private-user',
  role: 'dev',
  mode: 'strict',
  provider: 'native',
  id: 'test',
};
let temp: string, root: string, remote: string, local: string, session: Session, service: ProjectStateService;
let approval = true,
  dirty: string[],
  pending = false;
const approve = vi.fn(async () => approval);
async function write(dir: string, file: string, text: string) {
  await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
  await fs.writeFile(path.join(dir, file), text);
}
const read = (dir: string, file = moduleFile) => fs.readFile(path.join(dir, file), 'utf8');
const mock: Provider = {
  kind: 'native',
  extensions: async () => [],
  probe: async () => ({ revision: stamp(await inspectTree(remote)) + pending, pending }),
  export: async (_c, dir) => fs.cp(remote, dir, { recursive: true }),
  import: async (_c, dir, _p, before) => {
    await before();
    await fs.cp(dir, remote, { recursive: true, force: true });
    pending = true;
  },
  update: async () => {
    pending = false;
  },
  check: async () => 'checked',
};
beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-project-'));
  root = path.join(temp, 'root');
  local = path.join(root, c.folder);
  remote = path.join(temp, 'remote');
  await persist(path.join(root, planPath), project);
  await write(remote, 'Configuration.xml', '<Configuration/>');
  for (const [i, m] of [moduleFile, other].entries()) {
    await write(remote, m, 'original\n');
    await write(
      remote,
      m.split('/Ext/')[0] + '.xml',
      '<CommonModule uuid="bc7277fd-01d7-4c18-8ef4-f19cd87e55c' + i + '"/>',
    );
  }
  approval = true;
  dirty = [];
  pending = false;
  approve.mockReset().mockImplementation(async () => approval);
  session = {
    home: path.join(temp, 'storage'),
    project,
    component: c,
    root,
    binding: { ...binding },
    approve,
    provider: { ...mock },
    dirty: () => dirty,
    guard: () => {},
    valid: () => true,
  };
  service = new ProjectStateService(session);
});
afterEach(async () => {
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 });
});
const pull = () => service.run({ action: 'export' });
describe('Проекты Кента', () => {
  it('принимает отступы Конфигуратора, сохраняя значимые различия XML', () => {
    const xml = (inner: string) => Buffer.from('<MetaDataObject>' + inner + '</MetaDataObject>');
    expect(sameMetadataXml(xml('<Name>A</Name><Empty/>'), xml('\n\t<Name>A</Name>\r\n\t<Empty/>\n'))).toBe(true);
    for (const leaf of [' B', 'A ', '\n\t', ' '])
      expect(sameMetadataXml(xml('<Name>' + leaf + '</Name>'), xml('<Name></Name>'))).toBe(false);
    expect(sameMetadataXml(xml('<A/><B/>'), xml('<B/><A/>'))).toBe(false);
    expect(sameMetadataXml(xml('<A x="1"/>'), xml('<A x="2"/>'))).toBe(false);
    expect(sameMetadataXml(xml('<![CDATA[<A/>\n<B/>]]>'), xml('<![CDATA[<A/><B/>]]>'))).toBe(false);
  });
  it('проверяет структуру и границы каталогов', () => {
    for (const folder of [
      '../src',
      '/x',
      'X:/foo',
      'x//y',
      'x/.git',
      '.kent/project.json',
      'a/CON',
      'x/../a',
      'a.',
    ]) {
      expect(() => parseProject(JSON.stringify({ ...project, components: [{ ...c, folder }] }))).toThrow();
    }
    expect(() =>
      parseProject(
        JSON.stringify({ ...project, components: [c, { ...c, folder: 'src', extension: 'Ext' }] }),
      ),
    ).toThrow();
  });
  it('различает состояние файлов, основной и применённой конфигурации', async () => {
    expect((await service.refresh()).changes).toHaveLength(3);
    await pull();
    expect(service.state.changes).toHaveLength(0);
    await write(local, moduleFile, 'original\r\n');
    expect((await service.refresh()).changes).toEqual([]);
    await write(local, moduleFile, 'local');
    await write(remote, other, 'incoming');
    const s = await service.refresh();
    expect(s.changes.map((d) => d.direction)).toEqual(['local', 'incoming']);
    await service.run({ action: 'import', ids: [s.changes[0].id] });
    expect(await read(remote)).toBe('local');
    expect(await read(remote, other)).toBe('incoming');
    expect(service.state.probe?.pending).toBe(true);
    await pull();
    expect(await read(local, other)).toBe('incoming');
    await service.run({ action: 'update' });
    expect(service.state.probe?.pending).toBe(false);
  });
  it('сохраняет общую версию при перезапуске и останавливает конфликт', async () => {
    await pull();
    await write(local, moduleFile, 'a');
    await write(remote, moduleFile, 'b');
    service = new ProjectStateService(session);
    const s = await service.refresh();
    const d = s.changes[0];
    expect(d.direction).toBe('conflict');
    expect((await service.sides(d.id, moduleFile)).base?.toString()).toBe('original\n');
    await expect(service.run({ action: 'import', ids: [d.id] })).rejects.toThrow(/конфликт/);
    expect(await read(remote)).toBe('b');
    await service.run({ action: 'export', ids: [d.id], resolve: true });
    expect(await read(local)).toBe('b');
  });
  it('связывает переименование по UUID, блокирует частичное удаление', async () => {
    const base = await inspectTree(remote);
    const id = Object.keys(base).find((k) => base[k].name.endsWith('1'))!;
    const changed = { ...base, [id]: { ...base[id], hash: 'x', name: 'CommonModules/Renamed' } };
    expect(compare(changed, base, base).filter((x) => x.direction !== 'equal')).toHaveLength(1);
    expect(() =>
      selectChanges({ ...changed, root: { ...base.root, hash: 'y' } }, base, base, 'local', [id]),
    ).toThrow(/состав/);
  });
  it('не перезаписывает изменённый файл после подтверждения', async () => {
    await pull();
    await write(local, moduleFile, 'local');
    approve.mockImplementationOnce(async () => {
      await write(local, moduleFile, 'other');
      return true;
    });
    await expect(service.run({ action: 'import' })).rejects.toThrow(/изменилось/);
    expect(await read(remote)).toBe('original\n');
  });
  it('блокирует запись при несохранённом тексте, запрете и отмене', async () => {
    dirty = ['a'];
    await expect(pull()).rejects.toThrow(/несохран/);
    dirty = [];
    approval = false;
    await expect(pull()).rejects.toBeInstanceOf(Declined);
    session.binding!.mode = 'read';
    await expect(service.run({ action: 'import' })).rejects.toThrow(/запрещает/);
    expect(await service.run({ action: 'check' })).toBe('checked');
    session.binding!.mode = 'auto';
    session.binding!.role = 'production';
    await expect(pull()).rejects.toThrow(/запрещает/);
    expect(await inspectTree(local)).toEqual({});
  });
  it('перестраивает кэш по запросу и снимает статус после ошибки', async () => {
    const spy = vi.spyOn(session.provider!, 'export');
    await service.refresh();
    await service.refresh();
    expect(spy).toHaveBeenCalledTimes(1);
    await service.refresh(undefined, true);
    expect(spy).toHaveBeenCalledTimes(2);
    const previous = service.state.checked;
    session.provider!.probe = async () => {
      throw new Error('busy');
    };
    await expect(service.refresh()).rejects.toThrow(/busy/);
    expect(service.state).toMatchObject({ phase: 'error', checked: previous, key: undefined });
  });
  it('возвращает предыдущие файлы после ошибки в середине публикации', async () => {
    await pull();
    await write(remote, moduleFile, 'new');
    await write(remote, other, 'new');
    let count = 0;
    await expect(
      publish(
        local,
        remote,
        path.join(temp, 'back'),
        await inspectTree(local),
        await inspectTree(remote),
        () => {
          if (++count === 4) throw new Error('blocked');
        },
        async () => {},
      ),
    ).rejects.toThrow('blocked');
    expect(await read(local)).toBe('original\n');
    expect(await read(local, other)).toBe('original\n');
  });
  it('разделяет разрешения чата и базы, скрывает реквизиты, отклоняет устаревшие запросы', async () => {
    const tools = createProjectTools((x) => (x === root ? service : undefined));
    const call = (name: string, args = {}) =>
      tools
        .find((t) => t.definition.name === name)!
        .execute(args, { workspaceRoot: root, autoApprove: true });
    const info = await call('project_info');
    expect(info.content).not.toContain('private-');
    const s = JSON.parse((await call('project_status')).content);
    const args = { revision: s.revision, ids: s.changes.map((x: { id: string }) => x.id) };
    expect((await call('ib_export', { ...args, address: 'x' })).status).toBe('error');
    expect((await call('ib_export', args)).status).toBe('ok');
    expect(approve).toHaveBeenCalledTimes(1);
    expect((await call('ib_import', args)).status).toBe('error');
    await write(local, moduleFile, 'edit');
    const status = JSON.parse((await call('project_status')).content);
    const id = status.changes[0].id;
    expect(JSON.parse((await call('project_diff', { id, file: moduleFile })).content)).toMatchObject({
      local: 'edit',
      database: 'original\n',
    });
    session.binding!.mode = 'auto';
    expect((await call('ib_import', { revision: status.revision, ids: [id] })).status).toBe('ok');
    expect(approve).toHaveBeenCalledTimes(1);
  });
  it('не допускает двух операций с одной базой', async () => {
    await locked(session.home, 'same', async () => {
      await expect(locked(session.home, 'SAME', async () => 42)).rejects.toThrow(/процесс/);
    });
  });
  it('отбрасывает результат старой сверки и учитывает изменения при повторном чтении', async () => {
    await pull();
    let resume!: () => void, ready!: () => void;
    const started = new Promise<void>((r) => {
      ready = r;
    });
    const gate = new Promise<void>((r) => {
      resume = r;
    });
    vi.spyOn(session.provider!, 'probe').mockImplementationOnce(async (c) => {
      ready();
      await gate;
      return mock.probe(c);
    });
    const first = service.refresh().catch((e) => e);
    await started;
    await write(local, moduleFile, 'latest');
    const second = service.refresh();
    resume();
    expect((await first).name).toBe('AbortError');
    expect((await second).changes[0].direction).toBe('local');
    expect(service.state.phase).toBe('ready');
  });
  it('проверяет изменённый объект вместе с модулями при частичной сверке', async () => {
    await pull();
    await write(local, moduleFile, 'latest');
    const s = await service.refresh(undefined, false, new Set(['CommonModules/KentModule1']));
    expect(stamp(s.local)).toBe(stamp(await inspectTree(local)));
    expect(s.changes[0].paths).toEqual([moduleFile]);
  });
  it('распознаёт замену UUID в прежнем пути как конфликт', async () => {
    await pull();
    await write(
      local,
      'CommonModules/KentModule1.xml',
      '<CommonModule uuid="221177fd-01d7-4c18-8ef4-f19cd87e55c0"/>',
    );
    const s = await service.refresh();
    expect(s.changes.map((x) => x.direction)).toEqual(['conflict', 'conflict']);
    await expect(service.run({ action: 'import' })).rejects.toThrow(/выбранных/);
  });
  it('при несовпадении контрольного чтения оставляет отметку о незавершённой операции', async () => {
    await pull();
    await write(local, moduleFile, 'edit');
    session.provider!.import = async (_c, _dir, _p, before) => {
      await before();
    };
    await expect(service.run({ action: 'import' })).rejects.toThrow(/отличается/);
    const next = new ProjectStateService(session);
    expect((await next.refresh()).interrupted).toBe(true);
    expect(next.state.changes[0].direction).toBe('local');
  });
  it('не перезаписывает защищённый файл и не позволяет задавать базу из чата', async () => {
    session.guard = (file) => {
      if (file.endsWith('Module.bsl')) throw new Error('read-only');
    };
    await expect(pull()).rejects.toThrow('read-only');
    expect(await inspectTree(local)).toEqual({});
    const tools = createProjectTools(() => service);
    expect(
      (
        await tools
          .find((t) => t.definition.name === 'project_info')!
          .execute({ address: 'X' }, { workspaceRoot: root })
      ).status,
    ).toBe('error');
  });
  it('при смене ветки требует подтверждения даже в автоматически разрешённой базе', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true });
    git('init', '--quiet', '-b', 'feature');
    session.project = { ...project, git: true };
    await persist(path.join(root, planPath), session.project);
    await pull();
    git('symbolic-ref', 'HEAD', 'refs/heads/new');
    session.binding!.mode = 'auto';
    approval = false;
    await write(local, moduleFile, 'next');
    await expect(service.run({ action: 'import', auto: true })).rejects.toBeInstanceOf(Declined);
    expect(await read(remote)).toBe('original\n');
  });
  it('не принимает незнакомый отчёт сравнения за равенство', () => {
    const legend = '***- a\n-->- b\n<--- c\n^- d\n';
    expect(pendingFromReport(legend)).toBe(false);
    expect(pendingFromReport(legend + '- ***X')).toBe(true);
    expect(pendingFromReport('')).toBeNull();
  });
});

const live = process.env.KENT_TEST_FIXTURE;
  it.skipIf(!live)('интеграция создания новой базы с загрузкой XML и проверкой через Конфигуратор', async () => {
    if (!live || !/^test-[a-f0-9]{32}$/.test(live)) throw new Error('Используйте test/verify-infobase.ps1');
    const lab = path.resolve('builds/lab', live);
    const platformVersion = (await fs.readFile(path.join(lab, 'fixture.txt'), 'utf8')).trim();
    const home = path.join(temp, 'Тест Кента');
    const empty = await projectInfobases(home, () => [], async () => {}).create(root, {
      infobaseName: 'Пустая', platformVersion, loadConfiguration: false,
    }, async () => true);
    const blank = new Designer(empty!, temp, async () => undefined);
    const blankDump = path.join(temp, 'blank');
    await blank.export(c, blankDump, await blank.probe(c));
    expect(await read(blankDump, 'Configuration.xml')).not.toContain('KentModule1');
    await fs.cp(path.join(lab, 'xml'), local, { recursive: true });
    const saved: Binding[] = [];
    const bases = projectInfobases(home, () => saved, async (_, b) => { saved.push(b); });
    const options = { infobaseName: 'Проверка', platformVersion, loadConfiguration: true };
    const created = await bases.create(root, options, approve);
    expect(saved).toEqual([created]);
    expect(created).toMatchObject({ type: 'file', role: 'test', mode: 'strict' });
    const designer = new Designer(created!, temp, async () => undefined);
    const probe = await designer.probe(c);
    expect(probe.pending).toBe(false);
    const dump = path.join(temp, 'verified');
    await designer.export(c, dump, probe);
    for (const file of [moduleFile, other]) expect(await read(dump, file)).toBe(await read(local, file));
    await expect(bases.create(root, options, approve)).rejects.toThrow('уже привязана');
    expect(approve).toHaveBeenCalledOnce();
    const synced = new ProjectStateService({ ...session, binding: created, provider: designer, home });
    const initial = await synced.refresh();
    expect(initial.changes).toEqual([]);
    const modified = (await read(local)).replace('Возврат 42;', 'Возврат 128;');
    expect(modified).toContain('Возврат 128;');
    await write(local, moduleFile, modified);
    const originalDb = databaseIdentity(created!);
    await updateInfobase(synced, { fullReload: false, permitted: () => databaseIdentity(created!) === originalDb });
    const after = await designer.probe(c);
    expect(after.pending).toBe(false);
    const recheck = path.join(temp, 'recheck');
    await designer.export(c, recheck, after);
    expect(await read(recheck)).toBe(modified);
    const firstLoad = new ProjectStateService({ ...session, binding: empty, provider: blank, home });
    const emptyDb = databaseIdentity(empty!);
    await updateInfobase(firstLoad, { fullReload: false, permitted: () => databaseIdentity(empty!) === emptyDb });
    const populated = await blank.probe(c);
    expect(populated.pending).toBe(false);
    await blank.export(c, path.join(temp, 'populated'), populated);
    expect(await read(path.join(temp, 'populated'))).toBe(modified);
    // A second XML stand must not need a successful probe of the first database.
    const next = modified.replace('Возврат 128;', 'Возврат 256;');
    await write(local, moduleFile, next);
    const second = await bases.create(root, { ...options, infobaseName: 'Второй стенд' }, approve);
    const copy = await bases.create(root, { ...options, infobaseName: 'Копия тестовой ИБ',
      copyFromId: created!.id, loadConfiguration: false }, approve);
    const updatedCopy = await bases.create(root, { ...options, infobaseName: 'Копия с новым XML',
      copyFromId: created!.id }, approve);
    expect(saved).toEqual([created, second, copy, updatedCopy]);
    expect(new Set(saved.map(databaseIdentity)).size).toBe(4);
    expect(copy?.emptyRevision).toBeUndefined();
    for (const [index, db] of saved.entries()) {
      const base = new Designer(db, temp, async () => undefined);
      const dest = path.join(temp, 'verified-' + index);
      const result = await base.probe(c);
      expect(result.pending).toBe(false);
      await base.export(c, dest, result);
      expect(await read(dest)).toBe(db === second || db === updatedCopy ? next : modified);
    }
    if (process.env.KENT_TEST_ENTERPRISE === '1') {
      const pid = await runEnterprise(created!, undefined, undefined, true);
      try {
        expect(pid).toBeGreaterThan(0);
        process.kill(pid, 0);
      } finally {
        process.kill(pid);
      }
    }
  }, 180_000);
it.skipIf(!live)(
  'интеграция с одноразовой ИБ из builds/lab',
  async () => {
    if (!live || !/^test-[a-f0-9]{32}$/.test(live)) throw new Error('Используйте test/verify-infobase.ps1');
    const address = path.resolve('builds/lab', live, 'base');
    const version = (await fs.readFile(path.join(address, '..', 'fixture.txt'), 'utf8')).trim();
    if (!['8.3.27.2342', '8.3.24.1819', '8.5.1.1529'].includes(version)) throw new Error('Неизвестный стенд');
    const b: Binding = {
      ...binding,
      user: undefined,
      address,
      exe: path.join('C:/Program Files/1cv8', version, 'bin', '1cv8.exe'),
    };
    const cli = new Unwrapper(() =>
      path.resolve(process.env.KENT_TEST_ENGINE || 'builds/native-target/debug/cf-unwrapper.exe'),
    );
    const designer = new Designer(b, temp, async () => undefined);
    const native = new Native(cli, b, temp, designer);
    session.provider = native;
    session.binding = b;
    service = new ProjectStateService(session);
    if (version === '8.3.27.2342') {
      expect(await native.extensions()).toContain('KentExt');
      const ext = { ...c, extension: 'KentExt' };
      await native.export(ext, path.join(temp, 'ext'), await native.probe(ext));
      expect(await designer.extensions()).toContain('KentExt');
      const extProbe = await designer.probe(ext);
      expect(extProbe.pending).toBe(false);
      await designer.export(ext, path.join(temp, 'designer-ext'), extProbe);
      const comp: Component = { ...ext, folder: 'src/cfe/KentExt', format: '2.20' };
      const extProject = { ...project, components: [comp] };
      await persist(path.join(root, planPath), extProject);
      const extService = new ProjectStateService({
        ...session,
        component: comp,
        project: extProject,
        provider: designer,
      });
      await extService.run({ action: 'export' });
      const xml = await read(extService.dir, 'Configuration.xml');
      expect(xml).toContain('<Comment/>');
      await write(
        extService.dir,
        'Configuration.xml',
        xml.replace('<Comment/>', '<Comment>TestKent</Comment>'),
      );
      await extService.run({ action: 'import' });
      expect((await native.probe(ext)).pending).toBe(true);
      await extService.run({ action: 'update' });
      const applied = await native.probe(ext);
      expect(applied.pending).toBe(false);
      await native.export(ext, path.join(temp, 'applied-ext'), applied);
      expect(await read(path.join(temp, 'applied-ext'), 'Configuration.xml')).toContain(
        '<Comment>TestKent</Comment>',
      );
      await persist(path.join(root, planPath), project);
    }
    await pull();
    const text = await read(local);
    expect(text).toContain('ТестКента');
    const target = text.includes('Возврат 77;') ? 'Возврат 78;' : 'Возврат 77;';
    const modified = text.replace(/Возврат \d+;/, target);
    expect(modified).not.toBe(text);
    await write(local, moduleFile, modified);
    const s = await service.refresh();
    expect(s.changes).toHaveLength(1);
    await service.run({ action: 'import', expected: s.key });
    expect(service.state.probe?.pending).toBe(true);
    expect(service.state.changes).toHaveLength(0);
    await service.pendingDiff(async (items, read) => {
      expect(items).toHaveLength(1);
      const sides = await read(items[0], moduleFile);
      expect(sides.applied?.toString()).toBe(text);
      expect(sides.main?.toString()).toBe(modified);
    });
    await service.run({ action: 'check' });
    await service.run({ action: 'update' });
    expect(service.state.probe?.pending).toBe(false);
    const d = await designer.probe(c);
    expect(d.pending).toBe(false);
    const dir = path.join(temp, 'designer');
    await designer.export(c, dir, d);
    expect(await read(dir)).toContain(target);
    // Exercise the same service through the independent XML provider as well.
    session.provider = designer;
    session.component = { ...c, folder: 'designer' };
    session.project = { ...project, components: [session.component] };
    await persist(path.join(root, planPath), session.project);
    service = new ProjectStateService(session);
    await pull();
    const fromDesigner = await read(service.dir);
    const replacement = fromDesigner.includes('Возврат 91;') ? 'Возврат 92;' : 'Возврат 91;';
    await write(service.dir, moduleFile, fromDesigner.replace(/Возврат \d+;/, replacement));
    await service.run({ action: 'import' });
    expect(service.state.probe?.pending).toBe(true);
    await service.run({ action: 'update' });
    expect(service.state.probe?.pending).toBe(false);
    const nativeDir = path.join(temp, 'proof');
    await native.export(c, nativeDir, await native.probe(c));
    expect(await read(nativeDir)).toContain(replacement);
  },
  300000,
);
