// Offline comparison of two NPL-754 recordings. Never print raw values or
// untrusted field names. UUID labels have different offsets in each recorder.
'use strict';
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual, parseArgs } = require('node:util');
const catalog = require('../../test/fixtures/edt-chat/original-names.json');
const known = new Set([...catalog,
  'GrepResources', 'TodoWrite', 'Task', 'WebSearch', 'WebFetch', 'ReadResource', 'mcp__knowledge-hub__Search_ITS']);
const questions = [
  'Что было сделано в рамках задачи NPL-754?',
  'Мне нужна информация на основе исходников конфигурации в данном каталоге',
  'А сейчас?',
];
const fields = new Set((
  'authorization session-id content-type unique-id plugin_version edt_version instance-type accept user-agent origin ' +
  'referer connection host content-length priority pragma cache-control accept-language accept-encoding sec-fetch-dest ' +
  'sec-fetch-site sec-fetch-mode sec-ch-ua sec-ch-ua-platform sec-ch-ua-mobile :method :path :authority :scheme ' +
  'vary server transfer-encoding content-encoding parent_uuid role content instruction send_method mode plan_view ' +
  'auto_memory_enabled attachments code command_args command_name no_generate user_content skill_name user_instruct ' +
  'programming_language script_language ui_language title_mode common_rules workspace_rules projects_rules is_chat ' +
  'action wait_s name status details duration_ms durationMs auto_call hide_after request_markdown response_markdown ' +
  'request_markdwon response_markdwon tool_call_id plain_content structured_content index id tool_calls function ' +
  'arguments content_delta finished interrupted type render_info diagnostics usage prompt_tokens completion_tokens ' +
  'total_tokens finish_reason max_context_length reasoning_content service_parameters user_parameters system_info ' +
  'project_parameters workspace_parameters configuration_parameters uuid os_version os_name arch processor_name ' +
  'available_processors total_physical_memory_size tab_width code_completion_lines_count code_completion_policy ' +
  'is_continuous_code_completion language min_request_delay_ms timeout_ms line_separator platform_version ' +
  'compatibilityMode configuration_version configuration_name stop url update_url path description parameters tools'
).split(' '));
const chat = '/chat_api/v1/conversations/';
const session = '/api/v1/create_session';
const transport = /^(?:[:]|sec-|host$|connection$|user-agent$|referer$|origin$|cache-control$|pragma$|priority$|accept-language$|accept-encoding$|content-length$)/;
const present = x => typeof x === 'string' && x.length > 0;
const toolName = n => known.has(n) ? n : 'unknown';
const number = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const lower = headers => Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
const label = k => fields.has(k) ? '.' + k : '.[field]';
const type = v => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
const route = q => q.path.split('?')[0];
const query = q => q.path.slice(route(q).length);
const endpoint = q => route(q).replace(/^(\/chat_api\/v1\/conversations\/)(?:<id:\d+>|[0-9a-f-]{36})(?=\/|$)/i, '$1:chat');
const create = q => route(q) === chat && q.method === 'POST';
const message = q => endpoint(q) === chat + ':chat/messages';
const user = q => message(q) && q.body?.role === 'user';
const success = r => r?.status >= 200 && r.status < 300;
const only = (object, include) => Object.fromEntries(Object.entries(object).filter(([k]) => include(k)));

