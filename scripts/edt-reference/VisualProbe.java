import com.e1c.edt.ai.*;
import com.e1c.edt.ai.assistent.model.*;
import com.e1c.edt.ai.tools.*;
import com.e1c.edt.ai.ui.*;
import java.io.InputStream;
import java.lang.reflect.*;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.CompletableFuture;
import org.eclipse.core.internal.resources.Workspace;
import org.eclipse.core.internal.runtime.InternalPlatform;
import org.eclipse.core.resources.*;
import org.eclipse.core.runtime.IPath;
import org.eclipse.core.runtime.Plugin;

// A separate test JVM provides the narrow Eclipse API used by the installed
// handlers. SVG file contents and IDE resources exist only in memory.
public class VisualProbe {
    private static Path target;
    private static byte[] saved;
    record Sample(String id, String name, Map<String, Object> args, ToolCallMessage result, String coverage, String saved) {}
    private static final Json json = new Json();
    private static final List<Sample> cases = new ArrayList<>();
    private static Path root;
    private static IProject project;
    private static McpTools tools;

    private static <T> T proxy(Class<T> type, InvocationHandler handler) {
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{ type }, handler));
    }

    private static void set(Class<?> type, Object host, String name, Object value) throws Exception {
        var field = type.getDeclaredField(name);
        field.setAccessible(true);
        field.set(host, value);
    }

    private static void installWorkspace() throws Exception {
        // ResourcesPlugin.getWorkspace() is static. Give this process its own
        // location and root without starting the platform or opening the IDE.
        System.setProperty("osgi.os", "win32");
        IPath location = IPath.fromOSString(root.getParent().toString());
        var plugin = new ResourcesPlugin();
        set(ResourcesPlugin.class, null, "plugin", plugin);
        set(InternalPlatform.class, InternalPlatform.getDefault(), "cachedInstanceLocation", location);
        set(Plugin.class, plugin, "stateLocation", location);
        var type = Class.forName(ResourcesPlugin.class.getName() + "$WorkspaceInitCustomizer");
        var ctor = type.getDeclaredConstructors()[0];
        ctor.setAccessible(true);
        var customizer = ctor.newInstance(plugin, null);
        set(ResourcesPlugin.class, plugin, "workspaceInitCustomizer", customizer);
        project = proxy(IProject.class, (self, method, args) -> switch (method.getName()) {
            case "exists", "isOpen" -> true;
            case "getName" -> "Demo";
            case "getLocation" -> IPath.fromOSString(root.toString());
            case "refreshLocal" -> null;
            default -> throw new AssertionError(method);
        });
        var workspaceRoot = proxy(IWorkspaceRoot.class, (self, method, args) -> switch (method.getName()) {
            case "getLocation" -> location;
            case "getProjects" -> project == null ? new IProject[0] : new IProject[]{ project };
            case "getProject" -> "Demo".equals(args[0]) ? project : null;
            default -> throw new AssertionError(method);
        });
        set(type, customizer, "workspace", new Workspace() {
            @Override public IWorkspaceRoot getRoot() { return workspaceRoot; }
        });
    }

    private static IFile resource() {
        return proxy(IFile.class, (self, method, args) -> switch (method.getName()) {
            case "getProject", "getParent" -> project;
            case "getName" -> target.getFileName().toString();
            case "getLocation" -> IPath.fromOSString(target.toString());
            case "exists" -> saved != null;
            case "create" -> {
                if (saved != null) throw new AssertionError("File is not new");
                saved = ((InputStream)args[0]).readAllBytes();
                yield null;
            }
            case "refreshLocal" -> null;
            default -> throw new AssertionError(method);
        });
    }

    private static McpTools visualTools() {
        var settings = proxy(ISettings.class, (self, method, args) -> switch (method.getName()) {
            case "getVerbosity" -> Verbosity.INFO;
            case "isExperimental" -> false;
            default -> throw new AssertionError(method);
        });
        var markdown = new MarkdownUtils(new LinkProvider(), proxy(IFiles.class, (self, method, args) -> {
            if (!method.getName().equals("getDisplayedFileName")) throw new AssertionError(method);
            return ((java.io.File)args[0]).getName();
        }));
        var factory = new McpToolsCallMessageFactory(settings, json, markdown);
        var files = proxy(IFileSystem.class, (self, method, args) -> {
            if (!target.toString().equals(args[0])) throw new AssertionError(method);
            return switch (method.getName()) {
                case "fileExists" -> saved != null;
                case "readAllBytes" -> saved;
                default -> throw new AssertionError(method);
            };
        });
        var projects = new IProjectTools() {
            public String determineProjectName(String path) {
                if (!Path.of(path).equals(target)) throw new AssertionError(path);
                return "Demo";
            }
            public Optional<IFile> getProjectFile(IProject project, String path) {
                if (!Path.of(path).equals(target)) throw new AssertionError(path);
                return Optional.of(resource());
            }
        };
        IToolWork work = action -> CompletableFuture.completedFuture(action.get());
        var editing = proxy(IEditingSupport.class, (self, method, args) -> switch (method.getName()) {
            case "canCreate" -> true;
            default -> throw new AssertionError(method);
        });
        var guard = proxy(IReadOnlyProjectGuard.class, (self, method, args) -> null);
        var log = proxy(ILog.class, (self, method, args) -> null);
        var monitor = proxy(ICancellationProgressMonitor.class, (self, method, args) -> null);
        var svg = new SvgMcpTool(json, factory, () -> monitor, files, projects, markdown, editing, guard,
            new SvgSanitizer(), log, work);
        return new McpTools(log, settings, Set.of(svg), factory, json,
            proxy(IDevToolCallRecorder.class, (self, method, args) -> null));
    }

    private static void run(String id, Map<String, Object> args) throws Exception {
        args = new TreeMap<>(args);
        var call = new McpToolCall();
        call.id = "visual-" + id;
        call.callKind = ToolCallKind.CALL;
        call.type = "function";
        call.sourceChatId = "chat";
        call.sourceMessageId = "assistant";
        call.userInstruction = "Что было сделано в рамках задачи NPL-754?";
        call.function = new McpToolCallFunctionCall();
        call.function.name = "Svg";
        call.function.arguments = json.serialize(args);
        var batch = new McpToolCalls();
        batch.add(call);
        var result = tools.callTools(batch, () -> false).join().messages.getFirst();
        if (!(id.startsWith("error-") ? "error" : "ok").equals(result.status)) throw new AssertionError(json.serialize(result));
        result.durationMs = 0;
        cases.add(new Sample(call.id, "Svg", args, result,
            "Original SvgMcpTool and SvgSanitizer. In-memory project file only, no UI.",
            saved == null ? null : new String(saved, StandardCharsets.UTF_8)));
    }

    public static void main(String[] argv) throws Exception {
        Locale.setDefault(Locale.forLanguageTag("ru-RU"));
        root = Path.of(argv[0]).toRealPath();
        if (!"Demo".equals(root.getFileName().toString())) throw new AssertionError("Expected Demo");
        target = root.resolve("visual.svg");
        installWorkspace();
        tools = visualTools();
        String path = target.toString();
        String source = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 20 10\"><rect y=\"2\" x=\"1\" width=\"4\" height=\"5\"/><text>Тест &amp; текст</text></svg>";
        run("error-path", Map.of());
        run("error-extension", Map.of("path", root.resolve("visual.txt").toString()));
        run("error-action", Map.of("action", "other", "path", path));
        run("error-save", Map.of("path", path));
        run("error-check", Map.of("action", "check", "path", path));
        run("error-missing", Map.of("action", "preview", "path", path));
        run("check", Map.of("action", "check", "path", path, "content", source, "title", "Тест & <текст>"));
        run("check-dimensions", Map.of("action", " CHECK ", "path", path, "content",
            "<svg xmlns=\"http://www.w3.org/2000/svg\" height=\"50\" width=\"100\"><g><circle/></g><g/></svg>"));
        run("check-empty", Map.of("action", "check", "path", path, "content", "<svg/>"));
        run("check-invalid", Map.of("action", "check", "path", path, "content", "<rect/>"));
        run("error-save-invalid", Map.of("action", "save", "path", path, "content", "<rect/>"));
        run("save", Map.of("path", path, "content", source));
        run("preview", Map.of("action", "preview", "path", path, "title", "Preview"));
        Files.writeString(Path.of(argv[1]), json.serialize(cases));
    }
}
