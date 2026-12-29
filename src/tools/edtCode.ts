import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { setTimeout as sleep } from 'node:timers/promises';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';
import { transform } from 'sucrase';
import type { RegisteredTool, ToolRegistry } from './registry';

// Only text crosses between the QuickJS heap and Node. The guest never receives
// a Node object, a native callback, a file handle or the host's module loader.
const guest = `
  const tools = Object.create(null), pending = new Map(), queue = [], logs = [];
  const completed = [];
  let id = 0, dispatched = 0, done = false, result, failure;
  const log = level => (...args) => {
    const text = args.map(a => {
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch { return String(a); }
    }).join(' ');
    if (logs.length < 100) logs.push({level,text:text.length > 16384 ? text.slice(0,16384)+'\\n…[truncated]' : text});
  };
  const console = {log:log('log'), info:log('log'), debug:log('log'), warn:log('warn'), error:log('error')};
  const listTools = () => Object.freeze(Object.keys(catalog));
  const describeTool = name => Object.hasOwn(catalog,name) ? JSON.parse(JSON.stringify(catalog[name])) : null;
  function callTool(name, args = {}, raw = false) {
    const call = ++id;
    const stack = String(new Error().stack || '').split('\\n')
      .filter(line => line.includes('code-mode.js:')).slice(0,2)
      .map(line => line.trim().replace(/code-mode\\.js:(\\d+):/g, (_, n) => 'snippet:' + Math.max(1,n-4) + ':'))
      .join('\\n');
    let encoded;
    try { encoded = JSON.stringify(args) }
    catch (e) { throw Error('Arguments are not JSON-serializable: ' + e); }
    return new Promise((resolve, reject) => {
      const fail = (message, kind) => reject(Object.assign(Error(message), {
        __sandboxKind:kind, __sandboxCall:call, __sandboxTool:name, __sandboxArgs:encoded, __sandboxStack:stack
      }));
      if (!Object.hasOwn(catalog,name)) return fail('Tool "' + name + '" is not available in code mode', 'unknown_tool');
      if (dispatched >= 20) return fail('Code mode allows at most 20 tool calls per snippet', 'limit_tool_calls');
      ++dispatched;
      pending.set(call, {resolve,fail,raw,name});
      queue.push({id:call,name,args:JSON.parse(encoded || '{}')});
    });
  }
  for (const name of listTools()) {
    tools[name] = args => callTool(name,args);
    tools[name].raw = args => callTool(name,args,true);
  }
  callTool.raw = (name,args) => callTool(name,args,true);
  tools.safe = (tool,args) => callTool(tool,args).then(
    data => ({ok:true,tool,data}),
    e => ({ok:false,tool,call:e.__sandboxCall,kind:e.__sandboxKind || 'tool_error',message:String(e.message)}));
  Object.freeze(tools);
  function answer(id,ok,text,kind) {
    const p=pending.get(id);
    pending.delete(id);
    if(!ok) return p.fail(text, kind);
    completed.push('#' + id + ' ' + p.name + ' ok');
    let data=text;
    if(!p.raw) try { data=JSON.parse(text) } catch {}
    p.resolve(data);
  }
  function snapshot() {
    return JSON.stringify({done, result, failure, logs, requests:queue.splice(0)});
  }
  function describeError(e) {
    const reason=String(e?.message || e);
    const stack=String(e?.stack ?? '').trim();
    const kind = e?.__sandboxKind || 'exception';
    let message;
    if (e?.__sandboxCall) {
      message='Snippet failed at call #' + e.__sandboxCall + ': tools[' + JSON.stringify(e.__sandboxTool) + ']' +
        (e.__sandboxStack ? '\\n'+e.__sandboxStack : '') + '\\nargs: ' + (e.__sandboxArgs || '{}') +
        '\\nkind: ' + kind + '\\nmessage: ' + reason;
    } else message='Snippet failed: '+reason+(stack && !stack.includes(reason) ? '\\n'+stack : '');
    if (completed.length) message += '\\nCompleted calls before failure: ' + completed.join(', ');
    return {kind,message};
  }
`;

// Preserve the worker's virtual source locations. The first user line is line 5
// and the async wrappers are visible in QuickJS diagnostics.
function snippet(code: string) {
  return `
            (async () => {
                try {
                    const output = await (async () => {
${code}
                    })();
                    try {
                        result = JSON.parse(JSON.stringify(output ?? null));
                    } catch (e) { failure = {kind:'serialization',message:'Result is not JSON-serializable: '+e}; }
                } catch (e) {
                    failure = describeError(e);
                }
                done = true;
            })();`;
}

