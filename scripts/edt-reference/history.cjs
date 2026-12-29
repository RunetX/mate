// Exercise the shipped ChatList component and transport with a synthetic history.
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const workspaces = ['w1', 'w2'].map(uuid => ({ uuid, name: uuid, conversations_total: 3 }));
const initial = { uuids: ['w2', 'w2', ''], noWorkspace: false };
const created = '2026-01-01T00:00:00Z';

async function record(capture) {
  let pages = false;
  let refresh;
  return capture(true, { historyProbe: {
    prepare(window) {
      window.localStorage.setItem('cgw-workspace-filter', JSON.stringify(initial));
      const interval = window.setInterval.bind(window);
      window.setInterval = (fn, ms, ...args) => {
        if (ms === 25000) refresh = () => fn(...args);
        return interval(fn, ms, ...args);
      };
    },
    reply(url) {
      if (url.pathname.endsWith('/workspaces')) return Response.json({
        workspaces, no_workspace_total: 2, current_workspace_uuid: 'w1',
      });
      if (pages && url.pathname.endsWith('/conversations/')) {
        const offset = Number(url.searchParams.get('offset'));
        const conversations = Array.from({ length: offset === 0 ? 101 : offset === 101 ? 401 : 3 }, (_, i) =>
          ({ uuid: 'chat-' + (offset + i), skill_name: 'custom', title: 'Search', create_time: created }));
        if (!offset) conversations.push({ ...conversations[0], uuid: 'pinned', ui_group: 'pinned' },
          { ...conversations[0], uuid: 'system', skill_name: 'system' });
        return Response.json({ conversations });
      }
    },
    async run({ window, api, until, requests, boot, startup }) {
      const doc = window.document, client = api.chatClient;
      const steps = [];
      const save = action => steps.push({ action, requests: requests.splice(0) });
      doc.querySelector('.list-workspace-filter-btn').click();
      const options = () => doc.querySelectorAll('.workspace-filter-row input');
      await until(() => options().length === 3, 'workspace options');
      assert.equal(options()[1].checked, true);
      save('options');
      for (const [action, index] of [['both', 0], ['include-empty', 2], ['remove-second', 1], ['empty', 0], ['reset', -1]]) {
        if (index === -1) doc.querySelector('.workspace-filter-reset').click();
        else options()[index].click();
        await until(() => requests.some(r => r.url.includes('/folders')), action);
        await delay(10);
        save(action);
        if (action === 'include-empty') {
          await client.loadArchivedChats();
          save('archived');
          await client.loadWorkspaceFilterOptions();
          save('selected');
          client.setSessionId('S:next');
          await until(() => !client._loadChatsInFlight, 'changed session');
          save('session');
        }
      }
      pages = true;
      await Promise.all([client.loadChats(), client.loadFolders()]);
      save('initial-page');
      for (const key of ['next', 'last', 'exhausted']) {
        await client.loadMoreChats();
        save(key);
      }
      refresh();
      await until(() => requests.length >= 2, 'quiet refresh');
      save('quiet');
      return { boot: [...boot, ...startup], steps };
    },
  } });
}
module.exports = { record };
