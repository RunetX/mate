import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AiMarkersManager } from '../src/analysis/aiMarkersManager';
import { SkillRegistry } from '../src/skills/skillRegistry';
import { edtMarkers } from '../src/tools/edtMarkers';
import { edtSkills } from '../src/tools/edtSkills';

const publish = vi.hoisted(() => vi.fn());
vi.mock('vscode', () => ({
  workspace: { textDocuments: [] },
  Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath }) },
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
  Diagnostic: class {},
  Range: class {},
  languages: { createDiagnosticCollection: () => ({ set: publish, delete: vi.fn(), dispose: vi.fn() }) },
}));

let temp: string, root: string, manager: AiMarkersManager;
const marker = { type: 'ai_marker', path: 'A.bsl', marker_line: 2, marker_highlighted_text: 'target',
  message: 'Notice', severity: 'warning' };
const call = (name: string, args: Record<string, unknown>) =>
  edtMarkers(name, { project_name: 'Demo', ...args }, { workspaceRoot: root }, manager, 'Demo');
const set = (...markers: unknown[]) => call('SetMarkers', { markers });
const get = async () => JSON.parse((await call('GetMarkers', { marker_type: 'ai_marker' })).content);

beforeEach(async () => {
  publish.mockReset();
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-edt-markers-'));
  root = path.join(temp, 'Demo');
  await fs.mkdir(root);
  for (const file of ['A.bsl', 'B.bsl']) await fs.writeFile(path.join(root, file), 'First\r\n// target\r\n');
  manager = new AiMarkersManager();
});

afterEach(async () => {
  manager.dispose();
  await fs.rm(temp, { recursive: true, force: true });
});

it('keeps a marker id local to the requested file and refuses bulk deletion', async () => {
  await set(marker, { ...marker, path: 'B.bsl' });
  const before = await get();
  const id = before.markers[0].id;
  expect(before.markers[0]).toMatchObject({ start_line: 2, location: 'Line 2 [4:10]' });
  for (const args of [{ id }, { path: 'A.bsl' }, { path: 'B.bsl', id }, { path: 'A.bsl', id: [id] }]) {
    await expect(call('DeleteMarkers', args)).rejects.toThrow();
  }
  expect(await get()).toEqual(before);
  await call('DeleteMarkers', { path: 'A.bsl', id });
  expect((await get()).markers).toEqual(before.markers.slice(1));
});

it('does not expose markers or search context outside the project, including hard links', async () => {
  const secret = path.join(temp, 'private.bsl');
  await fs.writeFile(secret, 'first\nPRIVATE_CONTENT\n');
  await fs.link(secret, path.join(root, 'link.bsl'));
  manager.addMarkers(secret, 'private.bsl', [{ message: 'PRIVATE_CONTENT', line: 1, severity: 'error' }]);
  for (const file of [secret, '../private.bsl', 'link.bsl', '.kent/private.bsl']) {
    await expect(set({ ...marker, path: file })).rejects.toThrow(/^Completed with errors:(?![\s\S]*PRIVATE_CONTENT)/);
  }
  expect((await get()).markers).toEqual([]);
  expect(manager.getMarkers()).toHaveLength(1);
});

it('rejects a batch with an oversized source or more than 32 markers before publishing', async () => {
  await fs.truncate(path.join(root, 'B.bsl'), 8 * 1024 * 1024 + 1);
  await expect(set(marker, { ...marker, path: 'B.bsl' })).rejects.toThrow('8 МБ');
  await expect(set(...Array.from({ length: 33 }, (_, index) => ({ ...marker, message: String(index) }))))
    .rejects.toThrow('лимит маркеров');
  expect(manager.getMarkers()).toEqual([]);
  expect(publish).not.toHaveBeenCalled();
});

it('rolls back both updates and new records when a later diagnostic fails', async () => {
  await set(marker);
  const before = await get();
  publish.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw Error('Diagnostic failure'); });
  await expect(set({ ...marker, severity: 'error' }, { ...marker, path: 'B.bsl' })).rejects.toThrow('Diagnostic failure');
  expect(await get()).toEqual(before);
  expect(manager.getMarkers()).toHaveLength(1);
});

it('reads only the registered project skill and rechecks size and links at use time', async () => {
  const file = path.join(root, '.workmate/skills/trace/SKILL.md');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '---\nname: Trace\n---\nTest.\n');
  const skills = await new SkillRegistry('media/skills', path.join(temp, 'EmptyBuiltin')).listEdtSkills(root);
  const read = (args = {}) => edtSkills(skills, { action: 'read', skill_id: 'trace', ...args }, root);
  expect(JSON.parse((await read()).content).content).toBe(await fs.readFile(file, 'utf8'));
  await expect(read({ skill_id: '../private' })).rejects.toThrow();
  await expect(read({ tool_id: '../private' })).rejects.toThrow();
  await expect(read({ action: 'reset' })).rejects.toThrow();
  await fs.truncate(file, 512 * 1024 + 1);
  await expect(read()).rejects.toThrow('512 КБ');
  await fs.unlink(file);
  const secret = path.join(temp, 'private.md');
  await fs.writeFile(secret, 'PRIVATE_CONTENT');
  await fs.link(secret, file);
  await expect(read()).rejects.toThrow('без ссылок');
});
