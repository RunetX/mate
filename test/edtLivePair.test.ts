import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import catalog from './fixtures/edt-chat/original-names.json';

type Row = Record<string, any>;
const { compare } = createRequire(import.meta.url)('../scripts/edt-reference/live-pair.cjs');
const questions = [
  'Что было сделано в рамках задачи NPL-754?',
  'Мне нужна информация на основе исходников конфигурации в данном каталоге',
  'А сейчас?',
];
const base = '/chat_api/v1/conversations/';
const proof = () => ({ items: catalog.map((name, i) => ({ name, sha256: i.toString(16).padStart(64, '0') })),
  sha256: 'c'.repeat(64) });

function record(offset = 0) {
  const rows: Row[] = [];
  let n = 0, turn = 0;
  const id = () => '<id:' + (++offset) + '>';
  const conversation = id();
  const emit = (event: string, data: Row) => rows.push({ event, turn, n, ...data });
  function request(path: string, body?: Row) {
    n++;
    const headers = { Authorization: '<token>', 'Session-Id': '' };
    emit('request', { path, headers, method: body ? 'POST' : 'GET', body });
    emit('wire', { headers: { ...headers, 'user-agent': 'Node' } });
    emit('response', { status: 200, headers: {}, ...(body?.skill_name && { uuid: conversation }) });
  }
  request('/api/v1/info');
  request(base + '?limit=101');
  request(base + 'folders');
  let parent: string | null = null;
  function messages(body: Row, call?: Row) {
    request(base + conversation + '/messages', { parent_uuid: parent, ...body });
    if (body.role === 'user') rows.at(-3)!.toolsProof = proof();
    const echo = { role: body.role, finished: true, parent_uuid: parent, uuid: id(),
      ...(body.role === 'tool' && { content: body.content[0] }) };
    parent = id();
    const final = { finished: true, uuid: parent, parent_uuid: echo.uuid, role: 'assistant',
      usage: { prompt_tokens: 67030 }, content: { tool_calls: call ? [call] : null } };
    emit('sse', { bytes: 42, events: [echo, final], done: false, malformed: 0 });
    emit('assistant', { uuid: parent, calls: call ? [{ id: call.id, name: call.function.name }] : [] });
  }
  for (const instruction of questions) {
    turn++;
    if (turn === 1) request(base, { skill_name: 'custom', is_chat: true });
    const call = { id: id(), function: { name: 'Read', arguments: '{}' } };
    messages({ role: 'user', content: { mode: 'build', send_method: 'text', content: { instruction },
      tools: catalog.map(name => ({ name })) } }, turn === 1 ? call : undefined);
    if (turn === 1) {
      emit('execution', { name: 'Read', status: 'ok', id: call.id });
      messages({ role: 'tool', content: [{ tool_call_id: call.id, status: 'ok', content: 'answer',
        durationMs: 10, details: { response_markdown: 'text', duration_ms: 10 } }] });
    }
  }
  emit('done', { turns: turn });
  return rows;
}

const user = (rows: Row[]) => rows.find(r => r.toolsProof)!;
const result = (rows: Row[]) => rows.find(r => r.body?.role === 'tool')!.body.content[0];

