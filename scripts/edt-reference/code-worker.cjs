// Offline browser worker adapter. Only the reviewed Code worker and its static
// dependencies can load here. Test snippets are evaluated in its own QuickJS.
'use strict';
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');

const entry = 'code-mode.worker.a9c906ac.js';
const wasm = 'emscripten-module.073c172e.wasm';
const digests = {
  [entry]: '3619799824d27da33bb2268df4c77f14ad30a906b38790a99f220ac2df419f08',
  'code-mode.worker.b08abb92.js': 'e8be2149a788b1b14c893db57a874153cf07711ad7d70d384c0aca7b50c881bd',
  'ffi.7d5b12af.js': '8540368af0556d2db9b480bbcffe8d7e2f9efb02f9c8c3f62d483e78c2bd1be4',
  'emscripten-module.browser.06e05cfd.js': 'b500e085ff4d82d9371e1ed8a692427e7700a59248fbd6917a4c57dd47827804',
  [wasm]: '105c3bed22d457e43e3d1c3c1c6959fda62a8fe06f0fc8a985303c3a2be72232',
  'module-ES6BEMUI.e1a00af2.js': '2cd035c16a4d786c26a30da0e6131877a07877e1855a1ca2bee0b110fd43da24',
};

function codeWorker(directory) {
  const base = 'https://code.1c.ai/chat/';
  const files = new Map(Object.entries(digests).map(([file, digest]) => {
    const bytes = fs.readFileSync(path.join(directory, file));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), digest, file);
    return [base + file, bytes];
  }));
  return class Worker {
    constructor(url, options) {
      assert.equal(url, base + entry);
      assert.equal(options.name, 'workmate-code-mode');
      const load = spec => {
        const name = new URL(spec, base).href;
        assert.ok(files.has(name) && name.endsWith('.js'), name);
        vm.runInContext(files.get(name).toString('utf8'), context, { filename: name, timeout: 2000 });
      };
      const context = vm.createContext({
        WorkerGlobalScope: class {}, URL, TextEncoder, TextDecoder, setTimeout, clearTimeout,
        importScripts: load,
        fetch: async uri => {
          assert.equal(String(uri), base + wasm);
          return new Response(files.get(base + wasm), { headers: { 'Content-Type': 'application/wasm' } });
        },
        postMessage: data => queueMicrotask(() => this.onmessage?.({ data: structuredClone(data) })),
      });
      context.self = context;
      this.postMessage = data => queueMicrotask(() => context.onmessage?.({ data: structuredClone(data) }));
      this.terminate = () => { context.onmessage = this.onmessage = null; };
      load(url);
    }
  };
}
module.exports = { codeWorker };