// Restrict Code to local, non-interactive reads. In particular, no recursion,
// command execution, debug API, network, approval dialogs or nested edits.
const nested = new Set(['Read', 'Glob', 'SearchText', 'GetCallHierarchy', 'GetMarkers',
  'GetProjects', 'GetVisualContext', 'NavigationHistory', 'GetCommands', 'GetCommandCategories',
  '1C_GetObject', '1C_Find', 'LocalChanges', 'LocalHistory', 'ZipList', 'ZipRead', 'GetProfilingHistory']);

const defaults = { timeoutMs: 60_000, maxToolCalls: 20, maxOutputChars: 8_000 };
type Line = { level: 'log' | 'warn' | 'error'; text: string };
type Failure = { kind: string; message: string };

function receipt(language: string, timeoutMs: number, duration: number, calls: object[], logs: Line[],
  value: unknown, failure?: Failure, validation = false) {
  // The worker clips the JSON text before posting its value to CodeRunner.
  // The web client serializes that value again and applies its own output cap.
  let content = failure?.message ?? JSON.stringify(value ?? null);
  const truncated = !failure && content.length > defaults.maxOutputChars;
  if (truncated) {
    const preview = JSON.stringify(content.slice(0, defaults.maxOutputChars) + '\n…[truncated]');
    content = preview.slice(0, defaults.maxOutputChars) + '\n…[output truncated]';
  }
  if (logs.length) content += '\n\n[console]\n' + logs.map(line => line.level + ': ' + line.text).join('\n').slice(0, 4000);
  const codeDetails = {
    code_mode: true, language, duration_ms: duration, tool_calls: calls, console: logs,
    stats: { tool_calls: calls.length, return_chars: validation ? 0 : content.length, interrupt_overshoot_ms: 0 },
    limits: { ...defaults, timeoutMs }, truncated, ...(failure && { error: failure }),
  };
  return { status: failure ? 'error' as const : 'ok' as const, content, meta: { codeDetails } };
}