// A diagnostic in addition to (never instead of) the per-tool and full
// catalog hashes. Redacted values cannot prove equivalence of a definition.
function zipExclusionsOnly(x, y) {
  function normalized(q) {
    const tools = q.body?.content?.tools;
    const tool = Array.isArray(tools) && tools.find(t => t.name === 'ZipCreate');
    if (typeof tool?.description !== 'string') return;
    const proof = q.toolsProof.items.find(t => t.name === tool.name);
    if (proof?.sha256 !== createHash('sha256').update(JSON.stringify(tool)).digest('hex')) return;
    const description = tool.description.replace(/(version-control and build directories \()([^)]+)\)/,
      (_, prefix, list) => prefix + list.split(', ').sort().join(', ') + ')');
    return JSON.stringify({ ...tool, description });
  }
  const left = normalized(x);
  return !!left && left === normalized(y);
}
// Tool handlers consume parsed arguments. Preserve spelling and key order for
// the separate comparison of model calls and the original SSE.
function sameArguments(x, y) {
  if (typeof x !== 'string' || typeof y !== 'string') return isDeepStrictEqual(x, y);
  if (x === y) return true;
  try { return isDeepStrictEqual(JSON.parse(x), JSON.parse(y)); }
  catch { return false; }
}
const grouped = keys => Object.fromEntries(keys.split(' ').map(k => [k, 0]));
const routeNames = new Map([
  ['/api/v1/info', 'info'], [chat, 'list'], [chat + 'folders', 'folders'], [chat + 'workspaces', 'workspaces'],
  [chat + 'user_parameters', 'parameters'], ['/chat_api/v1/year-review/status', 'yearReview'],
  [chat + ':chat/title', 'title'], [chat + ':chat/tools', 'catalog'], [chat + ':chat', 'load'],
]);
function requestName(q) {
  if (create(q)) return 'create';
  if (message(q)) return user(q) ? 'user' : 'tools';
  if (route(q) === '/chat_api/v1/subagents') return q.body?.action === 'pending' ? 'pending' : 'children';
  return routeNames.get(endpoint(q)) || 'other';
}

