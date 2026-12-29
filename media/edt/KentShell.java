import com.sun.source.tree.*;
import com.sun.source.util.JavacTask;
import java.io.*;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.*;
import javax.tools.*;
import jdk.jshell.JShell;
import jdk.jshell.Snippet;

// A one-shot, local JDK JShell with read-only snapshots. Parse untrusted text as
// data. Only regenerated expressions from the closed grammar below reach eval.
public final class KentShell {
    private static final Set<String> names = new HashSet<>(List.of("workspaceRoot", "workbench", "commandService"));
    private static final Set<String> methods = Set.of("getName", "exists", "isOpen", "getProjects", "getProject",
        "getActiveWorkbenchWindow", "getActivePage", "getCommand", "isDefined", "getLocation", "length");
    private static int count;
    private static String string(String s) {
        return "new String(java.util.Base64.getDecoder().decode(\"" +
            Base64.getEncoder().encodeToString(s.getBytes(StandardCharsets.UTF_8)) + "\"),java.nio.charset.StandardCharsets.UTF_8)";
    }
    private static String declare(VariableTree t) {
        String n = t.getName().toString();
        if (!n.matches("[a-zA-Z][a-zA-Z0-9_]{0,40}") || !names.add(n)) throw new IllegalArgumentException("Invalid or duplicate variable");
        return "var " + n;
    }
    private static String emit(Tree tree) {
        if (++count > 500) throw new IllegalArgumentException("Snippet size limit");
        switch (tree.getKind()) {
            case STRING_LITERAL: return string((String)((LiteralTree)tree).getValue());
            case INT_LITERAL: case BOOLEAN_LITERAL: case NULL_LITERAL: return String.valueOf(((LiteralTree)tree).getValue());
            case IDENTIFIER: {
                String n = ((IdentifierTree)tree).getName().toString();
                if (names.contains(n)) return n;
                break;
            }
            case VARIABLE: {
                var t = (VariableTree)tree;
                String value = emit(t.getInitializer());
                return declare(t) + " = " + value + ";";
            }
            case PARENTHESIZED: return "(" + emit(((ParenthesizedTree)tree).getExpression()) + ")";
            case EXPRESSION_STATEMENT: return emit(((ExpressionStatementTree)tree).getExpression()) + ";";
            case METHOD_INVOCATION: {
                var t = (MethodInvocationTree)tree;
                if (!(t.getMethodSelect() instanceof MemberSelectTree m) || t.getArguments().size() > 1) break;
                String a = t.getArguments().isEmpty() ? "" : emit(t.getArguments().get(0));
                if ("System.out.println".equals(m.toString())) return "System.out.println(" + a + ")";
                String method = m.getIdentifier().toString();
                if (methods.contains(method)) return emit(m.getExpression()) + "." + method + "(" + a + ")";
                break;
            }
            case PLUS: case MINUS: case MULTIPLY: case DIVIDE: case EQUAL_TO: case NOT_EQUAL_TO: {
                var t = (BinaryTree)tree;
                String op = switch (tree.getKind()) {
                    case PLUS -> "+"; case MINUS -> "-"; case MULTIPLY -> "*"; case DIVIDE -> "/";
                    case EQUAL_TO -> "=="; default -> "!=";
                };
                return "(" + emit(t.getLeftOperand()) + op + emit(t.getRightOperand()) + ")";
            }
            case BLOCK: {
                StringBuilder b = new StringBuilder("{");
                for (var s : ((BlockTree)tree).getStatements()) b.append(emit(s));
                return b.append("}").toString();
            }
            case ENHANCED_FOR_LOOP: {
                var t = (EnhancedForLoopTree)tree;
                String expr = emit(t.getExpression());
                if (!expr.equals("workspaceRoot.getProjects()")) break;
                return "for (" + declare(t.getVariable()) + " : " + expr + ") " + emit(t.getStatement());
            }
            case IF: {
                var t = (IfTree)tree;
                return "if (" + emit(t.getCondition()) + ") " + emit(t.getThenStatement()) +
                    (t.getElseStatement() == null ? "" : " else " + emit(t.getElseStatement()));
            }
            default: break;
        }
        throw new IllegalArgumentException("Unsupported JShell operation: " + tree.getKind());
    }
    private static List<String> parse(String code) throws Exception {
        var file = new SimpleJavaFileObject(URI.create("string:///Input.java"), JavaFileObject.Kind.SOURCE) {
            public CharSequence getCharContent(boolean ignore) { return "class Input { void run(){\n" + code + "\n} }"; }
        };
        var errors = new DiagnosticCollector<JavaFileObject>();
        var task = (JavacTask)ToolProvider.getSystemJavaCompiler().getTask(null, null, errors,
            List.of("-proc:none"), null, List.of(file));
        var unit = task.parse().iterator().next();
        var cls = (ClassTree)unit.getTypeDecls().get(0);
        if (!errors.getDiagnostics().isEmpty() || unit.getTypeDecls().size() != 1 || cls.getMembers().size() != 1)
            throw new IllegalArgumentException("Invalid Java snippet");
        var method = (MethodTree)cls.getMembers().get(0);
        var snippets = new ArrayList<String>();
        for (var s : method.getBody().getStatements()) snippets.add(emit(s));
        if (snippets.isEmpty()) throw new IllegalArgumentException("Empty Java snippet");
        return snippets;
    }
    private static void eval(JShell shell, String src) {
        for (var e : shell.eval(src)) {
            if (e.status() != Snippet.Status.VALID || e.exception() != null)
                throw new IllegalArgumentException("JShell rejected a statement: " + shell.diagnostics(e.snippet()).map(d -> d.getMessage(Locale.ROOT)).findFirst().orElse("execution error"));
        }
    }
    public static void main(String[] argv) throws Exception {
        var in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String project = string(in.readLine()), location = string(in.readLine()), active = string(in.readLine());
        String commands = string(in.readLine());
        List<String> previous = new ArrayList<>();
        var lines = in.lines().toList();
        for (int i = 0; i < lines.size()-1; i++) previous.addAll(parse(new String(Base64.getDecoder().decode(lines.get(i)), StandardCharsets.UTF_8)));
        var next = parse(new String(Base64.getDecoder().decode(lines.get(lines.size()-1)), StandardCharsets.UTF_8));
        try (var shell = JShell.builder().executionEngine("local").build()) {
            eval(shell, "record IProject(String getName, String getLocation, boolean exists) { boolean isOpen(){return exists;} }");
            eval(shell, "class Workspace { String name=" + project + "; IProject getProject(String n){return new IProject(n, name.equals(n)?" +
                location + ":null,!name.isEmpty() && name.equals(n));} IProject[] getProjects(){return name.isEmpty()?new IProject[0]:new IProject[]{getProject(name)};} }");
            eval(shell, "var workspaceRoot = new Workspace();");
            eval(shell, "class Workbench { Workbench getActiveWorkbenchWindow(){return this;} String getActivePage(){return " + active + ";} }");
            eval(shell, "var workbench = new Workbench();");
            eval(shell, "record Command(boolean isDefined) {}");
            eval(shell, "class Service { Command getCommand(String id){return new Command(java.util.Arrays.asList(" + commands + ".split(\",\")).contains(id));} }");
            eval(shell, "var commandService = new Service();");
            var stream = System.out;
            System.setOut(new PrintStream(OutputStream.nullOutputStream()));
            for (String s : previous) eval(shell, s);
            System.setOut(new PrintStream(stream, true, StandardCharsets.UTF_8));
            for (String s : next) eval(shell, s);
        } catch (Exception error) { System.err.println(error.getMessage()); System.exit(1); }
    }
}
