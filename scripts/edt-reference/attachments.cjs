// Read server snapshots with the shipped ChatClient. No actual file is sent.
const assert = require('node:assert/strict');

async function record(capture) {
  const message = (uuid, parent_uuid, instruction, ...ids) => ({
    role: 'user', uuid, parent_uuid, content: { content: { instruction }, attachments: ids.map(uuid => ({ uuid })) },
  });
  const history = { uuid: 'chat', title: 'Files', skill_name: 'custom', create_time: '2026-01-01T00:00:00Z',
    messages: [message('first', null, 'Проверить', 'note', 'absent'),
      message('second', 'first', '[Pasted block #2.txt] [Вставлено ~10 строк #3]', 'note', 'block')] };
  const replies = { note: 'report.txt', block: 'file.txt', absent: 'retry.txt' };
  const steps = [];
  let now = Date.now(), missing = true;
  return capture(true, { historyProbe: {
    prepare(window) { window.Date.now = () => now; },
    reply(url) {
      if (url.pathname.endsWith('/conversations/chat')) return Response.json(history);
      if (!url.pathname.includes('/attachments/')) return;
      const id = url.pathname.split('/').pop();
      if (id === 'absent' && missing) {
        missing = false;
        return Response.json({ error_type: 'resource_not_found' }, { status: 404 });
      }
      assert.ok(replies[id]);
      return Response.json({ uuid: id, status: 'ready', filename: replies[id] });
    },
    async run({ api, requests, until }) {
      for (const [action, elapsed] of [['load', 0], ['cached', 299999], ['expired', 1], ['retry', 300000]]) {
        now += elapsed;
        const chat = await api.chatClient.loadChat('chat');
        await until(() => chat.messages.every(m => m.attachmentsInfo?.length === 2), action);
        steps.push({ action, elapsed, requests: requests.splice(0),
          names: Array.from(chat.messages, m => Array.from(m.attachmentsInfo, a => a.filename)) });
      }
      assert.deepEqual(steps.map(s => s.requests.length), [5, 0, 3, 2]);
      return { history, replies, steps };
    },
  } });
}
module.exports = { record };
