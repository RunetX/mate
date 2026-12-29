// Run through record.ps1. The same synthetic directory is used for all
// Java calls. Git is initialized only after the other handlers finish.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { capture, checkCatalog } = require('./record.cjs');
const dir = path.resolve('test/fixtures/edt-chat/reference');
const load = key => JSON.parse(fs.readFileSync(path.join(dir, key + '.json'), 'utf8'));
const catalog = load('catalog');

function verify(key, value) {
  const file = path.join(dir, key + '.json');
  const text = JSON.stringify(value, null, 2) + '\n';
  assert.doesNotMatch(text, /[a-z]:\\\\Users\\\\|AppData|kent-handlers-|KENT_TRACE_/i);
  if (process.argv.includes('--write')) fs.writeFileSync(file, text);
  else assert.deepEqual(value, load(key), key);
}

async function replay(key, project, scenario) {
  const { trace, tools } = await capture(project, { replay: scenario });
  checkCatalog(tools, catalog);
  assert.deepEqual(trace.sse, scenario.sse);
  console.log(key, 'calls', trace.calls.length, 'HTTP', trace.requests.length);
  return { calls: trace.calls, local: trace.results.map(r => ({ id: r.tool_call_id })), requests: trace.requests,
    outcomes: trace.outcomes, confirmations: trace.confirmations };
}

async function recorded(key, project) {
  const input = load('sse-' + key);
  // Tool echoes have anonymous payloads. The server processes accepted
  // GrepResources calls itself, so the IDE must return them as unknown.
  const results = input.sse.flat().filter(e => e.role === 'tool' && e.finished && e.content?.tool_call_id)
    .map(e => ({ role: 'tool', ...e.content }));
  verify('decisions-' + key, await replay(key, project, { ...input, results }));
}

// Repeat the same project SSE with real IDE output in place of redacted
// echoes. A call must match a Java probe by full argument object and name.
async function integrated(batches) {
  const scenario = load('sse-project');
  const samples = batches.filter(b => ['file', 'ide'].includes(b.group)).flatMap(b => b.rows);
  const calls = scenario.sse.flat().filter(e => e.role === 'assistant' && e.finished)
    .flatMap(e => e.content?.tool_calls ?? []);
  const results = [];
  for (const { id, function: fn } of calls) {
    if (fn.name === 'GrepResources') continue;
    const args = JSON.parse(fn.arguments);
    const row = samples.find(r => r.name === fn.name && require('node:util').isDeepStrictEqual(r.args, args));
    assert.ok(row, 'Missing real handler sample for ' + fn.name + ' ' + id);
    results.push({ ...structuredClone(row.result), tool_call_id: id });
  }
  assert.ok(results.some(r => r.content?.includes('TRACE_BSL_2f19')));
  verify('decisions-integrated', await replay('integrated', true, { ...scenario, results }));
}

