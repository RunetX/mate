// This is a closed expression language. Never evaluate source as JS, look up a
// property by the supplied name, or pass a VS Code object into the interpreter.
export interface ShellSnapshot {
  project?: { name: string; path: string };
  active: string;
  commands: ReadonlySet<string>;
}

type Value = null | string | number | boolean
  | { kind: 'workspaceRoot' | 'workbench' | 'commandService' | 'projects' }
  | { kind: 'project'; name: string; path: string | null }
  | { kind: 'command'; defined: boolean };
type Variables = Map<string, Value>;
type Expression = (vars: Variables) => Value;
type Statement = (vars: Variables) => void;

export const shellBindings = ['workspaceRoot', 'workbench', 'commandService'] as const;
const types = new Set(['var', 'String', 'int', 'boolean', 'Object', 'IProject', 'IWorkbench',
  'IWorkbenchWindow', 'IWorkbenchPage', 'Command', 'ICommand', 'ICommandService', 'IWorkspaceRoot']);
const precedence = new Map([['==', 1], ['!=', 1], ['+', 2], ['-', 2], ['*', 3], ['/', 3]]);
const unaryMethods = new Set(['getProject', 'getCommand']);
const noArgMethods = new Set(['getProjects', 'getName', 'getLocation', 'exists', 'isOpen', 'length',
  'getActiveWorkbenchWindow', 'getActivePage', 'isDefined']);

function tokenize(source: string) {
  const tokens: string[] = [];
  const token = /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\r\n]|\\[^\r\n])*"|[A-Za-z][A-Za-z0-9_]*|\d+|==|!=|[.{}()[\];=?:+*/-]/y;
  while (token.lastIndex < source.length) {
    const text = token.exec(source)?.[0];
    if (!text) throw Error('Invalid JShell token.');
    if (!/^\s|^\/\/|^\/\*/.test(text)) tokens.push(text);
  }
  if (!tokens.length) throw Error('Empty JShell snippet.');
  return tokens;
}

function display(value: Value): string {
  if (value === null || typeof value !== 'object') return String(value);
  switch (value.kind) {
    case 'project': return 'IProject[getName=' + value.name + ', getLocation=' + value.path + ', exists=' + (value.path !== null) + ']';
    case 'command': return 'Command[isDefined=' + value.defined + ']';
    default: return value.kind;
  }
}

function condition(value: Value) {
  if (typeof value !== 'boolean') throw Error('Expected a JShell boolean.');
  return value;
}

function binary(op: string, a: Value, b: Value): Value {
  if (op === '==') return a === b;
  if (op === '!=') return a !== b;
  if (op === '+' && (typeof a === 'string' || typeof b === 'string')) {
    const text = display(a) + display(b);
    if (text.length > 65536) throw Error('JShell string limit exceeded.');
    return text;
  }
  if (typeof a !== 'number' || typeof b !== 'number') throw Error('Expected JShell integers.');
  switch (op) {
    case '+': return (a + b) | 0;
    case '-': return (a - b) | 0;
    case '*': return Math.imul(a, b);
    case '/':
      if (!b) throw Error('JShell division by zero.');
      return (a / b) | 0;
    default: throw Error('Unsupported JShell operator.');
  }
}

function invoke(snapshot: ShellSnapshot, target: Value, method: string, arg?: Value): Value {
  if (typeof target === 'string' && method === 'length') return target.length;
  if (target !== null && typeof target === 'object') {
    switch (target.kind) {
      case 'workspaceRoot':
        if (method === 'getProjects') return { kind: 'projects' };
        if (method === 'getProject' && typeof arg === 'string') {
          return { kind: 'project', name: arg, path: snapshot.project?.name === arg ? snapshot.project.path : null };
        }
        break;
      case 'project':
        if (method === 'getName') return target.name;
        if (method === 'getLocation') return target.path;
        if (method === 'exists' || method === 'isOpen') return target.path !== null;
        break;
      case 'workbench':
        if (method === 'getActiveWorkbenchWindow') return target;
        if (method === 'getActivePage') return snapshot.active;
        break;
      case 'commandService':
        if (method === 'getCommand' && typeof arg === 'string') return { kind: 'command', defined: snapshot.commands.has(arg) };
        break;
      case 'command':
        if (method === 'isDefined') return target.defined;
        break;
    }
  }
  throw Error('Unsupported JShell receiver or argument for ' + method + '.');
}

// Parse the entire snippet, including inactive branches. Only the outer scope
// survives between snippets. A project loop has at most one iteration.
class Parser {
  private index = 0;
  private depth = 0;
  constructor(private readonly tokens: string[], private readonly snapshot: ShellSnapshot,
    private names: Set<string>, private readonly print: (line: string) => void) {}

  private take(token: string) {
    if (this.tokens[this.index] !== token) return false;
    this.index++;
    return true;
  }

  private expect(token: string) {
    if (!this.take(token)) throw Error('Expected ' + token + ' in JShell snippet.');
  }

  private identifier() {
    const name = this.tokens[this.index++];
    if (!name || !/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(name)) throw Error('Invalid JShell identifier.');
    return name;
  }

  private declaration() {
    this.take('final');
    const type = this.identifier();
    if (!types.has(type)) throw Error('Unsupported JShell type.');
    if (type === 'IProject' && this.take('[')) this.expect(']');
    const name = this.identifier();
    if (['null', 'true', 'false', 'if', 'else', 'for', 'System'].includes(name)) throw Error('Reserved JShell name.');
    if (this.names.has(name)) throw Error('Duplicate JShell variable.');
    return name;
  }