function compare(edt, kent, java = [], roots = {}, startupOnly = false) {
  const turns = startupOnly ? 0 : 3;
  // Plain paths are redacted by the recorders. The encoded drive in an
  // edt-file link needs the two explicit paths of the synthetic copies.
  if (!!roots.edt !== !!roots.kent) throw new Error('Both roots are required');
  const rootLinks = {};
  for (const side of ['edt', 'kent']) {
    if (!roots[side]) continue;
    const dir = roots[side].replaceAll('\\', '/').replace(/\/+$/, '');
    if (!/^(?:[A-Za-z]:)?\/.+/.test(dir)) throw new Error('Absolute project directory required');
    rootLinks[side] = 'href="edt-file://' + dir.replaceAll(':', '%3A') + '/';
  }
  const counts = grouped('incomplete scenario links sequence method path query headers wire transport bodyBytes responseStatus responseHeaders ' +
    'session json catalogOrder catalogDefinitions catalogBytes toolPosts toolResults timings modelCalls sse sseBytes');
  const details = new Map();
  const first = { edt: null, kent: null, counts: {} };
  function record(category, path, a, b, reason = 'different') {
    counts[category]++;
    if (a && b && a.n === first.edt && b.n === first.kent)
      first.counts[category] = (first.counts[category] || 0) + 1;
    if (!details.has(category)) details.set(category, []);
    const entries = details.get(category);
    if (entries.length < 60) entries.push({ category, path, edt: number(a?.n), kent: number(b?.n), reason });
  }
  // Key order is immaterial. An absent value is different from null, "" and [].
  function diff(category, path, x, y, a, b) {
    if (x === y) return;
    if (type(x) !== type(y) || type(x) !== 'array' && type(x) !== 'object')
      return record(category, path, a, b, x === undefined ? 'kent-only' : y === undefined ? 'edt-only' : 'different');
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
      const child = path + (Array.isArray(x) ? '[' + k + ']' : label(k));
      diff(category, child, Object.hasOwn(x, k) ? x[k] : undefined, Object.hasOwn(y, k) ? y[k] : undefined, a, b);
    }
  }

  function inspect(rows, side) {
    const list = e => rows.filter(r => r.event === e);
    const executions = new Map(list('execution').map(r => [r.id, r]));
    const byN = new Map();
    for (const r of rows) {
      if (!byN.has(r.n)) byN.set(r.n, []);
      byN.get(r.n).push(r);
    }
    const issue = (category, field, q) => record(category, side + '.' + field, side === 'edt' ? q : null, side === 'kent' ? q : null);
    const requests = list('request').filter(q => /^\/(?:chat_api\/v1\/|api\/v1\/)/.test(q.path))
      .map(q => ({ ...q, headers: lower(q.headers) })).sort((x, y) => x.n - y.n);
    const startup = requests.filter(q => !q.turn);
    const users = requests.filter(user);
    const stats = {
      http: requests.length, otherResources: list('request').length - requests.length, wire: 0,
      startup: startup.length, users: users.length, streams: 0, events: 0, sseBytes: 0, abortedAfterFinal: 0,
      cancelledPolls: 0, unfinishedPolls: 0, errors: 0, httpErrors: [], promptTokens: [], catalogSizes: [], markerStreams: 0,
      calls: [], results: [], executed: side === 'kent' ? list('execution').length : null, answered: 0,
      markerPosts: 0, markerAnswers: 0, answersCheckedForMarker: 0,
    };
    first[side] = users[0]?.n ?? null;
    for (const row of list('invalid')) issue('incomplete', 'jsonl', row);
    for (const row of list('request')) if (!present(row.path) || !present(row.method) || !row.headers)
      issue('incomplete', 'request', row);
    if (!list('done').some(d => d.turns === turns)) issue('incomplete', 'end');
    if (list('stopped').length || list('guard').length) issue('incomplete', 'stopped');
    if (users.length !== turns) issue('incomplete', 'questions');
    if (!startup.some(q => route(q) === '/api/v1/info') || !startup.some(q => route(q) === chat && q.method === 'GET'))
      issue('incomplete', 'opening');
    if (requests.filter(create).length !== Number(!startupOnly)) issue('incomplete', 'creation');
    if (startupOnly && (requests.some(q => q.turn || message(q)) || !startup.some(q => route(q) === chat + 'folders')))
      issue('incomplete', 'startup');
    const calls = [], seen = new Set(), completed = new Set();
    let conversation, currentSession, workspaceSession, parent = null, expected = [], turn = 0;
    const pairs = [];
    for (const q of requests) {
      const rowsForRequest = byN.get(q.n);
      const at = e => rowsForRequest.filter(r => r.event === e);
      const missing = name => issue('incomplete', name, q);
      const invalid = name => issue('links', name, q);
      if (!number(q.n) || at('request').length !== 1) missing('request.n');
      const response = q.response = at('response')[0];
      const wire = at('wire')[0];
      if (!wire?.headers || at('wire').length !== 1) missing('wire');
      else {
        stats.wire++;
        q.wire = lower(wire.headers);
        for (const [key, value] of Object.entries(q.headers))
          if (!transport.test(key) && q.wire[key] !== value) invalid('wire' + label(key));
      }
      // Even a long poll cancelled on shutdown has already sent its headers.
      // Check the session link before any early return for a missing response.
      const sid = q.headers['session-id'];
      if (sid) {
        // CDP only sees the project ID forwarded by Java. The host capture
        // also includes the separate workspace handshake and its own alias.
        if (!currentSession && !workspaceSession) currentSession = sid;
        if (sid !== currentSession) invalid('session-id');
        else q.projectSession = sid;
      }
      const cancelled = q.body?.action === 'pending' &&
        (at('fetch-error').some(r => r.aborted) || at('failed').some(r => r.error === 'net::ERR_ABORTED'));
      if (!response && cancelled) { stats.cancelledPolls++; continue; }
      if (!response && q.body?.action === 'pending') { stats.unfinishedPolls++; missing('pending.response'); continue; }
      if (!response || at('response').length !== 1 || !number(response.status)) missing('response');
      if (response && !success(response)) {
        stats.errors++;
        stats.httpErrors.push({ n: number(q.n), status: number(response.status),
          ...(response.error === 'duplicate_token_usage' && { error: 'duplicate_token_usage' }) });
      }
      if (route(q) === session) {
        const issued = response?.session_id;
        if (success(response) && !present(issued)) missing('session_id');
        if (q.body?.project_parameters) currentSession = issued;
        else workspaceSession = issued;
      }
      if (create(q)) {
        conversation = response?.uuid ?? at('body')[0]?.uuid;
        if (!present(conversation)) missing('conversation.uuid');
        if (q.body?.skill_name !== 'custom') issue('scenario', 'skill_name', q);
      }
      if (endpoint(q).startsWith(chat + ':chat') && (!conversation ||
          (route(q) !== chat + conversation && !route(q).startsWith(chat + conversation + '/')))) invalid('conversation.uuid');
      if (q.body?.action === 'list_children' && (!conversation || q.body.parent_uuid !== conversation)) invalid('subagents.parent_uuid');
      const stream = q.stream = at('sse')[0];
      const events = Array.isArray(stream?.events) ? stream.events : [];
      const finals = events.filter(e => e.role === 'assistant' && e.finished === true);
      if (at('failed').length || at('fetch-error').length) {
        if (finals.length && success(response) && at('failed').some(r => r.error === 'net::ERR_ABORTED'))
          stats.abortedAfterFinal++;
        else missing('transport');
      }
      if (!message(q)) continue;
      const body = q.body || {};
      if (user(q)) {
        const tools = body.content?.tools;
        stats.catalogSizes.push(Array.isArray(tools) ? tools.length : null);
        const proof = q.toolsProof;
        if (!Array.isArray(tools) || !Array.isArray(proof?.items) || proof.items.length !== tools.length ||
            !proof.items.every((t, i) => t.name === tools[i].name && /^[a-f0-9]{64}$/i.test(t.sha256)) ||
            !/^[a-f0-9]{64}$/i.test(proof?.sha256)) missing('toolsProof');
        const names = new Set((proof?.items || []).map(t => t.name));
        if (tools?.length !== catalog.length || !catalog.every(name => names.has(name)))
          issue('scenario', 'tools', q);
        if (body.content?.content?.instruction !== questions[turn] || q.turn !== turn + 1 ||
            body.content?.mode !== 'build' || body.content?.send_method !== 'text') issue('scenario', 'question', q);
        turn++;
        if (expected.length) invalid('unansweredCalls');
      } else if (body.role === 'tool') {
        const results = Array.isArray(body.content) ? body.content : [];
        if (/\bTRACE_BSL_[a-f0-9]{12}\b/i.test(JSON.stringify(results))) stats.markerPosts++;
        if (!results.length || expected.length !== results.length || q.turn !== turn) invalid('toolCount');
        for (const [i, result] of results.entries()) {
          const call = expected[i], id = result.tool_call_id;
          if (!present(id) || id !== call?.id || (result.name && result.name !== call?.function?.name)) invalid('tool_call_id');
          if (!present(result.status)) missing('toolStatus');
          if (side === 'kent') {
            const executed = executions.get(id);
            if (!executed) missing('execution');
            else if (executed.name !== call?.function?.name || result.status !== executed.status) invalid('execution');
          }
          stats.results.push({ turn, name: toolName(call?.function?.name),
            status: ['ok','error','accepted','rejected'].includes(result.status) ? result.status : 'other' });
          if (present(call?.function?.name)) pairs.push({ q, turn, call, result });
        }
      } else issue('scenario', 'role', q);
      if (body.parent_uuid !== parent) invalid('parent_uuid');
      if (!success(response)) continue;
      if (at('sse').length !== 1 || !events.length || !finals.length || stream?.malformed || number(stream?.bytes) === null)
        missing('sse');
      if (!stream) continue;
      stats.streams++; stats.events += events.length; stats.sseBytes += number(stream.bytes) || 0;
      if (stream.marker) stats.markerStreams++;
      const echoes = events.filter(e => e.finished && e.role === body.role && present(e.uuid));
      if (echoes.length !== (user(q) ? 1 : body.content?.length)) missing('echoCount');
      for (const [i,e] of echoes.entries()) {
        if (e.parent_uuid !== parent || seen.has(e.uuid)) invalid('echo.parent_uuid');
        if (e.role === 'tool') {
          const sent = body.content?.[i];
          if (e.content?.tool_call_id !== sent?.tool_call_id) invalid('echo.tool_call_id');
          if (sent?.status !== 'accepted' && e.content?.status !== sent?.status) invalid('echo.status');
        }
        seen.add(e.uuid);
        parent = e.uuid;
      }
      for (const [i, final] of finals.entries()) {
        if (final.parent_uuid !== parent || !present(final.uuid) || seen.has(final.uuid)) invalid('final.parent_uuid');
        seen.add(final.uuid);
        parent = final.uuid;
        const assistant = at('assistant')[i];
        if (!assistant) missing('assistant');
        else if (assistant.uuid !== parent) invalid('assistant.uuid');
        expected = Array.isArray(final.content?.tool_calls) ? final.content.tool_calls : [];
        if (!expected.length && !final.interrupted) {
          completed.add(turn);
          // A server echo of a tool result can contain the marker even when
          // the visible answer does not. Only use the final assistant record.
          if (typeof assistant?.marker === 'boolean') {
            stats.answersCheckedForMarker++;
            if (assistant.marker) stats.markerAnswers++;
          }
        }
        if (number(final.usage?.prompt_tokens) === null) missing('usage.prompt_tokens');
        if (assistant?.calls?.length !== expected.length) invalid('assistant.calls');
        for (const [index,call] of expected.entries()) {
          const name = call.function?.name;
          if (!present(call.id) || !present(name) || assistant?.calls?.[index]?.id !== call.id ||
              assistant?.calls?.[index]?.name !== name) invalid('assistant.tool_call_id');
          calls.push({ turn, call });
          stats.calls.push({ turn, name: toolName(name) });
        }
        stats.promptTokens.push(number(final.usage?.prompt_tokens));
      }
    }
    if (expected.length) issue('incomplete', 'unansweredCalls');
    stats.answered = completed.size;
    if (stats.answered !== turns) issue('incomplete', 'answers');
    return { stats, calls, pairs, requests, project: !!currentSession || list('start').some(r => r.project) };
  }

  const a = inspect(edt, 'edt'), b = inspect(kent, 'kent');
  if (java.some(r => r.event === 'invalid')) record('incomplete', 'session.jsonl');
  java = java.filter(r => r.event !== 'invalid');
  const created = b.requests.filter(r => route(r) === session);
  // Java records request bodies only. Its redacted fields are unmeasured, never treated as equals.
  const sessionReport = { edt: java.length, kent: created.length, redacted: [] };
  if ((a.project || b.project || java.length || created.length) && (!java.length || !created.length))
    record('incomplete', 'session.capture');
  const pending = created.slice();
  if (java.length === created.length && java.some((row, i) =>
    !!(typeof row.body === 'string' ? JSON.parse(row.body) : row.body)?.project_parameters !==
    !!created[i].body?.project_parameters)) record('session', 'session.order');
  for (const [i,x] of java.entries()) {
    const body = typeof x.body === 'string' ? JSON.parse(x.body) : x.body;
    const index = pending.findIndex(q => !!q.body?.project_parameters === !!body?.project_parameters);
    const y = index === -1 ? null : pending.splice(index, 1)[0];
    if (!y) {
      record('session', 'session[' + i + '].request', null, y, 'edt-only');
      continue;
    }
    const url = new URL(x.url);
    const lhs = { method: x.method, path: url.pathname + url.search, headers: lower(x.headers), body };
    const rhs = { method: y.method, path: y.path, headers: y.headers, body: y.body };
    function compareSession(path, left, right) {
      if (left === '<redacted>' && present(right)) {
        sessionReport.redacted.push(path);
      } else if (type(left) === 'object' && type(right) === 'object') {
        for (const k of new Set([...Object.keys(left), ...Object.keys(right)]))
          compareSession(path + (['headers','body','method'].includes(k) ? '.' + k : label(k)),
            Object.hasOwn(left,k) ? left[k] : undefined, Object.hasOwn(right,k) ? right[k] : undefined);
      } else diff('session', path, left, right, null, y);
    }
    compareSession('session[' + i + ']', lhs, rhs);
  }
  for (const y of pending) record('session', 'session.request', null, y, 'kent-only');

  // Anchor creation and user turns first. Even several background polls moving
  // across a question must not displace the message whose payload we compare.
  // Between these anchors prefer more matches, then the same auth phase.
  const key = q => endpoint(q).replace(/\/$/, '') + (message(q) ? ':' + q.turn + ':' + q.body?.role :
    route(q) === '/chat_api/v1/subagents' ? ':' + q.body?.action :
    route(q) === chat ? ':' + (create(q) ? 'create' : 'list') : '');
  const left = a.requests.filter(q => route(q) !== session);
  const right = b.requests.filter(q => route(q) !== session);
  const score = Array.from({ length: left.length + 1 }, () => new Float64Array(right.length + 1));
  const unit = left.length + right.length + 1;
  const weight = (x, y) => key(x) === key(y) ? (user(x) || create(x) ? unit * unit : unit) +
    Number(x.headers.authorization === y.headers.authorization) : 0;
  for (let i = left.length - 1; i >= 0; i--)
    for (let j = right.length - 1; j >= 0; j--)
      score[i][j] = Math.max(score[i + 1][j], score[i][j + 1], weight(left[i], right[j]) + score[i+1][j+1]);

  const definitionNames = new Set();
  let zipOrder = 0;
  const headerDifferences = {};
  const orderPositions = new Set();
  let matched = 0, userTurns = 0;
  const matchedResults = [];
  function compareRequest(x, y) {
    matched++;
    if (user(x)) userTurns++;
    const phase = user(x) ? 'user[' + number(x.turn) + ']' : message(x) ? 'tools' :
      create(x) ? 'create' : x.turn ? 'background' : 'startup';
    const check = (group, field, l, r) => diff(group, phase + '.' + field, l, r, x, y);
    check('method', 'method', x.method, y.method);
    check('path', 'path', endpoint(x), endpoint(y));
    check('query', 'query', query(x), query(y));
    check('bodyBytes', 'bytes', x.bytes, y.bytes);
    const app = (h, q) => {
      const headers = only(h, k => !transport.test(k));
      if (q.projectSession && headers['session-id'] === q.projectSession) headers['session-id'] = '<project>';
      return headers;
    };
    check('headers', 'headers', app(x.headers, x), app(y.headers, y));
    if (x.wire && y.wire) {
      check('wire', 'wire', app(x.wire, x), app(y.wire, y));
      check('transport', 'wire', only(x.wire, k => transport.test(k)), only(y.wire, k => transport.test(k)));
      for (const key of new Set([...Object.keys(x.wire), ...Object.keys(y.wire)])) {
        if (!transport.test(key) || x.wire[key] === y.wire[key]) continue;
        const name = fields.has(key) ? key : 'other';
        headerDifferences[name] = (headerDifferences[name] ?? 0) + 1;
      }
    }
    check('responseStatus', 'status', x.response?.status, y.response?.status);
    if (x.response && y.response)
      check('responseHeaders', 'response', lower(x.response.headers), lower(y.response.headers));
      const json = (q, side) => {
      // Opaque references are checked against the corresponding previous
      // assistant, call and conversation inside each trace, not by label number.
      let data = q.body;
      if (!data) return data;
      if (message(q) || data.action === 'list_children') data = reference(data, 'parent_uuid');
      if (user(q) && data.content && Array.isArray(data.content.tools))
        data = { ...data, content: { ...data.content, tools: data.content.tools.length } };
      if (message(q) && Array.isArray(data.content)) data = { ...data,
        content: data.content.map(r => normalizedResult(r, rootLinks[side])) };
      return data;
    };
    check(message(x) && !user(x) ? 'toolPosts' : 'json', 'body', json(x, 'edt'), json(y, 'kent'));
    if (user(x) && x.toolsProof?.items && y.toolsProof?.items) {
      const leftTools = x.toolsProof.items, rightTools = y.toolsProof.items;
      for (let i = 0; i < Math.max(leftTools.length, rightTools.length); i++) {
        if (leftTools[i]?.name !== rightTools[i]?.name) {
          orderPositions.add(i);
          check('catalogOrder', 'tools[' + i + '].name', leftTools[i]?.name, rightTools[i]?.name);
        }
      }
      for (const name of new Set([...leftTools,...rightTools].map(t => t.name))) {
        const sha = list => list.find(t => t.name === name)?.sha256;
        if (sha(leftTools) !== sha(rightTools)) {
          definitionNames.add(toolName(name));
          if (name === 'ZipCreate' && zipExclusionsOnly(x, y)) zipOrder++;
          check('catalogDefinitions', 'tools.' + toolName(name), sha(leftTools), sha(rightTools));
        }
      }
      check('catalogBytes', 'tools.sha256', x.toolsProof.sha256, y.toolsProof.sha256);
    }
    if (x.stream && y.stream) {
      check('sseBytes', 'sse.bytes', x.stream.bytes, y.stream.bytes);
      check('sse', 'sse.done', x.stream.done, y.stream.done);
      check('sse', 'sse.events', localIds(x.stream.events), localIds(y.stream.events));
    }
  }

  let i = 0, j = 0;
  while (i < left.length || j < right.length) {
    const x = left[i], y = right[j];
    if (x && y && weight(x,y) && score[i][j] === score[i+1][j+1] + weight(x,y)) {
      compareRequest(x,y); i++; j++;
    } else if (!y || (x && score[i+1][j] >= score[i][j+1])) {
      record('sequence', requestName(x), x, null, 'edt-only'); i++;
    } else {
      record('sequence', requestName(y), null, y, 'kent-only'); j++;
    }
  }
  for (const turn of [1,2,3]) {
    const calls = trace => trace.calls.filter(c => c.turn === turn).map(c => c.call.function);
    diff('modelCalls', 'turn[' + turn + '].calls', calls(a), calls(b));
  }
  // Only pair equal arguments, preserving repeated calls and the turn number.
  const remaining = b.pairs.slice();
  for (const p of a.pairs) {
    const index = remaining.findIndex(r => r.turn === p.turn && r.call.function.name === p.call.function.name &&
      sameArguments(r.call.function.arguments, p.call.function.arguments));
    if (index < 0) continue;
    const r = remaining.splice(index, 1)[0];
    matchedResults.push({ turn: p.turn, name: toolName(p.call.function.name), edt: number(p.q.n), kent: number(r.q.n) });
    const prefix = 'result.' + toolName(p.call.function.name);
    const leftResult = normalizedResult(p.result, rootLinks.edt);
    const rightResult = normalizedResult(r.result, rootLinks.kent);
    // Glob embeds its own timer inside JSON text. Account for it separately
    // only for two compact receipts. toolPosts still compares the raw text.
    if (p.call.function.name === 'Glob') {
      const x = globReceipt(leftResult), y = globReceipt(rightResult);
      if (x && y) {
        diff('timings', prefix + '.content.stats.duration_ms', x.stats.duration_ms, y.stats.duration_ms, p.q, r.q);
        x.stats.duration_ms = y.stats.duration_ms = 0;
        leftResult.content = JSON.stringify(x);
        rightResult.content = JSON.stringify(y);
      }
    }
    diff('toolResults', prefix, leftResult, rightResult, p.q, r.q);
    diff('timings', prefix + '.durationMs', p.result.durationMs, r.result.durationMs, p.q, r.q);
    diff('timings', prefix + '.details.duration_ms', p.result.details?.duration_ms, r.result.details?.duration_ms, p.q, r.q);
  }
  const firstTokens = report => report.stats.promptTokens[0] ?? null;
  first.promptTokens = { edt: firstTokens(a), kent: firstTokens(b) };
  const paths = [...details.values()].flat();
  return {
    complete: counts.incomplete === 0, projectLinksRebased: !!rootLinks.edt, ...(startupOnly && { startupOnly }),
    edt: a.stats, kent: b.stats, first, session: sessionReport,
    compared: { requests: matched, userTurns, results: matchedResults.length, matchedResults,
      unmatchedEdtResults: a.pairs.length - matchedResults.length,
      unmatchedKentResults: remaining.length },
    catalog: { differingDefinitions: [...definitionNames].sort(), differingPositions: [...orderPositions],
      exclusionOrderOnly: zipOrder, otherDefinitionChanges: counts.catalogDefinitions - zipOrder },
    headerDifferences,
    counts, paths, omittedPaths: Object.values(counts).reduce((sum, count) => sum + count, 0) - paths.length,
  };
}

