import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import { transform } from 'sucrase';
import type { RegisteredTool, ToolRegistry } from './registry';

// Only text crosses between the QuickJS heap and Node. The guest never receives
// a Node object, a native callback, a file handle or the host's module loader.
const guest = `
  const tools = Object.create(null), pending = new Map(), queue = [], logs = [];
  let id = 0, done = false, result, failure;
  const log = (...args) => {
    if (logs.length < 100) logs.push(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ').slice(0,2048));
  };
  const console = {log, warn:log, error:log};
  const listTools = () => Object.keys(catalog);
  const describeTool = name => catalog[name];
  const callTool = (name, args = {}, raw = false) => new Promise((resolve, reject) => {
    if (++id > 20) return reject(Object.assign(Error('Tool call limit'), {kind:'limit'}));
    pending.set(id, {resolve,reject,raw});
    queue.push({id,name,args});
  });
  for (const name of listTools()) {
    tools[name] = args => callTool(name,args);
    tools[name].raw = args => callTool(name,args,true);
  }
  tools.safe = async (name,args) => {
    try { return {ok:true,data:await callTool(name,args)} }
    catch(e) { return {ok:false,kind:e.kind || 'error',message:String(e.message)} }
  };
  function answer(id,ok,text,kind) {
    const p=pending.get(id);
    pending.delete(id);
    if(!ok) return p.reject(Object.assign(Error(text),{kind}));
    let data=text;
    if(!p.raw) try { data=JSON.parse(text) } catch {}
    p.resolve(data);
  }
  function snapshot() {
    return JSON.stringify({done, result, failure, logs, requests:queue.splice(0)});
  }
`;

// Restrict Code to local, non-interactive reads. In particular, no recursion,
// command execution, debug API, network, approval dialogs or nested edits.
const nested = new Set(['Read', 'Glob', 'SearchText', 'GetCallHierarchy', 'GetMarkers',
  'GetProjects', 'GetVisualContext', 'NavigationHistory', 'GetCommands', 'GetCommandCategories',
  '1C_GetObject', '1C_Find', 'LocalChanges', 'LocalHistory', 'ZipList', 'ZipRead', 'GetProfilingHistory']);

export const missingCode = 'Code: \x60code\x60 parameter is required.';

export function multiTool(registry: ToolRegistry, permitted: () => boolean,
  conversationTools?: () => Promise<string[]>): RegisteredTool['execute'] {
  return async (args, ctx) => {
    const names = await conversationTools?.().catch((): string[] => []);
    ctx.signal?.throwIfAborted();
    if (typeof args.code !== 'string' || !args.code.trim()) throw Error(missingCode);
    if (args.code.length > 65536 ||
        ![undefined, 'js', 'ts'].includes(args.language as string)) throw Error('Ожидается фрагмент JS или TS до 64 КБ.');
    const timeout = Number(args.timeout_ms ?? 60000);
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60000) throw Error('Неверный timeout_ms.');
    const end = Date.now() + timeout;
    const signal = AbortSignal.any([...(ctx.signal ? [ctx.signal] : []), AbortSignal.timeout(timeout)]);
    const code = args.language === 'ts' ? transform(args.code, { transforms: ['typescript'] }).code : args.code;
    // A conversation can restrict the guest catalog but never grant new capabilities.
    const specs = registry.getClientToolDefinitions().filter(t => nested.has(t.name) &&
      registry.isReadOnly(t.name) && (!names?.length || names.includes(t.name)));
    const catalog = Object.fromEntries(specs.map(({ name, description, parameters }) => [name, { description, parameters }]));
    const engine = await newQuickJSWASMModuleFromVariant(variant);
    const vm = engine.newContext();
    vm.runtime.setMemoryLimit(32 * 1024 * 1024);
    vm.runtime.setMaxStackSize(512 * 1024);
    let cpuEnd = 0, calls = 0;
    const interrupted = () => signal.aborted || Date.now() >= end || Date.now() >= cpuEnd;
    vm.runtime.setInterruptHandler(interrupted);
    const evaluate = (script: string, read = false) => {
      const out = vm.evalCode(script, 'snippet.js', { type: 'global' });
      if (out.error) {
        out.error.dispose();
        throw Error(interrupted() ? 'Code timeout' : 'Code: ошибка JavaScript или превышено ограничение памяти.');
      }
      try {
        if (!read) return '';
        if (vm.typeof(out.value) !== 'string') throw Error('Неверный ответ Code.');
        const s = vm.getString(out.value);
        if (s.length > 1024 * 1024) throw Error('Превышен объём результата Code.');
        return s;
      } finally { out.value.dispose(); }
    };
    try {
      cpuEnd = Date.now() + 1000;
      evaluate('const catalog = ' + JSON.stringify(catalog) + ';\n' + guest +
        '\n(async()=>{\n' + code + '\n})().then(v=>{result=v;done=true},e=>{failure=String(e);done=true});void 0;');
      for (;;) {
        if (interrupted()) throw Error('Code timeout');
        const jobs = vm.runtime.executePendingJobs(100);
        if (jobs.error) {
          jobs.error.dispose();
          throw Error(interrupted() ? 'Code timeout' : 'Code: ошибка выполнения.');
        }
        const snapshot = JSON.parse(evaluate('snapshot()', true));
        if (snapshot.done) return {
          status: snapshot.failure === undefined ? 'ok' : 'error',
          content: JSON.stringify({ result: snapshot.result ?? null, logs: snapshot.logs, error: snapshot.failure }),
        };
        if (!Array.isArray(snapshot.requests) || (!snapshot.requests.length && !jobs.value)) throw Error('Code: unresolved promise.');
        for (const req of snapshot.requests) {
          if (++calls > 20) throw Error('Code: tool call limit.');
          if (!Number.isSafeInteger(req.id) || typeof req.name !== 'string' || !req.args ||
              typeof req.args !== 'object' || Array.isArray(req.args)) throw Error('Invalid Code tool arguments.');
          signal.throwIfAborted();
          const approved = permitted() && Object.hasOwn(catalog, req.name) && registry.isReadOnly(req.name);
          const value = approved
            ? await registry.executeToolCall({ id: 'nested-' + calls, function: {
              name: req.name, arguments: JSON.stringify(req.args),
            } }, { workspaceRoot: ctx.workspaceRoot, signal })
            : { status: 'permission_required', content: 'permission_required' };
          signal.throwIfAborted();
          let content = 'plain_content' in value && value.plain_content !== undefined ? value.plain_content : value.content ?? '';
          if (content.length > 1024 * 1024) throw Error('Code: oversized tool result.');
          cpuEnd = Date.now() + 1000;
          // Never let guest code copy the talks session into logs or local transcripts.
          if (req.name === 'GetProjects' && value.status === 'ok') {
            content = JSON.stringify(JSON.parse(content), (key, v) => key === 'session_id' ? undefined : v);
          }
          const params = [req.id, value.status === 'ok', content, value.status];
          evaluate('answer(...' + JSON.stringify(params) + ');void 0;');
        }
      }
    } finally { vm.dispose(); }
  };
}
