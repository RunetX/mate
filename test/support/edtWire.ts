import { randomUUID } from 'node:crypto';

export interface Wire {
  method: string;
  url: string;
  headers: Record<string, string | undefined>;
  body?: unknown;
}

export function serialized(input: string | URL | Request, init?: RequestInit): Wire {
  if (typeof init?.body !== 'string' && init?.body !== undefined) throw Error('Expected a serialized JSON body');
  const headers: Wire['headers'] = {};
  new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
  return {
    method: init?.method ?? 'GET', url: String(input),
    headers,
    ...init?.body !== undefined && { body: JSON.parse(init.body) },
  };
}

// Bind server-issued ids before the replay. Only the three client-generated UUIDs may
// be learned from the outgoing session request. Never infer a parent from a request.
export class Ids {
  private readonly byLabel = new Map<string, string>();
  private readonly byValue = new Map<string, string>();

  bind(label: string, value: string) {
    if (!label || !value || (this.byLabel.has(label) && this.byLabel.get(label) !== value) ||
        (this.byValue.has(value) && this.byValue.get(value) !== label)) {
      throw Error('Non-bijective identifier binding for ' + label);
    }
    this.byLabel.set(label, value);
    this.byValue.set(value, label);
    return value;
  }

  issue(label: string) {
    return this.byLabel.get(label) ?? this.bind(label, randomUUID());
  }

  // Expand fixture IDs on input and restore the same labels on output. Do not replace
  // matching words in instructions, schemas, generated text or tool arguments.
  translate<T>(value: T, direction: 'toClient' | 'toFixture'): T {
    const id = (v: string) => !v ? v : direction === 'toClient'
      ? this.issue(v) : this.byValue.get(v) ?? '<unbound>';
    return JSON.parse(JSON.stringify(value, function (key, v) {
      if (typeof v !== 'string') return v;
      if (['uuid', 'parent_uuid', 'current_branch_uuid', 'id', 'messageId', 'tool_call_id',
        'session_id', 'unique-id', 'session-id'].includes(key)) return id(v);
      if (key === 'url' && this.method) return v.replace(/(\/conversations\/)([^/?]+)(?=\/(?:messages|title|user_compact)$|$)/,
        (all, prefix, part) => ['folders', 'user_parameters', 'workspaces', 'archived'].includes(part) ? all : prefix + id(part));
      if (key === 'content' && this.name === 'GetProjects' && this.tool_call_id) {
        return v.replace(/("session_id"\s*:\s*")([^"]+)"/g, (_, prefix, session) => prefix + id(session) + '"');
      }
      return v;
    }));
  }
}

export interface Difference {
  path: string;
  kind: 'missing' | 'extra' | 'value' | 'order';
  expected?: unknown;
  actual?: unknown;
}

function normalizeHeaders(headers: Wire['headers']) {
  return Object.fromEntries(Object.entries(headers).map(([key, value]) => {
    const lower = key.toLowerCase();
    if (lower !== 'authorization') return [lower, value];
    // Preserve the distinction between a missing header, the pre-wink JS undefined
    // value, the test token and a different scheme. Never print credential values.
    return [lower, value === 'TEST-ONLY' ? '<test>' : value === 'undefined' ? '<undefined>' : '<unexpected>'];
  }));
}

export function normalize(trace: Wire[]) {
  return trace.map(r => ({ ...r, headers: normalizeHeaders(r.headers) }));
}

export function compareValues(actual: unknown, expected: unknown, prefix: string) {
  const result: Difference[] = [];
  function compare(a: unknown, b: unknown, path: string) {
    if (Object.is(a, b)) return;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) {
      result.push({ path, kind: 'value', expected: b, actual: a });
      return;
    }
    if (Array.isArray(a) && Array.isArray(b) && path.endsWith('.tools') &&
        [...a, ...b].every(t => typeof t?.name === 'string')) {
      // Align by tool name to avoid a flood of misleading schema differences after
      // a single omission. Duplicates and the order of every shared name still matter.
      const left = a.map(t => t.name), right = b.map(t => t.name);
      const shared = left.filter(n => right.includes(n)), wanted = right.filter(n => left.includes(n));
      if (JSON.stringify(shared) !== JSON.stringify(wanted)) {
        result.push({ path, kind: 'order', expected: wanted, actual: shared });
      }
      b.forEach((tool, i) => {
        const j = left.indexOf(tool.name), field = path + '[' + i + ']';
        if (j === -1) result.push({ path: field, kind: 'missing', expected: tool.name });
        else compare(a[j], tool, field);
      });
      left.forEach((name, i) => {
        if (!right.includes(name)) result.push({ path: path + '[' + i + ']', kind: 'extra', actual: name });
      });
      return;
    }
    for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
      const field = path + (Array.isArray(b) ? '[' + key + ']' : '.' + key);
      if (!Object.hasOwn(a, key)) result.push({ path: field, kind: 'missing', expected: Reflect.get(b, key) });
      else if (!Object.hasOwn(b, key)) result.push({ path: field, kind: 'extra', actual: Reflect.get(a, key) });
      else compare(Reflect.get(a, key), Reflect.get(b, key), field);
    }
  }
  compare(actual, expected, prefix);
  return result;
}

export function differences(actual: Wire[], expected: Wire[]) {
  const result: Difference[] = [];
  const left = normalize(actual), right = normalize(expected);
  // Align a missing/extra fetch without shifting all later request numbers. Prefer
  // matching the same authorization and session when the page repeats a GET.
  const cost = (a: Wire, b: Wire) => a.method !== b.method || a.url !== b.url ? 4 :
    Number(a.headers.authorization !== b.headers.authorization) * 2 +
    Number(a.headers['session-id'] !== b.headers['session-id']);
  const distance = Array.from({ length: left.length + 1 }, () => new Array<number>(right.length + 1));
  for (let i = left.length; i >= 0; i--) for (let j = right.length; j >= 0; j--) {
    distance[i][j] = !left[i] ? 5 * (right.length - j) : !right[j] ? 5 * (left.length - i) :
      Math.min(5 + distance[i + 1][j], 5 + distance[i][j + 1], cost(left[i], right[j]) + distance[i + 1][j + 1]);
  }
  let i = 0, j = 0;
  while (i < left.length || j < right.length) {
    const path = 'HTTP #' + (j + 1);
    if (left[i] && right[j] && distance[i][j] === cost(left[i], right[j]) + distance[i + 1][j + 1]) {
      result.push(...compareValues(left[i++], right[j++], path));
    } else if (right[j] && distance[i][j] === 5 + distance[i][j + 1]) {
      result.push({ path, kind: 'missing', expected: right[j++] });
    } else {
      result.push({ path: 'HTTP #' + (i + 1), kind: 'extra', actual: left[i++] });
    }
  }
  return result;
}
