// Project the guarded test hosts' JSONL recordings onto a fixed schema.
// Never copy request bodies, local paths, ids, marker text or arbitrary error strings.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const allowed = new Set([...require('../../test/fixtures/edt-chat/original-names.json'),
  'GrepResources', 'mcp__knowledge-hub__Search_ITS']);
function summarize(file) {
  const events = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).map(s => JSON.parse(s));
  const all = name => events.filter(e => e.event === name);
  const posts = all('http').filter(e => ['user', 'tool'].includes(e.role));
  const users = posts.filter(e => e.role === 'user');
  const replies = all('ui').filter(e => e.role === 'assistant' && e.chars > 0);
  const branch = all('branch');
  // The JS bridge reports unknown server calls before local ones. Rejoin
  // those two ordered lists using the actual status sequence of each POST.
  const calls = [], pending = [];
  for (const e of events) {
    if (e.event === 'execution') pending.push(e);
    if (e.event !== 'http' || e.role !== 'tool') continue;
    for (const status of e.statuses) {
      const i = pending.findIndex(c => c.turn === e.turn && c.status === status);
      assert.ok(i >= 0, 'Tool status missing from bridge log');
      calls.push(...pending.splice(i, 1));
    }
    assert.equal(pending.length, 0);
  }
  assert.equal(pending.length, 0);
  const tools = calls.map(e => {
    assert.ok(Number.isInteger(e.turn) && e.turn >= 0 && e.turn < 3);
    assert.ok(['ok', 'accepted', 'error', 'rejected'].includes(e.status));
    return [e.turn + 1, allowed.has(e.name) ? e.name : 'other', e.status];
  });
  const tokens = all('assistant')[0]?.prompt_tokens;
  const statuses = all('status');
  assert.ok(statuses.every(e => Number.isInteger(e.code) && e.code >= 100 && e.code < 600));
  return {
    complete: all('done').some(e => e.users === 3) && users.length === 3 && replies.length === 3,
    users: users.length, replies: replies.length, promptTokens: Number.isSafeInteger(tokens) ? tokens : null,
    markerInUser: users.some(e => e.marker === true),
    markerPosts: posts.filter(e => e.role === 'tool' && e.marker === true).length,
    markerReplies: replies.filter(e => e.marker === true).length,
    branchErrors: !posts.length || branch.length !== posts.length ? null :
      branch.filter(e => e.parentMatch !== true || e.idsMatch === false || e.ordered === false).length,
    httpErrors: statuses.filter(e => e.code >= 400).map(e => e.code),
    stopped: all('broker-stop').length > 0, duplicateToken: statuses.some(e => e.duplicate === true),
    tools,
  };
}
const [date, kentEmpty, kentProject, webEmpty, ...attempts] = process.argv.slice(2);
assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
assert.ok(attempts.length > 0);
const summary = { date, kent: { empty: summarize(kentEmpty), project: summarize(kentProject) },
  web: { empty: summarize(webEmpty), projectAttempts: attempts.map(summarize) } };
fs.writeFileSync(path.resolve('test/fixtures/edt-chat/reference/live-summary.json'), JSON.stringify(summary, null, 2) + '\n');
