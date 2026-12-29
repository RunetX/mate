// Exercise ChatPage's real retry loop. Only its own delays are shortened.
const assert = require('node:assert/strict');

async function record(capture) {
  const cases = {
    refresh: [[401, 'invalid_session', 'S:next'], [403, 'session_not_found', 'S:last'], [200]],
    limited: [[403, 'no_session', 'S:next'], [403, 'user_session_conflict', 'S:last'], [401], [200]],
    timeout: [[403, 'invalid_session'], [200]],
    denied: [[403, 'access_denied'], [404], [408], [429], [503], [200]],
    failed: [[404], [404], [404], [404]],
  };
  const rows = [];
  let active;
  return capture(true, { historyProbe: {
    prepare(window) {
      const later = window.setTimeout.bind(window);
      window.setTimeout = (fn, ms, ...args) => {
        // The IDE tool bridge also sets a 10 s timeout. Leave it untouched.
        if (active && ms >= 500 && /\._(waitForSessionRefresh|loadChatWithRetry|scheduleLoadBgRetry)\b/.test(Error().stack)) {
          active.waits.push(ms);
          const session = active.responses[active.step - 1]?.[2];
          if (session && ms === 10000) {
            queueMicrotask(() => window.chatApi.chatClient.setSessionId(session));
          }
          return later(fn, 0, ...args);
        }
        return later(fn, ms, ...args);
      };
    },
    reply(url) {
      if (!active || url.pathname !== '/chat_api/v1/conversations/chat') return;
      const [status, error_type] = active.responses[active.step++];
      return status === 200 ? Response.json({ uuid: 'chat', messages: [], title: 'Test', skill_name: 'custom',
        create_time: '2026-01-01T00:00:00Z' }) : Response.json({ error_type, error: 'Test' }, { status });
    },
    async run({ api, until, requests }) {
      await api.router.load('/chat-page/chat');
      const component = () => api.componentRegistry.getActiveComponent();
      await until(() => component()?.chat?.uuid === 'chat' && !component().loadRetrying, 'chat page');
      const page = component();
      for (const [id, responses] of Object.entries(cases)) {
        api.chatClient.setSessionId('S:test');
        await until(() => !api.chatClient._loadChatsInFlight, 'initial session');
        requests.length = 0;
        active = { id, responses, step: 0, waits: [] };
        await page._loadChatWithRetry([], true);
        await until(() => active.step >= responses.length, id);
        if (responses.at(-1)[0] === 200) await until(() => !page.loadError, 'loaded ' + id);
        assert.equal(active.step, responses.length);
        rows.push({ id, responses, waits: active.waits, error: page.loadError?.status ?? null,
          requests: requests.filter(r => r.url.includes('/conversations/')) });
        active = null;
      }
      return rows;
    },
  } });
}

module.exports = { record };
