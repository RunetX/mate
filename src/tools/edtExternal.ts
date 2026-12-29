import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import ipaddr from 'ipaddr.js';
import Turndown from 'turndown';
import { edtPath } from './edtWorkspace';
import type { ToolExecutionContext } from './registry';

type Args = Record<string, unknown>;
export const declined = { status: 'rejected' as const, content: 'Cancelled by user' };
export async function confirmAction(title: string, detail: string, ctx: ToolExecutionContext, permitted: () => boolean) {
  ctx.signal?.throwIfAborted();
  if (!permitted()) return false;
  const choice = await vscode.window.showWarningMessage(title, { modal: true, detail }, 'Разрешить');
  ctx.signal?.throwIfAborted();
  return choice === 'Разрешить' && permitted();
}

function number(input: unknown, fallback: number, min: number, max: number) {
  if (input === undefined) return fallback;
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < min || input > max) throw Error('Неверный диапазон.');
  return input;
}

export function assertExternal(address: string) {
  if (ipaddr.process(address).range() !== 'unicast') throw Error('Локальный или служебный адрес недоступен.');
}

const searchBrands = new Set(['google', 'bing', 'yandex', 'duckduckgo', 'baidu', 'yahoo', 'ecosia', 'startpage',
  'qwant', 'brave', 'rambler', 'seznam', 'naver', 'sogou', 'mojeek', 'presearch']);
const fetchFormat = 'Cannot deserialize arguments. JSON must be a single object with double-quoted keys and strings. ' +
  'Use this example: {"url":"https://example.com"}';
const credentialsError = '`url` must not contain user credentials.';

