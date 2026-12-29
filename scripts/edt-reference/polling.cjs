// Exercise the original page and both subagent timers on a shared clock.
// Navigation, message activity and elapsed time are inputs, not expected HTTP.
const assert = require('node:assert/strict');
const { setImmediate: flush } = require('node:timers/promises');

async function record(capture) {
  const scenarios = [];
  for (const project of [false, true]) {
    // Relative to the first /info. Ends taken from recheck-empty / recheck-project.
    const input = project
      ? { open: 5120, created: 10360, activity: [10633, 18580, 50114, 69160], ends: [42670, 91502] }
      : { open: 5203, created: 10584, activity: [10803, 24835, 39243], ends: [33264, 45783] };
    const times = [], queue = new Map();
    let time = 0, handle = 0, active = false;
    function later(fn, delay, interval = 0) {
      queue.set(--handle, { at: time + delay, fn, interval });
      return handle;
    }
    async function advance(end) {
      for (let i = 0; i < 100; i++) {
        const first = [...queue.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!first || first[1].at > end) { time = end; return; }
        const [id, task] = first;
        time = task.at;
        if (task.interval) task.at += task.interval;
        else queue.delete(id);
        task.fn();
        await flush();
      }
      throw Error('timer loop');
    }
    const sample = await capture(project, { earlyList: true, historyProbe: {
      prepare(window) {
        const start = window.Date.now();
        window.Date.now = () => start + time;
        const timeout = window.setTimeout.bind(window), interval = window.setInterval.bind(window);
        window.setTimeout = (fn, ms, ...args) => {
          if ((active || ms > 0) && /\.(schedulePoll|scheduleSubagentSection)\b/.test(Error().stack)) {
            return later(() => fn(...args), ms);
          }
          return timeout(fn, ms, ...args);
        };
        window.setInterval = (fn, ms, ...args) => ms === 40000
          ? later(() => fn(...args), ms, ms) : interval(fn, ms, ...args);
        for (const clear of ['clearTimeout', 'clearInterval']) {
          const original = window[clear].bind(window);
          window[clear] = id => id < 0 ? queue.delete(id) : original(id);
        }
      },
      reply() {},
      async run({ window, api, until, requests }) {
        active = true;
        const fetch = window.fetch;
        window.fetch = async (url, init) => {
          const response = fetch(url, init);
          if (url.endsWith('/info')) times.push(time);
          if (!url.endsWith('/subagents')) return response;
          times.push(time);
          const { action } = JSON.parse(init.body);
          assert.ok(['pending', 'list_children'].includes(action));
          return new Promise(resolve => later(() => resolve(Response.json({
            ok: true, data: { pending: [], children: [] },
          })), action === 'pending' ? 20060 : 52));
        };
        await advance(input.open);
        window.document.querySelector('.new-chat-btn').click();
        const page = () => api.componentRegistry.getActiveComponent();
        await until(() => page()?.chat && page()._subagentSectionRunning, 'blank chat');
        await advance(input.created);
        page().chat.uuid = 'chat';
        for (const at of input.activity) {
          await advance(at);
          page().subagentService.nudge();
        }
        await advance(input.ends.at(-1));
        const wire = requests.filter(r => /\/(info|subagents)$/.test(r.url));
        assert.equal(wire.length, times.length);
        assert.equal(wire.filter(r => r.body?.action === 'pending').length, project ? 4 : 0);
        assert.equal(wire.filter(r => r.body?.action === 'list_children').length, project ? 2 : 1);
        assert.equal(wire.filter(r => r.url.endsWith('/info')).length, project ? 3 : 2);
        return { project, input, times, requests: wire };
      },
    } });
    scenarios.push(sample);
  }
  return scenarios;
}
module.exports = { record };
