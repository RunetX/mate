import com.e1c.edt.ai.*;
import com.e1c.edt.ai.assistent.model.*;
import com.e1c.edt.ai.tools.*;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Proxy;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;
import java.util.concurrent.CompletableFuture;

// Validation only. No process runner, web client, or simulated I/O responses.
public class ExternalProbe {
    record Sample(String id, String name, Map<String, Object> args, ToolCallMessage result, String coverage) {}
    private static final Json json = new Json();
    private static final List<Sample> cases = new ArrayList<>();
    private static volatile boolean attempted;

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
        var fetch = new FetchMcpTool(json, factory, forbidden(IWebFetcher.class), forbidden(IHtmlToMarkdown.class),
            new SearchEngineGuard(), work);
        var execute = new ExecuteMcpTool(environment, json, factory, forbidden(IProcessRunner.class), true);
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
        if (attempted || !"error".equals(result.status)) throw new AssertionError(json.serialize(result));
        cases.add(new Sample(call.id, name, args, result,
            "Original McpTools and " + name + "McpTool argument validation only. No HTTP or process execution."));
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
        Files.writeString(Path.of(argv[1]), json.serialize(cases));
    }
}