function reference(data, key) {
  return present(data[key]) ? { ...data, [key]: '<ref>' } : data;
}
function globReceipt(result) {
  if (result?.status !== 'ok' || typeof result.content !== 'string') return;
  let data;
  try { data = JSON.parse(result.content); } catch { return; }
  if (Array.isArray(data?.items) && number(data.stats?.duration_ms) !== null &&
      JSON.stringify(data) === result.content) return data;
}
function normalizedResult(result, rootLink) {
  const r = reference({ ...result }, 'tool_call_id');
  const timing = (v, k) => Number.isFinite(v?.[k]) ? { ...v, [k]: '<duration>' } : v;
  const normalized = timing(r, 'durationMs');
  if (normalized.details) normalized.details = timing(normalized.details, 'duration_ms');
  if (rootLink && typeof normalized.details?.response_markdown === 'string') {
    normalized.details = { ...normalized.details,
      response_markdown: normalized.details.response_markdown.replaceAll(rootLink, 'href="edt-file://<project>/') };
  }
  return localIds(normalized);
}
function localIds(value) {
  const ids = new Map();
  if (value === undefined) return;
  return JSON.parse(JSON.stringify(value).replace(/<(?:id|session):\d+>/g, match => {
    if (!ids.has(match)) ids.set(match, match.split(':')[0] + ':' + (ids.size + 1) + '>');
    return ids.get(match);
  }));
}

function read(file) {
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim()).map(line => {
    try {
      const row = JSON.parse(line);
      if (type(row) === 'object') return row;
    } catch { /* an interrupted capture can leave a partial last line */ }
    return { event: 'invalid' };
  });
}

if (require.main === module) {
  try {
    const { values: args } = parseArgs({ options: { 'startup-only': { type: 'boolean' }, ...Object.fromEntries(
      ['edt', 'kent', 'session', 'out', 'edt-root', 'kent-root'].map(k => [k, { type: 'string' }])) } });
    const report = compare(read(args.edt), read(args.kent), args.session ? read(args.session) : [],
      { edt: args['edt-root'], kent: args['kent-root'] }, args['startup-only']);
    if (args.out) fs.writeFileSync(args.out, JSON.stringify(report, null, 2) + '\n');
    const { paths, ...summary } = report;
    console.log(JSON.stringify(args.out ? summary : report, null, 2));
    if (!report.complete) process.exitCode = 2;
  } catch {
    console.error('Invalid capture. Use --edt FILE --kent FILE [--session FILE] [--startup-only] [--edt-root DIR --kent-root DIR] [--out FILE].');
    process.exitCode = 1;
  }
}
module.exports = { compare };
