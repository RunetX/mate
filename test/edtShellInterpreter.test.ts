import { expect, it } from 'vitest';
import { interpretShell, type ShellSnapshot } from '../src/tools/edtShellInterpreter';

const demo: ShellSnapshot = {
  project: { name: 'Demo', path: 'C:/Demo' }, active: 'C:/Demo/src/Module.bsl',
  commands: new Set(['editor.action.formatDocument']),
};

it('matches the former Kent JDK helper on its supported project, command, editor and int examples', () => {
  const previous = 'var a = 123; System.out.println("previous output");';
  const snippet = [
    'for (IProject p : workspaceRoot.getProjects()) {',
    '  if (p.exists()) { System.out.println(p.getName() + ":" + p.getLocation()); }',
    '}',
    'var cmd = commandService.getCommand("editor.action.formatDocument");',
    'System.out.println(cmd.isDefined());',
    'System.out.println(workbench.getActiveWorkbenchWindow().getActivePage());',
    'System.out.println((a + 2) / 2);',
  ].join('\n');
  expect(interpretShell([previous], snippet, demo)).toBe('Demo:C:/Demo\ntrue\nC:/Demo/src/Module.bsl\n62\n');
});

it('handles the array and conditional examples in the original JShellSession description', () => {
  const snippet = [
    '// Get all projects',
    'IProject[] projects = workspaceRoot.getProjects();',
    'System.out.println(projects.length);',
    'for (IProject project : projects) { System.out.println("Project: " + project.getName()); }',
    'var window = workbench.getActiveWorkbenchWindow();',
    'var page = window != null ? window.getActivePage() : null;',
    'System.out.println("Active page: " + page);',
    'IProject missing = workspaceRoot.getProject("Other");',
    'if (missing.isOpen()) System.out.println(1 / 0); else System.out.println(missing.getLocation());',
    'System.out.println(commandService.getCommand("missing").isDefined());',
  ].join('\n');
  expect(interpretShell([], snippet, demo)).toBe('1\nProject: Demo\nActive page: C:/Demo/src/Module.bsl\nnull\nfalse\n');
  expect(interpretShell([], snippet, { active: '', commands: new Set() })).toBe('0\nActive page: \nnull\nfalse\n');
});

it('keeps data inert, respects block scope, precedence, Java int arithmetic and escaped strings', () => {
  const previous = '{ int local = 17; System.out.println(local); }';
  const code = String.raw`/* restricted language */
    final int local = 2 + 3 * 4;
    System.out.println(local == 14 ? "Да\n//OK" : "Нет");
    System.out.println("Файл".length());
    System.out.println(2147483647 + 1);
    System.out.println(65536 * 65536);
    System.out.println((0 - 7) / 2);
    System.out.println(workbench.getActivePage());`;
  const active = '"); System.out.println(42); //';
  expect(interpretShell([previous], code, { ...demo, active })).toBe('Да\n//OK\n4\n-2147483648\n0\n-3\n' + active + '\n');
  expect(() => interpretShell([previous], 'System.out.println(local);', demo)).toThrow();
});

it('supports signed int literals, standalone lookup calls and independent block names', () => {
  const code = 'workspaceRoot.getProjects(); { int i = -1; System.out.println(i); } ' +
    '{ int i = -2147483648; System.out.println(i); }';
  expect(interpretShell([], code, demo)).toBe('-1\n-2147483648\n');
});

it.each([
  'if (false) System.out.println(missing);',
  'if (false) { int n = n; }',
  'if (true) { int n = 1; } else System.out.println(n);',
  'for (IProject p : workspaceRoot.getProjects()) {} System.out.println(p);',
  'int x = -2147483649;',
  'System.out.println(System.getenv("HOME"));',
  'System.out.println(workspaceRoot.getClass());',
  'if (false) { handlerService.executeCommand("save", null); }',
  'System.out.println(workbench.constructor());',
  'Object o = new java.io.File("file");',
  'System.out.println(process.env);',
  'int x = 1; System.out.println(x); } class Other {}',
  'System.out.println(1); while (true) {}',
  'var workspaceRoot = "replacement";',
  'System.out.println(workspaceRoot.getProject("Demo").getName(1));',
  'System.out.println(workbench.getProjects());',
  'System.out.println(42)',
  '/* empty */',
  'for (var x : "not a project array") { System.out.println(x); }',
])('rejects unsupported or incomplete source %s', code => {
  expect(() => interpretShell([], code, demo)).toThrow();
});

it('bounds input, total complexity, nesting, output and repeated string doubling', () => {
  const doubling = ['var v0 = "x";'];
  for (let i = 0; i < 17; i++) doubling.push('var v' + (i + 1) + ' = v' + i + ' + v' + i + ';');
  expect(() => interpretShell([], ' '.repeat(4097), demo)).toThrow(/too long/);
  expect(() => interpretShell([], 'System.out.println(' + '1+'.repeat(1100) + '1);', demo)).toThrow(/complex/);
  expect(() => interpretShell([], '{'.repeat(60) + '}'.repeat(60), demo)).toThrow(/nesting/);
  expect(() => interpretShell([], doubling.join(''), demo)).toThrow(/string limit/);
  expect(() => interpretShell([], doubling.slice(0, -1).join('') + 'System.out.println(v16);', demo)).toThrow(/output limit/);
});
