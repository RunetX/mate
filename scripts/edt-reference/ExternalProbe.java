import com.e1c.edt.ai.*;
import com.e1c.edt.ai.assistent.model.*;
import com.e1c.edt.ai.tools.*;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Proxy;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;
import java.util.concurrent.CompletableFuture;

// No network or process execution. Both successful transports accept one fixed input.
public class ExternalProbe {
    record Sample(String id, String name, Map<String, Object> args, ToolCallMessage result, String coverage) {}
    private static final Json json = new Json();
    private static final List<Sample> cases = new ArrayList<>();
    private static volatile boolean attempted;
    private static final String PAGE = "https://example.test/npl";
    private static int downloads, processes;

    private static <T> T proxy(Class<T> type, InvocationHandler handler) {
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type}, handler));
    }

    private static <T> T forbidden(Class<T> type) {
        return proxy(type, (self, method, args) -> {
            attempted = true;
            throw new AssertionError("Unexpected external action: " + method);
        });
    }

    private static McpTools handlers() {
        var settings = proxy(ISettings.class, (self, method, args) -> switch (method.getName()) {
            case "getVerbosity" -> Verbosity.INFO;
            case "isExperimental" -> false;
            default -> throw new AssertionError(method);
        });
        var environment = proxy(IEnvironment.class, (self, method, args) -> switch (method.getName()) {
            case "getOSName" -> "Test OS";
            case "getOSVersion" -> "10.0";
            case "getArch" -> "amd64";
            default -> throw new AssertionError(method);
        });
        var markdown = new MarkdownUtils(new LinkProvider(), forbidden(IFiles.class));
        var factory = new McpToolsCallMessageFactory(settings, json, markdown);
        IToolWork work = action -> CompletableFuture.completedFuture(action.get());
        IWebFetcher pages = (uri, cancel) -> {
            if (!PAGE.equals(uri.toString()) || ++downloads != 1) throw new AssertionError(uri);
            return new WebResponse(200, PAGE, "text/plain", "NPL-754 demo", false, null);
        };
        IProcessRunner runner = (command, cwd, args, timeout, unit, limit) -> {
            if (!"node".equals(command) || !List.of("--version").equals(args) || ++processes != 1)
                throw new AssertionError(command);
            var output = new ProcessResult();
            output.stdOut = "v22.0.0\n";
            output.stdErr = "";
            return CompletableFuture.completedFuture(Optional.of(output));
        };
        var fetch = new FetchMcpTool(json, factory, pages, forbidden(IHtmlToMarkdown.class),
            new SearchEngineGuard(), work);
        var execute = new ExecuteMcpTool(environment, json, factory, runner, true);
        return new McpTools(proxy(ILog.class, (self, method, args) -> null), settings, Set.of(fetch, execute), factory,
            json, proxy(IDevToolCallRecorder.class, (self, method, args) -> null));
    }

    private static void check(McpTools tools, String id, String name, Map<String, Object> args) {
        var call = new McpToolCall();
        call.id = "external-" + id;
        call.callKind = ToolCallKind.CALL;
        call.type = "function";
        call.sourceChatId = "chat";
        call.sourceMessageId = "assistant";
        call.function = new McpToolCallFunctionCall();
        call.function.name = name;
        call.function.arguments = json.serialize(args);
        var batch = new McpToolCalls();
        batch.add(call);
        var result = tools.callTools(batch, () -> false).join().messages.getFirst();
        var success = id.endsWith("-ok");
        if (attempted || !(success ? "ok" : "error").equals(result.status)) throw new AssertionError(json.serialize(result));
        cases.add(new Sample(call.id, name, args, result,
            "Original McpTools and " + name + "McpTool " + (success ? "with fixed transport output." : "argument validation only.")
            + " No HTTP or process execution."));
    }

    public static void main(String[] argv) throws Exception {
        Locale.setDefault(Locale.forLanguageTag("ru-RU"));
        var root = Path.of(argv[0]).toRealPath();
        if (!"Demo".equals(root.getFileName().toString()) || !root.getParent().getFileName().toString().startsWith("kent-handlers-")
            || !Files.readString(root.resolve(".project")).equals("<projectDescription><name>Demo</name></projectDescription>")) {
            throw new AssertionError("Expected synthetic Demo");
        }
        var tools = handlers();
        check(tools, "fetch-required", "Fetch", Map.of());
        check(tools, "fetch-blank", "Fetch", Map.of("url", "  "));
        check(tools, "fetch-relative", "Fetch", Map.of("url", "docs/page"));
        check(tools, "fetch-invalid", "Fetch", Map.of("url", "https://example.test/bad path"));
        check(tools, "fetch-escape", "Fetch", Map.of("url", "https://example.test/%zz"));
        check(tools, "fetch-scheme", "Fetch", Map.of("url", "ftp://example.test/doc"));
        check(tools, "fetch-user", "Fetch", Map.of("url", "https://demo@example.test/page"));
        check(tools, "fetch-search", "Fetch", Map.of("url", "https://docs.google.test/"));
        check(tools, "fetch-type", "Fetch", Map.of("url", List.of()));
        check(tools, "execute-required", "Execute", Map.of());
        check(tools, "execute-blank", "Execute", Map.of("executable", "  "));
        check(tools, "execute-args", "Execute", Map.of("args", "invalid"));
        check(tools, "execute-timeout", "Execute", Map.of("timeout", "invalid"));
        if (downloads != 0 || processes != 0) throw new AssertionError("Unexpected transport call");
        check(tools, "fetch-ok", "Fetch", Map.of("url", PAGE));
        check(tools, "execute-ok", "Execute", Map.of("executable", "node", "args", List.of("--version")));
        if (downloads != 1 || processes != 1) throw new AssertionError("Missing transport call");
        Files.writeString(Path.of(argv[1]), json.serialize(cases));
    }
}