describe('обезличенные записи двух работающих клиентов talks', () => {
  it('отделяет запись открытия чата от полного сценария и проверяет папки даже без ходов', () => {
    const first = [...record().filter(r => r.turn === 0), { event: 'done', turns: 0 }];
    expect(compare(first, first).complete).toBe(false);
    expect(compare(record(), record(), [], {}, true).complete).toBe(false);
    expect(compare(first, first, [], {}, true)).toMatchObject({ complete: true, startupOnly: true,
      compared: { requests: 3 }, counts: { sequence: 0 } });
    const partial = first.filter(r => r.n !== 3);
    expect(compare(first, partial, [], {}, true)).toMatchObject({ complete: false, counts: { sequence: 1 } });
  });

  it('сверяет каждый ход, даже если несколько фоновых запросов перешли через отправку вопроса', () => {
    const saved = (after: boolean) => {
      const rows = record();
      const second = rows.find(q => q.toolsProof && q.turn === 2)!;
      if (after) delete second.body.content.send_method;
      const index = second.n + Number(after);
      for (const row of rows) if (row.n >= index) row.n += 2;
      for (const n of [index, index + 1]) {
        rows.push({ event: 'request', n, method: 'GET', path: base + 'folders', headers: {} },
          { event: 'wire', n, headers: {} }, { event: 'response', n, status: 200, headers: {} });
      }
      return rows;
    };
    const report = compare(saved(false), saved(true));
    expect(report.compared.userTurns).toBe(3);
    expect(report.counts).toMatchObject({ sequence: 4, json: 1 });
    expect(report.paths).toContainEqual(expect.objectContaining({ path: 'user[2].body.content.send_method' }));
  });

  it('не сопоставляет pending и list_children только из-за совпадения URL', () => {
    const withPoll = (action: string) => {
      const rows = record();
      rows.push({ event: 'request', n: 9, method: 'POST', path: '/chat_api/v1/subagents', headers: {},
        body: action === 'pending' ? { action, wait_s: 20 } : { action, parent_uuid: user(rows).path.split('/').at(-2) } },
        { event: 'wire', n: 9, headers: {} }, { event: 'response', n: 9, status: 200, headers: {} });
      return rows;
    };
    const report = compare(withPoll('pending'), withPoll('list_children'));
    expect(report.counts).toMatchObject({ links: 0, json: 0, sequence: 2 });
  });

  it('отличает метку в результате инструмента от метки в ответе', () => {
    const input = record();
    for (const row of input) {
      if (row.event === 'request' && row.body?.role === 'tool') row.body.content[0].content = 'TRACE_BSL_abcd4567ef01';
      if (row.event === 'sse') row.marker = true;
      if (row.event === 'assistant') row.marker = row.turn === 2;
    }
    expect(compare(input, record()).edt).toMatchObject({
      markerPosts: 1, markerAnswers: 1, answersCheckedForMarker: 3,
    });
  });

  it('сопоставляет ссылки с независимой нумерацией и не считает отмену чтения после финала потерей ответа', () => {
    const edt = record(), kent = record(123);
    edt.push({ event: 'failed', n: user(edt).n, error: 'net::ERR_ABORTED' });
    const report = compare(edt, kent);
    expect(report.complete).toBe(true);
    expect(report.paths).toEqual([]);
    expect(report.edt.abortedAfterFinal).toBe(1);
    expect(report.compared).toMatchObject({ requests: 8, results: 1 });
    expect(report.first.promptTokens).toEqual({ edt: 67030, kent: 67030 });
  });

  it('отмечает пропуски открытия и финала, оборванный опрос и пустой вход', () => {
    const pending = record();
    pending.push({ event: 'request', method: 'POST', n: 9, path: '/chat_api/v1/subagents', body: { action: 'pending' } },
      { event: 'wire', n: 9, headers: {} });
    for (const rows of [[], record().filter(r => r.n !== 1), record().filter(r => r.event !== 'done'), pending,
      [...record(), { event: 'invalid' }],
      record().filter(r => r.event !== 'sse' || r.turn !== 3)]) {
      const report = compare(rows, record());
      expect(report.complete).toBe(false);
      expect(report.counts.incomplete).toBeGreaterThan(0);
    }
  });

  it('различает явно отменённый pending и запрос, для которого запись оборвалась до ответа', () => {
    const kent = record();
    kent.push({ n: 9, event: 'request', path: '/chat_api/v1/subagents', method: 'POST',
      body: { action: 'pending' }, headers: {} }, { n: 9, event: 'wire', headers: {} });
    const interrupted = compare(record(), kent);
    expect(interrupted.complete).toBe(false);
    expect(interrupted.kent).toMatchObject({ answered: 3, unfinishedPolls: 1, cancelledPolls: 0 });
    kent.push({ n: 9, event: 'fetch-error', aborted: true });
    const cancelled = compare(record(), kent);
    expect(cancelled.complete).toBe(true);
    expect(cancelled.kent).toMatchObject({ answered: 3, unfinishedPolls: 0, cancelledPolls: 1 });
  });

  it('сверяет сессию отменённого pending и отличает отсутствие ответа от расхождения заголовков', () => {
    function poll(session: string, cancel: boolean, id = session) {
      const rows = record();
      for (const row of rows) if (row.event === 'wire' || row.event === 'request') row.headers['Session-Id'] = session;
      const headers = { 'Session-Id': id };
      rows.push({ n: 9, event: 'request', path: '/chat_api/v1/subagents', method: 'POST',
        body: { action: 'pending', wait_s: 20 }, headers }, { n: 9, event: 'wire', headers },
        cancel ? { n: 9, event: 'fetch-error', aborted: true } : { n: 9, event: 'response', status: 200 });
      return rows;
    }
    const edt = poll('<session:1>', false);
    expect(compare(edt, poll('<session:2>', true)).counts).toMatchObject({
      headers: 0, wire: 0, links: 0, responseStatus: 1,
    });
    expect(compare(edt, poll('<session:2>', true, '<session:3>')).counts.links).toBe(1);
  });

  it('отделяет фоновый запрос, query и добавленные транспортом заголовки от полей прикладного запроса', () => {
    const kent = record().filter(r => r.n !== 3);
    kent.find(r => r.n === 2)!.path = base + '?limit=100';
    user(kent).headers.Authorization = 'undefined';
    kent.find(r => r.n === user(kent).n && r.event === 'wire')!.headers['user-agent'] = 'Chromium';
    delete user(kent).body.content.send_method;
    const report = compare(record(), kent);
    expect(report.counts).toMatchObject({ sequence: 1, query: 1, headers: 1, wire: 0, transport: 1, links: 1, json: 1 });
    expect(report.first.counts).toMatchObject({ headers: 1, json: 1 });
    expect(report.paths).toContainEqual(expect.objectContaining({ path: 'user[1].body.content.send_method' }));
  });

  it('отдельно сверяет SHA-256 каждого определения до обезличивания и порядок имён', () => {
    const kent = record();
    const q = user(kent);
    q.body.content.tools[0].description = '<redacted>';
    expect(compare(record(), kent).counts.catalogDefinitions).toBe(0);
    q.toolsProof.items[1].sha256 = 'b'.repeat(64);
    q.toolsProof.sha256 = 'a'.repeat(64);
    for (const list of [q.body.content.tools, q.toolsProof.items]) [list[0], list[1]] = [list[1], list[0]];
    const report = compare(record(), kent);
    expect(report.counts).toMatchObject({ catalogOrder: 2, catalogDefinitions: 1, catalogBytes: 1, json: 0 });
    expect(report.catalog.differingDefinitions).toEqual([catalog[1]]);
    delete q.toolsProof;
    expect(compare(record(), kent).complete).toBe(false);
  });

  it('подтверждает только перестановку исключений по исходному хешу, сохраняя различия каталога и транспорта', () => {
    function withZip(list: string, changeSchema = false) {
      const rows = record();
      const q = user(rows);
      const index = catalog.indexOf('ZipCreate');
      const tool = { name: 'ZipCreate', description: 'Skip version-control and build directories (' + list + ').',
        parameters: { type: changeSchema ? 'string' : 'object' } };
      q.body.content.tools[index] = tool;
      q.toolsProof.items[index].sha256 = createHash('sha256').update(JSON.stringify(tool)).digest('hex');
      return rows;
    }
    const left = withZip('obj, bin'), right = withZip('bin, obj');
    right.find(r => r.event === 'wire')!.headers[':method'] = 'GET';
    const report = compare(left, right);
    expect(report.counts).toMatchObject({ catalogDefinitions: 1, transport: 1 });
    expect(report.headerDifferences).toEqual({ ':method': 1 });
    expect(report.catalog).toMatchObject({ exclusionOrderOnly: 1, otherDefinitionChanges: 0 });
    for (const other of [withZip('bin, dist'), withZip('bin, obj', true)]) {
      expect(compare(left, other).catalog).toMatchObject({ exclusionOrderOnly: 0, otherDefinitionChanges: 1 });
    }
    user(right).toolsProof.items[catalog.indexOf('ZipCreate')].sha256 = 'e'.repeat(64);
    expect(compare(left, right).catalog.otherDefinitionChanges).toBe(1);
  });

  it('не скрывает неверного родителя, подмену ID вызова и ошибки, общие для обеих сторон', () => {
    const bad = record();
    user(bad).body.parent_uuid = '';
    result(bad).tool_call_id = '<id:900>';
    const report = compare(bad, structuredClone(bad));
    expect(report.counts.links).toBeGreaterThanOrEqual(4);
    expect(report.paths).toContainEqual(expect.objectContaining({ path: 'edt.parent_uuid' }));
    expect(report.paths).toContainEqual(expect.objectContaining({ path: 'kent.tool_call_id' }));
  });

  it('проверяет порядок сессий и сравнивает заголовки только после проверки выданного проектного ID', () => {
    const path = '/api/v1/create_session';
    const edt = record(), kent = record(20);
    for (const rows of [edt, kent]) for (const r of rows) {
      if (r.turn && ['request', 'wire'].includes(r.event))
        r.headers['Session-Id'] = rows === edt ? '<session:1>' : '<session:2>';
      if (rows === kent) r.n += 2;
    }
    const java = [{}, { project_parameters: { uuid: 'test' } }].map(body => ({
      method: 'POST', url: 'https://example.test' + path, headers: {}, body,
    }));
    kent.unshift(...java.flatMap(({ method, body }, index) => [
      { event: 'request', n: index + 1, method, path, headers: {}, body },
      { event: 'wire', n: index + 1, headers: {} },
      { event: 'response', n: index + 1, status: 200, session_id: '<session:' + (index + 1) + '>' },
    ]));
    expect(compare(edt, kent, java).counts).toMatchObject({ session: 0, headers: 0, wire: 0, links: 0 });
    expect(compare(edt, kent, [...java].reverse()).counts.session).toBeGreaterThan(0);
    for (const r of kent) if (r.turn && ['request', 'wire'].includes(r.event)) r.headers['Session-Id'] = '<session:1>';
    expect(compare(edt, kent, java).counts.links).toBeGreaterThan(0);
    expect(compare(edt, kent, java).counts.headers).toBeGreaterThan(0);
  });

  it('выделяет отказ сервиса при создании сессии и не заявляет о состоявшейся первой отправке', () => {
    const blocked = record().filter(r => r.n < 4);
    blocked.push({ event: 'request', n: 4, method: 'POST', path: '/api/v1/create_session', headers: {} },
      { event: 'wire', n: 4, headers: {} },
      { event: 'response', n: 4, status: 403, error: 'duplicate_token_usage' });
    const report = compare(record(), blocked);
    expect(report.complete).toBe(false);
    expect(report.first.kent).toBeNull();
    expect(report.first.promptTokens.kent).toBeNull();
    expect(report.kent.httpErrors).toEqual([{ n: 4, status: 403, error: 'duplicate_token_usage' }]);
  });

  it('сравнивает результат и Markdown только на одинаковых аргументах, учитывая длительность отдельно', () => {
    const kent = record();
    result(kent).details.response_markdown = 'other';
    result(kent).durationMs = 42;
    expect(compare(record(), kent).counts).toMatchObject({ timings: 1, toolResults: 1, modelCalls: 0 });
    const sse = kent.find(r => r.event === 'sse')!;
    sse.events[1].content.tool_calls[0].function.arguments = '{"path":"Demo"}';
    const report = compare(record(), kent);
    expect(report.compared.results).toBe(0);
    expect(report.counts).toMatchObject({ toolResults: 0, modelCalls: 1 });
    expect(report.counts.sse).toBeGreaterThan(0);
  });

  it('считает вложенное время Glob отдельно и сохраняет исходное сравнение POST', () => {
    const trace = (ms: unknown, modified = 1, name = 'Glob') => {
      const rows = record();
      rows.find(r => r.event === 'sse')!.events[1].content.tool_calls[0].function.name = name;
      rows.find(r => r.event === 'execution')!.name = name;
      result(rows).content = JSON.stringify({ stats: { duration_ms: ms }, items: [{ path: 'src', modified }] });
      return rows;
    };
    expect(compare(trace(1), trace(2)).counts).toMatchObject({ timings: 1, toolResults: 0, toolPosts: 1 });
    for (const ms of [undefined, null, -2, '2']) expect(compare(trace(1), trace(ms)).counts.toolResults).toBe(1);
    expect(compare(trace(1), trace(2, 9)).counts.toolResults).toBe(1);
    expect(compare(trace(1, 1, 'Read'), trace(2, 1, 'Read')).counts.toolResults).toBe(1);
  });

  it('заменяет только указанный корень ссылки EDT, сохраняя файл, подпись и координаты', () => {
    const edt = record(), kent = record(15);
    const roots = { edt: 'C:\\Temp\\Demo', kent: 'd:/copy/Demo/' };
    const link = (dir: string, tail = 'src/Module.bsl:1">Trace') => '<a href="edt-file://' + dir + '/' + tail + '</a>';
    result(edt).details.response_markdown = link('C%3A/Temp/Demo');
    result(kent).details.response_markdown = link('d%3A/copy/Demo');
    expect(compare(edt, kent).counts.toolResults).toBe(1);
    expect(compare(edt, kent, [], roots).counts).toMatchObject({ toolResults: 0, toolPosts: 0 });
    expect(() => compare(edt, kent, [], { edt: roots.edt })).toThrow();
    for (const value of [link('d%3A/copy/Demo2'), link('d%3A/copy/Demo', 'src/Module.bsl:1">Module.bsl'),
      link('d%3A/copy/Demo', 'src/Module.bsl:2">Trace'), link('d%3A/copy/Demo', 'src/Other.bsl:1">Trace')]) {
      result(kent).details.response_markdown = value;
      expect(compare(edt, kent, [], roots).counts).toMatchObject({ toolResults: 1, toolPosts: 1 });
    }
  });

  it('учитывает одинаковые аргументы при перестановке ключей, сохраняя расхождение исходных вызовов', () => {
    const withArgs = (args: string) => {
      const rows = record();
      rows.find(r => r.event === 'sse')!.events[1].content.tool_calls[0].function.arguments = args;
      return rows;
    };
    const edt = withArgs('{"path":"Demo","offset":0}');
    const report = compare(edt, withArgs('{ "offset": 0, "path": "Demo" }'));
    expect(report.compared.matchedResults).toEqual([{ turn: 1, name: 'Read', edt: 6, kent: 6 }]);
    expect(report.counts.modelCalls).toBe(1);
    expect(compare(edt, withArgs('{"path":"Demo","offset":null}')).compared.results).toBe(0);
  });

  it('сопоставляет отдельные Java-запросы рабочей области и проекта, перечисляет закрытые поля без значений', () => {
    const kent = record();
    const body = { project_parameters: { uuid: '<id:8>' }, system_info: { os_name: 'os1' } };
    const url = 'https://code.1c.ai/api/v1/create_session';
    const java = [{ url, method: 'POST', headers: {}, body: '{}' },
      { url, method: 'POST', headers: {}, body: JSON.stringify({
        project_parameters: { uuid: '<redacted>' }, system_info: { os_name: 'os2' } }) }];
    kent.push({ n: 9, event: 'request', method: 'POST', headers: {}, path: new URL(url).pathname, body },
      { n: 9, event: 'wire', headers: {} }, { n: 9, event: 'response', status: 200, headers: {}, session_id: '<session:1>' });
    const report = compare(record(), kent, java);
    expect(report.counts.session).toBe(2);
    expect(report.session.redacted).toEqual(['session[1].body.project_parameters.uuid']);
    expect(report.paths).toContainEqual(expect.objectContaining({ path: 'session[1].body.system_info.os_name' }));
    expect(compare(record(), kent).complete).toBe(false);
  });

  it('не переносит из записи в отчёт содержимое полей, чужие имена или значения заголовков', () => {
    const kent = record();
    user(kent).headers = { authorization: 'PRIVATE', PRIVATE: 'PRIVATE' };
    user(kent).body.content.PRIVATE = 'PRIVATE';
    result(kent).content = 'PRIVATE';
    expect(JSON.stringify(compare(record(), kent))).not.toContain('PRIVATE');
  });
});