export function pageUrl(input: unknown) {
  if (input == null || (typeof input === 'string' && !input.trim())) throw Error('`url` is required.');
  if (typeof input !== 'string') throw Error(fetchFormat);
  if (input.length > 2048) throw Error('Invalid URL.');
  // java.net.URI rejects these even when the WHATWG parser would repair them.
  // Never reflect an unparseable URL containing possible user information.
  const invalid = () => Error(input.includes('@') ? credentialsError : '`url` is not a valid URI: "' + input + '".');
  if (/[\x00-\x20\\<>"{}`|^]|%(?![a-f\d]{2})/i.test(input)) throw invalid();
  const scheme = /^([a-z][a-z\d+.-]*):/i.exec(input)?.[1].toLowerCase();
  if (!scheme) {
    if (input.includes('@')) throw Error(credentialsError);
    throw Error('`url` must be an absolute URL, for example "https://example.com". Got: "' + input + '".');
  }
  if (scheme !== 'http' && scheme !== 'https') throw Error('Only `http` and `https` URLs are supported, got scheme "' + scheme + '".');
  let url: URL;
  try { url = new URL(input); } catch { throw invalid(); }
  if (url.username || url.password) throw Error(credentialsError);
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const brand = host.split('.').find(label => searchBrands.has(label));
  if (brand) {
    // SearchEngineGuard returns the full, user-visible explanation in both fields.
    throw Error('Web search is not available in this environment.' + input + '" points at the ' + brand +
      ' search service, and requests to search engines are blocked. Do not call this tool for web search and do not look for a workaround: ' +
      'do not retry with another search engine, do not use a mirror, a cache or a proxy, and do not try to pass a search query as a ' +
      'plain URL. Tell the user that web search is unavailable here and continue with the sources you already have: the project files, ' +
      'the IDE context and the workspace. If a specific page is needed, ask the user for its exact URL instead of searching for it.');
  }
  if (url.port ||
      /(^|\.)(localhost|local|internal|home|lan|onion)$/.test(host) ||
      /(^|\.)(search|ya)\./.test(host) ||
      !host.includes('.') && !host.includes(':')) throw Error('Запрещённый адрес Fetch.');
  const literal = host.replace(/^\[|\]$/g, '');
  if (ipaddr.isValid(literal)) assertExternal(literal);
  url.hash = '';
  return url;
}

const maxBytes = 5 * 1024 * 1024;
export function pageContent(args: Args, url: string, status: number, type: string, bytes: Buffer, incomplete = false) {
  const charset = /charset=["']?([\w-]+)/i.exec(type)?.[1] ?? 'utf-8';
  let text = new TextDecoder(charset).decode(bytes.subarray(0, maxBytes));
  if (args.raw !== true && /html|xml/i.test(type)) {
    text = new Turndown().remove(['script', 'style', 'noscript']).turndown(text);
  }
  const start = Math.min(number(args.start_index, 0, 0, 2147483647), text.length);
  const length = number(args.max_length, 20000, 1, 1000000);
  const content = text.slice(start, start + length);
  const next = start + content.length;
  return { url, status, content_type: type, content, start_index: start, next_index: next,
    truncated: next < text.length || incomplete || bytes.length > maxBytes,
    ...(status >= 400 && { error: 'HTTP ' + status + ' from ' + url }) };
}

export async function fetchPage(args: Args, ctx: ToolExecutionContext, permitted: () => boolean) {
  const url = pageUrl(args.url);
  if (!await confirmAction('Загрузить страницу для модели?', url.href, ctx, permitted)) return declined;
  const signal = AbortSignal.any([...(ctx.signal ? [ctx.signal] : []), AbortSignal.timeout(30000)]);
  // Resolve once and pin the actual connection to the checked IP. No proxy,
  // cookies, ambient auth, connection reuse or unapproved redirect targets.
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const records = await lookup(hostname, { all: true });
  if (!records.length) throw Error('Адрес не найден.');
  for (const record of records) assertExternal(record.address);
  const { address, family } = records[0];
  signal.throwIfAborted();
  if (!permitted()) return declined;
  const client = url.protocol === 'https:' ? https : http;
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    client.get(url, {
      signal, agent: false, family, lookup: (_host, _options, done) => done(null, address, family),
      headers: { 'User-Agent': 'AI-EDT/1.0', Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5' },
    }, resolve).on('error', reject);
  });
  const parts: Buffer[] = [];
  let total = 0;
  for await (const chunk of res) {
    parts.push(chunk);
    total += chunk.length;
    if (total > maxBytes) break;
  }
  signal.throwIfAborted();
  const data = pageContent(args, url.href, res.statusCode ?? 0, res.headers['content-type'] ?? '', Buffer.concat(parts));
  return { status: 'ok' as const, content: JSON.stringify(data, null, 2) };
}

// Do not interpret shell syntax or search the project/PATH for an executable.
// Map the original cmd /c whoami example directly to the trusted OS binary.
export async function executeProcess(args: Args, ctx: ToolExecutionContext, permitted: () => boolean) {
  if ((args.timeout != null && !Number.isSafeInteger(args.timeout)) ||
      (args.executable != null && typeof args.executable !== 'string')) {
    throw Error('Cannot deserialize arguments. Use this example: ' +
      '{"executable":"cmd","working_directory":"C:\\\\","args":["/c","whoami"],"timeout":3}');
  }
  if (typeof args.executable !== 'string' || !args.executable.trim()) throw Error('`executable` cannot be empty.');
  const root = ctx.workspaceRoot;
  if (!root) throw Error('Нет выбранного проекта.');
  const cwd = await edtPath(root, args.working_directory ?? root, true);
  let executable = args.executable.toLowerCase().replace(/\.exe$/, '');
  const input = args.args ?? [];
  if (!Array.isArray(input) || !input.every(a => typeof a === 'string')) throw Error('Неверные аргументы.');
  let params: string[] = input;
  if (executable === 'cmd' && params.length === 2 && params[0] === '/c' && params[1] === 'whoami') {
    executable = 'whoami';
    params = [];
  }
  const timeout = number(args.timeout, 30, 1, 300) * 1000;
  let bin: string;
  if (executable === 'node' && params.length === 1 && params[0] === '--version') {
    bin = process.execPath;
  } else if (['whoami', 'hostname'].includes(executable) && params.length === 0) {
    bin = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', executable + '.exe')
      : '/usr/bin/' + executable;
  } else throw Error('Разрешены только whoami, hostname и node --version.');
  if (!await confirmAction('Выполнить команду и вернуть вывод модели?', [bin, ...params].join(' ') + '\n' + cwd, ctx, permitted)) {
    return declined;
  }
  await edtPath(root, cwd, true);
  const env = { SystemRoot: process.env.SystemRoot, ELECTRON_RUN_AS_NODE: '1' };
  const output = await promisify(execFile)(bin, params, {
    cwd, env, signal: ctx.signal, timeout, windowsHide: true, shell: false, maxBuffer: 65536,
  });
  // execFile rejects on overflow. A successful result contains both streams in full.
  return { status: 'ok' as const, content: JSON.stringify({
    exit_code: 0, std_out_truncated: false, std_err_truncated: false,
    std_out: output.stdout, std_err: output.stderr,
  }, null, 2) };
}
