// Run through record.ps1. Isolate each probe in its own copy of Demo.
process.env.TZ = 'Europe/Moscow';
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
  // GrepResources and ReadResource calls itself. The IDE returns them as unknown.
  const results = input.sse.flat().filter(e => e.role === 'tool' && e.finished && e.content?.tool_call_id)
    .map(e => ({ role: 'tool', ...e.content }));
  verify('decisions-' + key, await replay(key, project, { ...input, results }));
  if (key === 'installed-empty') {
    verify('decisions-title-retry', await replay('title-retry', project, { ...input, results, titleFailures: 2 }));
  }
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
  const samples = ['Ide', 'File', 'Mutation', 'Git', 'External', 'Visual', 'Metadata'].flatMap(name => probe(name));
  assert.equal(samples.length, new Set(samples.map(r => r.id)).size);
  return samples;
}

function probe(name, ...args) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kent-handlers-'));
  const root = path.join(base, 'Demo');
  try {
    const module = 'src/CommonModules/Trace/Module.bsl';
    fs.mkdirSync(path.dirname(path.join(root, module)), { recursive: true });
    fs.writeFileSync(path.join(root, module), 'Процедура Тест()\n// NPL-754 TRACE_BSL_2f19\nКонецПроцедуры\n');
    fs.writeFileSync(path.join(root, '.project'), '<projectDescription><name>Demo</name></projectDescription>');
    for (const rel of fs.readdirSync(root, { recursive: true })) fs.utimesSync(path.join(root, rel), 1767225600, 1767225600);
    if (name === 'Ide') {
      const dir = path.join(root, '.workmate/skills/trace');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: Trace\ndescription: Read the BSL module\n---\nInspect Trace.\n');
    }
    const dest = path.join(base, name + '.json');
    const caller = path.join(root, 'Caller.bsl');
    if (name === 'Ide') fs.writeFileSync(caller, 'Процедура Старт()\nТест();\nКонецПроцедуры\n' +
      'Процедура Повтор()\nДля Каждого Элемент Из Список Цикл\n  Проверка();\nКонецЦикла;\nКонецПроцедуры\n' +
      'Процедура Проверка()\nКонецПроцедуры\n', { flag: 'wx' });
    let env = process.env;
    const git = args => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', windowsHide: true }).trim();
    if (name === 'Git') {
      env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
        HOME: base, USERPROFILE: base, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(base, 'empty.gitconfig') };
      git(['init', '--template=', '-b', 'main']);
      git(['config', 'user.name', 'Demo Author']);
      git(['config', 'user.email', 'demo@example.invalid']);
      git(['-c', 'core.autocrlf=false', 'add', '--', module]);
    }
    execFileSync(process.env.EDT_JAVA, ['-Duser.timezone=Europe/Moscow', '-cp', process.env.EDT_CP, path.join(__dirname, name + 'Probe.java'), root, dest, ...args],
      { stdio: 'inherit', timeout: 60000, env });
    if (name === 'Ide') fs.unlinkSync(caller);
    const escaped = root.replace(/[\\\x60*_#[\](){}+.!-]/g, '\\$&');
    const canonical = s => s.replaceAll(escaped, 'C:\\\\Demo').replaceAll(root.replaceAll('\\', '\\\\'), 'C:\\\\Demo')
      .replaceAll(root, 'C:\\Demo').replaceAll(root.replaceAll('\\', '/').replace(':', '%3A'), 'C%3A/Demo')
      .replaceAll(root.replaceAll('\\', '/'), 'C:/Demo');
    const rows = JSON.parse(fs.readFileSync(dest, 'utf8'), (k, v) => typeof v === 'string' ? canonical(v) : v);
    if (name === 'Git') {
      assert.equal(git(['rev-list', '--count', 'HEAD']), '1');
      assert.equal(git(['log', '-1', '--format=%an <%ae> %s']), 'Demo Author <demo@example.invalid> NPL-754: trace');
      assert.deepEqual(git(['ls-tree', '-r', '--name-only', 'HEAD']).split('\n'), ['.project', module]);
      // The commit timestamp changes the object ID. Bind the sole short ID to
      // the actual HEAD before replacing it in both fields of the Java reply.
      const head = git(['rev-parse', 'HEAD']).slice(0, 7);
      const reply = rows.find(row => row.id === 'git-commit-init').result;
      const replaceHead = text => {
        assert.ok(text.includes('[main ' + head + ']'));
        return text.replace('[main ' + head + ']', '[main 1111111]');
      };
      reply.content = replaceHead(reply.content);
      reply.details.response_markdown = replaceHead(reply.details.response_markdown);
    }
    for (const row of rows) {
      assert.equal(row.id, row.result.tool_call_id);
      assert.equal(typeof row.result.durationMs, 'number');
      row.result.durationMs = 3;
      // Map.of iteration order is randomized by the JVM.
      row.args = Object.fromEntries(Object.entries(row.args).sort(([a], [b]) => a.localeCompare(b, 'en')));
    }
    return rows;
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
  const help = samples.filter(r => r.id.startsWith('metadata-help-')).map(r => JSON.parse(r.result.content));
  const helpFile = path.resolve('src/tools/edtMetadataHelp.json');
  assert.deepEqual(help.map(h => h.operation), ['addObjectAttribute', 'addTabularSection',
    'addTabularSectionAttribute', 'addEnumValue', 'addRegisterField']);
  if (process.argv.includes('--write')) fs.writeFileSync(helpFile, JSON.stringify(help, null, 2) + '\n');
  else assert.deepEqual(help, JSON.parse(fs.readFileSync(helpFile, 'utf8')));
  const batches = [];
  for (const group of ['empty', 'ide', 'file', 'zip', 'git', 'archive', 'mutation', 'markers', 'shell', 'visual', 'external', 'metadata']) {
    const rows = samples.filter(r => {
      if (r.id.startsWith('ide-shell')) return group === 'shell';
      if (/^(?:file|ide)-.*-empty$/.test(r.id)) return group === 'empty';
      return r.id.split('-')[0] === group;
    });
    assert.ok(rows.length);
    const tool_calls = rows.map(r => ({ id: r.id, function: { name: r.name, arguments: JSON.stringify(r.args) } }));
    const results = rows.map(r => r.result);
    const rounds = group === 'shell' ? [tool_calls.slice(0, 1), tool_calls.slice(1)] : [tool_calls];
    const sse = [...rounds, null].map((batch, i) => [
      ...i ? [] : [{ role: 'user', uuid: 'user1', parent_uuid: null, finished: true }],
      { role: 'assistant', uuid: 'a' + (i + 1), parent_uuid: i ? 'a' + i : 'user1', finished: true,
        content: batch ? { content: null, tool_calls: batch } : { content: 'Готово.' } },
    ]);
    const { requests, calls, confirmations } = await replay(group, group !== 'empty', { turns: [sse.length], sse, results,
      debugAccess: group === 'ide', confirm: rows.map(r => r.id) });
    assert.deepEqual(calls.map(c => c.id), rows.filter(r => r.id !== 'git-unknown').map(r => r.id));
    const posts = requests.filter(r => r.body?.role === 'tool');
    assert.equal(posts.length, rounds.length);
    assert.equal(posts.flatMap(p => p.body.content).length, rows.length);
    batches.push({ group, rows, confirmations, executed: calls.map(c => c.id), post: posts[0],
      ...(posts[1] && { continuation: posts[1] }) });
  }
  assert.equal(batches.reduce((n, b) => n + b.rows.length, 0), samples.length);
  verify('handlers', batches);
  await integrated(batches);
}

async function main() {
  if (!process.argv.includes('--handlers-only')) {
    await recorded('empty', false);
    await recorded('project', true);
    await recorded('installed-empty', false);
    await recorded('installed-project', true);
    await recorded('mixed', false);
  }
  if (!process.argv.includes('--streams-only')) await handlers();
  if (!process.argv.includes('--handlers-only')) {
    const { cases, scenario, planWrite } = require('./web-tools.cjs');
    const web = [];
    for (const [key, inputs] of cases) web.push(await scenario(key, inputs));
    web.push(await planWrite(load('handlers')));
    if (process.argv.includes('--streams-only')) {
      verify('web-tools', web.concat(load('web-tools').filter(s => s.key === 'plan-file')));
      return;
    }
    web.push(await require('./web-tools.cjs').planFiles(probe('Mutation', 'plan')));
    verify('web-tools', web);
    console.log('Web tool scenarios:', web.length);
  }
}
main().catch(error => { console.error(String(error.stack || error).slice(0, 2500)); process.exitCode = 1; });
