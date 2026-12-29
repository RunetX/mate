import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ToolCall, ToolContent } from '../../src/api/types';
import { compareValues, differences, type Wire } from './edtWire';

export interface Probe {
  id: string;
  name: string;
  args: Record<string, unknown>;
  result: ToolContent;
  saved?: string;
  disk?: { name: string; exists: boolean; content?: string };
}
export interface Batch {
  group: string;
  rows: Probe[];
  executed: string[];
  confirmations: string[];
  post: Wire;
  continuation?: Wire;
}

export const moduleFile = 'src/CommonModules/Trace/Module.bsl';
export const moduleText = 'Процедура Тест()\n// NPL-754 TRACE_BSL_2f19\nКонецПроцедуры\n';

export async function fixture(root: string, group: string) {
  const file = path.join(root, moduleFile);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, moduleText);
  await fs.writeFile(path.join(root, '.project'), '<projectDescription><name>Demo</name></projectDescription>');
  for (const rel of await fs.readdir(root, { recursive: true })) await fs.utimes(path.join(root, rel), 1767225600, 1767225600);
  if (group === 'archive') await fs.mkdir(path.join(root, 'zip-test'));
  if (group === 'markers') {
    const skill = path.join(root, '.workmate/skills/trace');
    await fs.mkdir(skill, { recursive: true });
    await fs.writeFile(path.join(skill, 'SKILL.md'), '---\nname: Trace\ndescription: Read the BSL module\n---\nInspect Trace.\n');
  }
  if (group === 'zip') {
    // Same ZIP_STORED entry and timestamp as FileProbe.zipCases.
    await fs.writeFile(path.join(root, 'sample.zip'), Buffer.from(
      'UEsDBAoAAAgAAAAYIVyGphA2BQAAAAUAAAAIAAkAZGVtby50eHRVVAUAAQC5VWloZWxsb1BLAQIKAAoAAAgAAAAYIVyGphA2BQAAAAUAAAAIAAkAAAAAAAAAAAAAAAAAAABkZW1vLnR4dFVUBQABALlVaVBLBQYAAAAAAQABAD8AAAA0AAAAAAA=',
      'base64'));
  }
  if (group === 'git') {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    const run = (args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true,
      env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, '..', 'empty.gitconfig') } });
    run(['init', '--template=', '-b', 'main']);
    run(['config', 'user.name', 'Demo Author']);
    run(['config', 'user.email', 'demo@example.invalid']);
    run(['-c', 'core.autocrlf=false', 'add', '--', moduleFile]);
  }
  const selection = { isEmpty: false, active: { line: 1, character: 10 } };
  return {
    document: { uri: { scheme: 'file', fsPath: file }, isDirty: false, getText: (range: unknown) => range === selection ? 'NPL-754' : moduleText },
    selection, visibleRanges: [{}],
  };
}

export function localCall(row: Omit<Probe, 'result'>, root: string): ToolCall {
  const args = JSON.parse(JSON.stringify(row.args), (_, v) => typeof v === 'string' && v.startsWith('C:\\Demo')
    ? path.join(root, ...v.split('\\').slice(2)) : v);
  return { id: row.id, function: { name: row.name, arguments: JSON.stringify(args) } };
}

// Normalize only the allocated directory, generated project id and measured
// durations. An omitted field, order of results or a different link still fails.
export function canonical(value: ToolContent, root: string, uuid: string, name: string, session?: string) {
  const escaped = root.replace(/[\\\x60*_#[\](){}+.!-]/g, '\\$&');
  const fix = (s: string) => !root ? s : s.replaceAll(escaped, 'C:\\\\Demo')
    .replaceAll(root.replaceAll('\\', '\\\\'), 'C:\\\\Demo').replaceAll(root, 'C:\\Demo')
    .replaceAll(root.replaceAll('\\', '/').replace(':', '%3A'), 'C%3A/Demo')
    .replaceAll(root.replaceAll('\\', '/'), 'C:/Demo');
  const result: ToolContent = JSON.parse(JSON.stringify(value), (k, v) => {
    if (typeof v === 'number' && v >= 0 && ['durationMs', 'duration_ms'].includes(k)) return 3;
    return typeof v === 'string' ? fix(v) : v;
  });
  if (result.status === 'ok' && result.content) {
    if (name === 'GetProjects' && uuid) result.content = result.content.replace('"uuid": "' + uuid + '"', '"uuid": "project"');
    if (name === 'GetProjects' && session) result.content = result.content.replace('"session_id": "' + session + '"', '"session_id": "S:test"');
    if (['Glob', 'SearchText'].includes(name)) result.content = result.content.replace(/"duration_ms":\d+/, '"duration_ms":3');
  }
  return result;
}

export function compareBatch(batch: Batch, posts: Wire[], raw: Map<string, ToolContent>, root: string, uuid: string,
  executed: string[], confirmations: string[]) {
  const names = new Map(batch.rows.map(r => [r.id, r.name]));
  let posted = 0;
  const actualPosts = posts.map(post => {
    const body = post.body as { content?: ToolContent[] };
    if (!Array.isArray(body?.content)) return post;
    const content = body.content.map(t => canonical(t, root, uuid, names.get(t.tool_call_id)!));
    posted += content.length;
    return { ...post, body: { ...body, content } };
  });
  const http = differences(actualPosts, batch.continuation ? [batch.post, batch.continuation] : [batch.post]);
  const decisions = compareValues({ executed, confirmations }, { executed: batch.executed, confirmations: batch.confirmations }, 'client');
  const handlers = batch.rows.map(row => {
    const result = raw.get(row.id);
    const actual = result && canonical(result, root, uuid, row.name);
    const expected = row.result;
    // add_tool_calls_result inserts duration_ms after the IDE returns its result.
    if (actual?.details) delete actual.details.duration_ms;
    return { name: row.name, id: row.id, status: expected.status, diff: compareValues(actual, expected, row.id) };
  });
  return { group: batch.group, posted, handlers, decisions, http };
}