export function multiTool(registry: ToolRegistry, permitted: () => boolean,
  conversationTools?: () => Promise<string[]>): RegisteredTool['execute'] {
  return async (args, ctx) => {
    const names = await conversationTools?.().catch((): string[] => []);
    ctx.signal?.throwIfAborted();
    if (typeof args.code !== 'string' || !args.code.trim()) return receipt('js', defaults.timeoutMs, 0, [], [], null,
      { kind: 'syntax', message: 'Code: \x60code\x60 parameter is required.' }, true);
    const language = args.language === 'ts' ? 'ts' : 'js';
    const requested = Number(args.timeout_ms);
    // Keep Kent's stricter 60 s upper bound and separate per-evaluation CPU guard.
    const timeout = Number.isFinite(requested) && requested > 0
      ? Math.min(defaults.timeoutMs, Math.max(1000, Math.floor(requested))) : defaults.timeoutMs;
    const invalid = (kind: string, message: string) => receipt(language, timeout, 0, [], [], null, { kind, message }, true);
    if (args.code.length > 64000) return invalid('limit_output',
      'Code: snippet is too large (' + args.code.length + ' > 64000 chars).');
    const check = (code: string) => {
      if (/(?:^|[;{}\n])\s*import\s+[\w{*'"]/m.test(code) || /(?:^|[;{}\n])\s*export\s+(?:default|const|let|var|function|class|\{)/m.test(code))
        throw Error('import/export are not supported in code mode; the snippet is a single script');
      if (/\brequire\s*\(/.test(code)) throw Error('require() is not available in code mode');
    };
    const end = Date.now() + timeout;
    const signal = AbortSignal.any([...(ctx.signal ? [ctx.signal] : []), AbortSignal.timeout(timeout)]);
    let code = args.code;
    try {
      check(code);
      if (language === 'ts') {
        code = transform(code, { transforms: ['typescript'], disableESTransforms: true }).code;
        check(code);
      }
    } catch (e) { return invalid('syntax', 'Code: ' + (e instanceof Error ? e.message : String(e))); }
    // A conversation can restrict the guest catalog but never grant new capabilities.
    const specs = registry.getClientToolDefinitions().filter(t => nested.has(t.name) &&
      registry.isReadOnly(t.name) && (!names?.length || names.includes(t.name)));
    specs.sort((a, b) => a.name.localeCompare(b.name));
    const catalog = Object.fromEntries(specs.map(({ name, description, parameters }) =>
      [name, { description: description.slice(0, 400), parameters }]));
    const engine = await newQuickJSWASMModuleFromVariant(variant);
    const vm = engine.newContext();
    vm.runtime.setMemoryLimit(32 * 1024 * 1024);
    vm.runtime.setMaxStackSize(512 * 1024);
    const audit: object[] = [];
    const started = Date.now();
    let cpuEnd = 0, calls = 0, overshoot = 0;
    let lines: Line[] = [];
    const interrupted = () => signal.aborted || Date.now() >= end || Date.now() >= cpuEnd;
    const timedOut = (cpuLimit = false) => {
      // A single CPU-bound evaluation can hit Kent's independent guard earlier.
      const message = cpuLimit ? 'Code: CPU time limit exceeded (1000 ms)'
        : 'Code snippet exceeded ' + timeout + ' ms' + (overshoot ? ' (interrupt overshoot ' + overshoot + ' ms)' : '');
      const result = receipt(language, timeout, Date.now() - started, audit, lines, null, { kind: 'timeout', message });
      return { ...result, meta: { ...result.meta, codeTimedOut: true } };
    };
    vm.runtime.setInterruptHandler(() => {
      if (!interrupted()) return false;
      overshoot = Math.max(0, Date.now() - end);
      return true;
    });
    const evaluate = (script: string, read = false, file = 'bootstrap.js') => {
      const out = vm.evalCode(script, file, { type: 'global' });
      if (out.error) {
        try {
          if (file === 'code-mode.js' && !interrupted()) {
            const error = vm.dump(out.error);
            if (error?.name === 'SyntaxError') return JSON.stringify(error);
          }
        } finally { out.error.dispose(); }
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
      evaluate('const catalog = ' + JSON.stringify(catalog) + ';\n' + guest);
      const syntax = evaluate(snippet(code), false, 'code-mode.js');
      if (syntax) return receipt(language, timeout, Date.now() - started, audit, [], null,
        { kind: 'syntax', message: syntax });
      for (;;) {
        if (interrupted()) throw Error('Code timeout');
        const jobs = vm.runtime.executePendingJobs(100);
        if (jobs.error) {
          jobs.error.dispose();
          throw Error(interrupted() ? 'Code timeout' : 'Code: ошибка выполнения.');
        }
        const snapshot = JSON.parse(evaluate('snapshot()', true));
        lines = snapshot.logs;
        if (snapshot.done) return receipt(language, timeout, Date.now() - started, audit, lines,
          snapshot.result, snapshot.failure);
        if (!Array.isArray(snapshot.requests)) throw Error('Invalid Code tool requests.');
        if (!snapshot.requests.length && !jobs.value) {
          // No outstanding bridge call or pending QuickJS job can resolve this promise.
          await sleep(Math.max(0, end - Date.now()), undefined, { signal: ctx.signal });
          return timedOut();
        }
        for (const req of snapshot.requests) {
          if (++calls > 20) throw Error('Code: tool call limit.');
          if (!Number.isSafeInteger(req.id) || typeof req.name !== 'string' || !req.args ||
              typeof req.args !== 'object' || Array.isArray(req.args)) throw Error('Invalid Code tool arguments.');
          signal.throwIfAborted();
          const start = Date.now();
          const approved = permitted() && Object.hasOwn(catalog, req.name) && registry.isReadOnly(req.name);
          const value = approved
            ? await registry.executeToolCall({ id: 'nested-' + calls, function: {
              name: req.name, arguments: JSON.stringify(req.args),
            } }, { workspaceRoot: ctx.workspaceRoot, signal }, 20_000)
            : { status: 'permission_required', content: 'Tool "' + req.name +
              '" requires confirmation in the current mode; code mode cannot show a prompt. Call it directly instead.' };
          signal.throwIfAborted();
          let content = value.content ?? '';
          if (content.length > 1024 * 1024) throw Error('Code: oversized tool result.');
          cpuEnd = Date.now() + 1000;
          // Never let guest code copy the talks session into logs or local transcripts.
          if (req.name === 'GetProjects' && value.status === 'ok') {
            content = JSON.stringify(JSON.parse(content), (key, v) => key === 'session_id' ? undefined : v);
          }
          const ok = value.status === 'ok';
          const preview = JSON.stringify(req.args);
          const truncated = ok && content.length > 262144;
          audit.push({ name: req.name, decision: approved ? 'allow' : 'ask', status: approved ? value.status : 'error',
            duration_ms: Date.now() - start, args_preview: preview.length > 500 ? preview.slice(0, 500) + '…' : preview,
            result_chars: ok ? content.length : 0, truncated, ...(!ok && { error: content }) });
          if (truncated) content = content.slice(0, 262144) + '\n…[result truncated]';
          const kind = !approved ? 'permission_required' : value.status === 'rejected' ? 'permission_denied' : 'tool_error';
          const params = [req.id, ok, content, kind];
          evaluate('answer(...' + JSON.stringify(params) + ');void 0;');
        }
      }
    } catch (error) {
      ctx.signal?.throwIfAborted();
      if (interrupted()) return timedOut(Date.now() < end && !signal.aborted);
      throw error;
    } finally { vm.dispose(); }
  };
}