function probes() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kent-handlers-'));
  const root = path.join(base, 'Demo');
  try {
    const module = 'src/CommonModules/Trace/Module.bsl';
    fs.mkdirSync(path.dirname(path.join(root, module)), { recursive: true });
    fs.writeFileSync(path.join(root, module), 'Процедура Тест()\n// NPL-754 TRACE_BSL_2f19\nКонецПроцедуры\n');
    fs.writeFileSync(path.join(root, '.project'), '<projectDescription><name>Demo</name></projectDescription>');
    for (const rel of fs.readdirSync(root, { recursive: true })) fs.utimesSync(path.join(root, rel), 1767225600, 1767225600);
    const samples = [];
    for (const name of ['Ide', 'File', 'Git']) {
      const dest = path.join(base, name + '.json');
      const caller = path.join(root, 'Caller.bsl');
      if (name === 'Ide') fs.writeFileSync(caller, 'Процедура Старт()\nТест();\nКонецПроцедуры\n' +
        'Процедура Повтор()\nДля Каждого Элемент Из Список Цикл\n  Проверка();\nКонецЦикла;\nКонецПроцедуры\n' +
        'Процедура Проверка()\nКонецПроцедуры\n', { flag: 'wx' });
      if (name === 'Git') {
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
        const git = args => execFileSync('git', args, { cwd: root, env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(base, 'empty.gitconfig') } });
        git(['init', '--template=', '-b', 'main']);
        git(['-c', 'core.autocrlf=false', 'add', '--', module]);
      }
      execFileSync(process.env.EDT_JAVA, ['-Duser.timezone=Europe/Moscow', '-cp', process.env.EDT_CP, path.join(__dirname, name + 'Probe.java'), root, dest],
        { stdio: 'inherit', timeout: 60000 });
      if (name === 'Ide') fs.unlinkSync(caller);
      const escaped = root.replace(/[\\\x60*_#[\](){}+.!-]/g, '\\$&');
      const canonical = s => s.replaceAll(escaped, 'C:\\\\Demo').replaceAll(root.replaceAll('\\', '\\\\'), 'C:\\\\Demo')
        .replaceAll(root, 'C:\\Demo').replaceAll(root.replaceAll('\\', '/').replace(':', '%3A'), 'C%3A/Demo')
        .replaceAll(root.replaceAll('\\', '/'), 'C:/Demo');
      const rows = JSON.parse(fs.readFileSync(dest, 'utf8'), (k, v) => typeof v === 'string' ? canonical(v) : v);
      for (const row of rows) {
        assert.equal(row.id, row.result.tool_call_id);
        assert.equal(typeof row.result.durationMs, 'number');
        row.result.durationMs = 3;
        // Map.of iteration order is randomized by the JVM.
        row.args = Object.fromEntries(Object.entries(row.args).sort(([a], [b]) => a.localeCompare(b, 'en')));
      }
      samples.push(...rows);
    }
    assert.equal(samples.length, new Set(samples.map(r => r.id)).size);
    return samples;
  } finally {
    // base is a newly allocated temporary directory, never an input path.
    if (path.dirname(base) === path.resolve(os.tmpdir()) && path.basename(base).startsWith('kent-handlers-')) {
      fs.rmSync(base, { recursive: true, force: true });
    }
  }
}

async function handlers() {
  const samples = probes();
  // Only the workspace example uses bindings supported by the local
  // interpreter throughout. Avoid importing Eclipse command execution guides.
  const manuals = JSON.parse(samples.find(r => r.id === 'ide-manual-exact').result.content).matched_scenarios;
  const manualFile = path.resolve('src/tools/edtManuals.json');
  assert.deepEqual(manuals.map(m => m.manual_id), ['workspace_projects']);
  if (process.argv.includes('--write')) fs.writeFileSync(manualFile, JSON.stringify(manuals, null, 2) + '\n');
  else assert.deepEqual(manuals, JSON.parse(fs.readFileSync(manualFile, 'utf8')));
  const batches = [];
  for (const group of ['empty', 'ide', 'file', 'zip', 'git']) {
    const rows = samples.filter(r => (r.id.endsWith('-empty') && r.name !== 'JGit' ? 'empty' : r.id.split('-')[0]) === group);
    assert.ok(rows.length);
    const tool_calls = rows.map(r => ({ id: r.id, function: { name: r.name, arguments: JSON.stringify(r.args) } }));
    const results = rows.map(r => r.result);
    const sse = [
      [{ role: 'user', uuid: 'user1', parent_uuid: null, finished: true },
        { role: 'assistant', uuid: 'a1', parent_uuid: 'user1', finished: true, content: { content: null, tool_calls } }],
      [{ role: 'assistant', uuid: 'a2', parent_uuid: 'a1', finished: true, content: { content: 'Готово.' } }],
    ];
    const { requests, calls, confirmations } = await replay(group, group !== 'empty', { turns: [2], sse, results,
      confirm: group === 'git' ? ['git-empty'] : [] });
    assert.deepEqual(calls.map(c => c.id), rows.filter(r => r.id !== 'git-unknown').map(r => r.id));
    const posts = requests.filter(r => r.body?.role === 'tool');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.content.length, rows.length);
    batches.push({ group, rows, confirmations, executed: calls.map(c => c.id), post: posts[0] });
  }
  assert.equal(batches.reduce((n, b) => n + b.rows.length, 0), samples.length);
  verify('handlers', batches);
  await integrated(batches);
}

async function main() {
  if (!process.argv.includes('--handlers-only')) {
    await recorded('empty', false);
    await recorded('project', true);
    await recorded('mixed', false);
  }
  if (!process.argv.includes('--streams-only')) await handlers();
}
main().catch(error => { console.error(String(error.stack || error).slice(0, 2500)); process.exitCode = 1; });
