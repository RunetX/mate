import { expect, it } from 'vitest';
import { differences, Ids, serialized, type Wire } from './support/edtWire';
import tools from './fixtures/edt-chat/reference/catalog.json';
import project from './fixtures/edt-chat/reference/project.json';

it('compares all schema fields, array order, descriptions and extra tools together', () => {
  const expected = { ...project.requests[2], body: { content: { tools } } };
  const changed = structuredClone(expected);
  const list = changed.body.content.tools;
  const read = list.find(t => t.name === 'Read')!;
  read.description += ' ';
  Reflect.deleteProperty(read.parameters.properties, 'path');
  const search = list.find(t => t.name === 'SearchText')!;
  Object.assign(search.parameters.properties.search_query!, { type: 'array' });
  list.reverse();
  list.push({ ...read, name: 'Unexpected' });
  const diff = differences([changed], [expected]);
  expect(diff.map(d => [d.path, d.kind])).toEqual([
    ['HTTP #1.body.content.tools', 'order'],
    ['HTTP #1.body.content.tools[19].parameters.properties.search_query.type', 'value'],
    ['HTTP #1.body.content.tools[21].description', 'value'],
    ['HTTP #1.body.content.tools[21].parameters.properties.path', 'missing'],
    ['HTTP #1.body.content.tools[48]', 'extra'],
  ]);
});

it('rejects duplicate definitions and keeps order inside schema arrays', () => {
  const spec = { name: 'Read', parameters: { required: ['path', 'offset'] } };
  const expected = { ...project.requests[2], body: { tools: [spec] } };
  const changed = structuredClone(expected);
  changed.body.tools.push(spec);
  changed.body.tools[0].parameters.required.reverse();
  expect(differences([changed], [expected]).map(d => d.path)).toEqual([
    'HTTP #1.body.tools', 'HTTP #1.body.tools[0].parameters.required[0]', 'HTTP #1.body.tools[0].parameters.required[1]',
  ]);
});

it('binds each id once, leaves null, empty fields and text intact, and catches cross-branch parents and calls', () => {
  const ids = new Ids();
  const chat = ids.issue('chat'), call = ids.issue('call1');
  expect(ids.issue('call1')).toBe(call);
  expect(() => ids.bind('call2', call)).toThrow('Non-bijective');
  expect(() => ids.bind('call1', chat)).toThrow('Non-bijective');
  expect(() => ids.bind('S:test', '')).toThrow('Non-bijective');
  const expected: Wire[] = [{ ...project.requests[4], body: { parent_uuid: 'a1', role: 'tool', content: [
    { tool_call_id: 'call1', name: 'GetProjects', content: '[{"session_id":"S:test"}]' },
    { tool_call_id: 'call2', name: 'SearchText', content: 'chat' },
  ] } }];
  const actual = ids.translate(expected, 'toClient');
  expect(actual[0].url).toContain('/' + chat + '/messages');
  expect(ids.translate(actual, 'toFixture')).toEqual(expected);
  expect(ids.translate({ parent_uuid: null, 'session-id': '', instruction: 'chat' }, 'toClient'))
    .toEqual({ parent_uuid: null, 'session-id': '', instruction: 'chat' });
  const data = actual[0].body as { parent_uuid: string; content: ToolResult[] };
  type ToolResult = { tool_call_id: string; content: string };
  data.parent_uuid = ids.issue('other');
  data.content[0].tool_call_id = data.content[1].tool_call_id;
  data.content[0].content = '[{"session_id":"foreign"}]';
  actual[0].headers['session-id'] = '';
  expect(differences(ids.translate(actual, 'toFixture'), expected).map(d => d.path)).toEqual([
    'HTTP #1.headers.session-id', 'HTTP #1.body.parent_uuid',
    'HTTP #1.body.content[0].tool_call_id', 'HTTP #1.body.content[0].content',
  ]);
});

it('checks method, route, header case and presence, without echoing a bad credential', () => {
  const r = serialized('https://example.test/chat_api/v1/conversations/', {
    method: 'POST', headers: { Authorization: 'TEST-ONLY', 'Session-Id': '' }, body: '{"is_chat":true}',
  });
  expect(differences([r], [{ ...r, headers: { Authorization: 'TEST-ONLY', 'Session-Id': '' } }])).toEqual([]);
  const wrong = { ...r, method: 'GET', url: r.url.slice(0, -1), headers: { authorization: 'Bearer private-value' } };
  const diff = differences([wrong], [r]);
  expect(diff.map(d => d.path)).toEqual([
    'HTTP #1.method', 'HTTP #1.url', 'HTTP #1.headers.authorization', 'HTTP #1.headers.session-id',
  ]);
  expect(JSON.stringify(diff)).not.toContain('private-value');
  expect(() => serialized('https://example.test', { body: new FormData() })).toThrow('serialized JSON');
});

it('keeps all JSON types distinct and reports missing requests without cascading mismatches', () => {
  const r = project.requests[0];
  const changed = { ...r, body: { a: [], b: false, c: null, d: '', e: null } };
  const expected = { ...r, body: { a: {}, b: 0, c: '', d: [], f: null } };
  expect(differences([changed], [expected]).map(d => d.kind))
    .toEqual(['value', 'value', 'value', 'value', 'missing', 'extra']);
  const withoutTitle = project.requests.filter(r => !r.url.endsWith('/title'));
  expect(differences(withoutTitle, project.requests)).toMatchObject([{ kind: 'missing', path: 'HTTP #4' }]);
});
