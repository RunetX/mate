import java.lang.reflect.Proxy;
import java.nio.file.*;
import java.util.*;
import java.util.concurrent.CompletableFuture;
import com.e1c.edt.ai.*;
import com.e1c.edt.ai.assistent.model.*;
import com.e1c.edt.ai.tools.*;

// Run only against the synthetic Demo prepared by the reference harness.
// Use the installed JGitMcpTool, command classes and message factory. The
// fixture replaces the Eclipse settings and scheduler, not Git or its output.
public class GitProbe {
    private static final Json JSON = new Json();

    private static <T> T fixture(Class<T> type) {
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type},
            (self, method, args) -> {
                if (method.getName().equals("getVerbosity")) return Verbosity.INFO;
                throw new UnsupportedOperationException(method.getName());
            }));
    }

    private static Map<String, Object> run(JGitMcpTool tool, Path root, String id, String... args) {
        var params = Map.of("working_directory", root.toString(), "args", args);
        var call = new McpToolCall();
        call.id = "git-" + id;
        call.type = "function";
        call.callKind = ToolCallKind.CALL;
        call.function = new McpToolCallFunctionCall();
        call.function.name = JGitMcpTool.TOOL_NAME;
        call.function.arguments = JSON.serialize(params);
        ToolCallMessage reply = tool.call(call, () -> false).join();
        return Map.of("id", call.id, "name", call.function.name, "args", params, "result", reply);
    }

    public static void main(String[] args) throws Exception {
        Path root = Path.of(args[0]).toRealPath();
        if (!root.getFileName().toString().equals("Demo") ||
            !root.getParent().getFileName().toString().startsWith("kent-handlers-") ||
            !Files.isDirectory(root.resolve(".git"), LinkOption.NOFOLLOW_LINKS) ||
            !Files.readString(root.resolve(".project")).equals("<projectDescription><name>Demo</name></projectDescription>") ||
            !Files.readString(root.resolve("src/CommonModules/Trace/Module.bsl")).contains("NPL-754 TRACE_BSL_2f19")) {
            throw new IllegalArgumentException("Expected an isolated Demo repository");
        }
        Locale.setDefault(Locale.forLanguageTag("ru"));
        System.setProperty("user.home", root.getParent().toString());
        var markdown = new MarkdownUtils(fixture(ILinkProvider.class), fixture(IFiles.class));
        var factory = new McpToolsCallMessageFactory(fixture(ISettings.class), JSON, markdown);
        var helper = new JGitCommonHelper();
        var tool = new JGitMcpTool(JSON, factory, markdown, helper, Set.of(new JGitStatus(helper),
            new JGitLog(), new JGitGrep(), new JGitLsFiles(), new JGitRevParse(), new JGitAdd(), new JGitCommit()),
            work -> CompletableFuture.completedFuture(work.get()));
        var samples = List.of(
            run(tool, root, "status", "status"),
            run(tool, root, "status-short", "status", "--short"),
            run(tool, root, "ls", "ls-files"),
            run(tool, root, "grep", "grep", "NPL-754"),
            run(tool, root, "miss", "grep", "NO_SUCH_ISSUE"),
            run(tool, root, "grep-empty", "grep"),
            run(tool, root, "log", "log", "--oneline", "--grep=NPL-754"),
            run(tool, root, "inside", "rev-parse", "--is-inside-work-tree"),
            run(tool, root, "verify", "rev-parse", "--verify", "HEAD"),
            run(tool, root, "unknown", "not-a-command"),
            run(tool, root, "empty"),
            run(tool, root, "add-missing", "add", "nonexistent.txt"),
            run(tool, root, "add-file", "add", ".project"),
            run(tool, root, "add-all", "add", "."),
            run(tool, root, "commit-noarg", "commit"),
            run(tool, root, "commit-init", "commit", "-m", "NPL-754: trace"),
            run(tool, root, "commit-empty", "commit", "-m", "Empty"),
            run(tool, root, "add-clean", "add", ".")
        );
        Files.writeString(Path.of(args[1]), JSON.serialize(samples));
    }
}