  private primary(): Expression {
    if (this.take('(')) {
      const expr = this.expression();
      this.expect(')');
      return expr;
    }
    if (this.take('true')) return () => true;
    if (this.take('false')) return () => false;
    if (this.take('null')) return () => null;
    const text = this.tokens[this.index];
    if (text?.startsWith('"')) {
      this.index++;
      const value: string = JSON.parse(text);
      return () => value;
    }
    if (text === '-' || /^\d+$/.test(text)) {
      const sign = this.take('-') ? -1 : 1;
      const digits = this.tokens[this.index++];
      const value = sign * Number(digits);
      if (!/^(0|[1-9]\d*)$/.test(digits) || value < -2147483648 || value > 2147483647) throw Error('Expected a decimal Java int.');
      return () => value;
    }
    const name = this.identifier();
    if (!this.names.has(name)) throw Error('Unknown JShell variable: ' + name);
    return vars => vars.get(name)!;
  }

  private memberExpression(): Expression {
    let left = this.primary();
    while (this.take('.')) {
      const target = left;
      const method = this.identifier();
      if (method === 'length' && this.tokens[this.index] !== '(') {
        left = vars => {
          const value = target(vars);
          if (!value || typeof value !== 'object' || value.kind !== 'projects') throw Error('Expected a project array.');
          return this.snapshot.project ? 1 : 0;
        };
        continue;
      }
      if (!noArgMethods.has(method) && !unaryMethods.has(method)) throw Error('Unsupported JShell method: ' + method);
      this.expect('(');
      const arg = unaryMethods.has(method) ? this.expression() : undefined;
      this.expect(')');
      left = vars => invoke(this.snapshot, target(vars), method, arg?.(vars));
    }
    return left;
  }

  private expression(min = 0): Expression {
    if (++this.depth > 48) throw Error('JShell nesting limit exceeded.');
    let left = this.memberExpression();
    while (true) {
      const op = this.tokens[this.index];
      const rank = precedence.get(op);
      if (rank === undefined || rank < min) break;
      this.index++;
      const lhs = left;
      const rhs = this.expression(rank + 1);
      left = vars => binary(op, lhs(vars), rhs(vars));
    }
    if (!min && this.take('?')) {
      const test = left;
      const yes = this.expression();
      this.expect(':');
      const no = this.expression();
      left = vars => condition(test(vars)) ? yes(vars) : no(vars);
    }
    this.depth--;
    return left;
  }

  private statement(): Statement {
    if (++this.depth > 48) throw Error('JShell nesting limit exceeded.');
    const action = this.parseStatement();
    this.depth--;
    return action;
  }

  private local(body: () => Statement, variable?: string): Statement {
    const outer = this.names;
    this.names = new Set(outer);
    if (variable) this.names.add(variable);
    const statement = body();
    this.names = outer;
    return statement;
  }

  private parseStatement(): Statement {
    if (this.take('{')) {
      const block = this.local(() => this.statements());
      this.expect('}');
      return vars => block(new Map(vars));
    }
    if (this.take('if')) {
      this.expect('(');
      const test = this.expression();
      this.expect(')');
      const yes = this.local(() => this.statement());
      const no = this.take('else') ? this.local(() => this.statement()) : undefined;
      return vars => (condition(test(vars)) ? yes : no)?.(new Map(vars));
    }
    if (this.take('for')) {
      this.expect('(');
      const name = this.declaration();
      this.expect(':');
      const projects = this.expression();
      this.expect(')');
      const body = this.local(() => this.statement(), name);
      return vars => {
        const items = projects(vars);
        if (!items || typeof items !== 'object' || items.kind !== 'projects') throw Error('Expected a project array.');
        const project = this.snapshot.project;
        if (project) body(new Map(vars).set(name, { kind: 'project', ...project }));
      };
    }
    if (this.take('System')) {
      for (const token of ['.', 'out', '.', 'println', '(']) this.expect(token);
      const value = this.tokens[this.index] === ')' ? undefined : this.expression();
      this.expect(')');
      this.expect(';');
      return vars => this.print(value ? display(value(vars)) : '');
    }
    if (this.names.has(this.tokens[this.index]) && this.tokens[this.index + 1] === '.') {
      const call = this.memberExpression();
      if (this.tokens[this.index - 1] !== ')') throw Error('Expected a method call.');
      this.expect(';');
      return vars => { call(vars); };
    }
    const name = this.declaration();
    this.expect('=');
    const value = this.expression();
    this.expect(';');
    this.names.add(name);
    return vars => { vars.set(name, value(vars)); };
  }

  private statements(): Statement {
    const list: Statement[] = [];
    while (this.index < this.tokens.length && this.tokens[this.index] !== '}') list.push(this.statement());
    return vars => { for (const statement of list) statement(vars); };
  }

  parse() {
    const snippet = this.statements();
    if (this.index !== this.tokens.length) throw Error('Unexpected JShell input.');
    return snippet;
  }
}

// Replay approved declarations against the current, filtered snapshot. Never
// retain a stale editor path or command list. Discard earlier output.
export function interpretShell(history: readonly string[], code: string, snapshot: ShellSnapshot) {
  const vars: Variables = new Map();
  for (const kind of shellBindings) vars.set(kind, { kind });
  let remaining = 2048;
  let output = '';
  for (const source of [...history, code]) {
    if (source.length > 4096) throw Error('JShell snippet too long.');
    const tokens = tokenize(source);
    remaining -= tokens.length;
    if (remaining < 0) throw Error('JShell session too complex.');
    output = '';
    new Parser(tokens, snapshot, new Set(vars.keys()), line => {
      output += line + '\n';
      if (Buffer.byteLength(output) > 65536) throw Error('JShell output limit exceeded.');
    }).parse()(vars);
  }
  return output;
}
