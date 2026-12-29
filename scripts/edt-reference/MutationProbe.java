import com.e1c.edt.ai.*;
import com.e1c.edt.ai.assistent.model.*;
import com.e1c.edt.ai.tools.*;
import com.e1c.edt.ai.ui.*;
import java.io.InputStream;
import java.lang.reflect.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.*;
import java.util.concurrent.CompletableFuture;
import org.eclipse.core.internal.resources.Workspace;
import org.eclipse.core.internal.runtime.InternalPlatform;
import org.eclipse.core.resources.*;
import org.eclipse.core.runtime.IPath;
import org.eclipse.core.runtime.Plugin;
import org.eclipse.jface.text.Document;

// A separate test JVM provides the narrow Eclipse API used by the installed
// handlers. No EDT workspace, user plugin settings, remote search or editor.
public class MutationProbe {
    private static Path target;
    private static String callPrefix;
    record Disk(String name, boolean exists, String content) {}
    record Sample(String id, String name, Map<String, Object> args, ToolCallMessage result, String coverage, Disk disk) {}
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

    // Only the disposable file created by this JVM can be changed.
    private static Path checked() throws Exception {
        if (!root.equals(root.toRealPath()) || Files.isSymbolicLink(target)) throw new AssertionError(target);
        return target;
    }

    private static IFile resource() {
        return proxy(IFile.class, (self, method, args) -> switch (method.getName()) {
            case "getProject" -> project;
            case "getParent" -> project;
            case "getName" -> target.getFileName().toString();
            case "getLocation" -> IPath.fromOSString(target.toString());
            case "getProjectRelativePath" -> IPath.fromOSString(root.relativize(target).toString());
            case "getFullPath" -> IPath.fromOSString("/" + root.getParent().relativize(target));
            case "getCharset" -> "UTF-8";
            case "exists" -> Files.isRegularFile(checked(), LinkOption.NOFOLLOW_LINKS);
            case "getContents" -> Files.newInputStream(checked(), LinkOption.NOFOLLOW_LINKS);
            case "create", "setContents" -> {
                var mode = method.getName().equals("create") ? StandardOpenOption.CREATE_NEW : StandardOpenOption.TRUNCATE_EXISTING;
                Files.write(checked(), ((InputStream)args[0]).readAllBytes(), StandardOpenOption.WRITE, mode, LinkOption.NOFOLLOW_LINKS);
                yield null;
            }
            case "delete" -> { Files.delete(checked()); yield null; }
            case "refreshLocal" -> null;
            default -> throw new AssertionError(method);
        });
    }

    private static Optional<IFileDocument> document(IFile file) {
        if (!file.exists()) return Optional.empty();
        try {
            var doc = new Document(Files.readString(checked()));
            return Optional.of(proxy(IFileDocument.class, (self, method, args) -> switch (method.getName()) {
                case "isOpened", "isDirty" -> false;
                case "getDocument" -> doc;
                case "getCharset" -> StandardCharsets.UTF_8;
                case "replaceRegion" -> { doc.replace((int)args[0], (int)args[1], (String)args[2]); yield null; }
                case "setContent" -> { doc.set((String)args[0]); yield null; }
                case "save" -> {
                    Files.writeString(checked(), doc.get(), StandardOpenOption.WRITE, StandardOpenOption.TRUNCATE_EXISTING, LinkOption.NOFOLLOW_LINKS);
                    yield null;
                }
                default -> throw new AssertionError(method);
            }));
        } catch (Exception e) { throw new AssertionError(e); }
    }

    private static McpTools mutationTools() {
        var settings = proxy(ISettings.class, (self, method, args) -> switch (method.getName()) {
            case "getVerbosity" -> Verbosity.INFO;
            case "isExperimental", "isAutoOpenDiffPreview" -> false;
            default -> throw new AssertionError(method);
        });
        var markdown = new MarkdownUtils(new LinkProvider(), proxy(IFiles.class, (self, method, args) -> {
            if (!method.getName().equals("getDisplayedFileName")) throw new AssertionError(method);
            return ((java.io.File)args[0]).getName();
        }));
        var factory = new McpToolsCallMessageFactory(settings, json, markdown);
        var files = new FileSystem();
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
            case "canCreate", "canEdit", "canDelete" -> true;
            default -> throw new AssertionError(method);
        });
        var guard = proxy(IReadOnlyProjectGuard.class, (self, method, args) -> null);
        var log = proxy(ILog.class, (self, method, args) -> null);
        var monitor = proxy(ICancellationProgressMonitor.class, (self, method, args) -> null);
        var dispatch = proxy(IDispatcher.class, (self, method, args) -> {
            if (!method.getName().equals("dispatch")) throw new AssertionError(method);
            return Optional.ofNullable(((com.google.common.base.Supplier<?>)args[0]).get());
        });
        var store = proxy(IDiffPreviewStore.class, (self, method, args) -> null);
        var opener = proxy(IDiffPreviewOpener.class, (self, method, args) -> { throw new AssertionError(method); });
        var codec = new TextFileCodec();
        var prefixes = new ReadLinePrefix();
        var tracker = new FileModificationTracker();
        var refusals = new WriteRefusals();
        var replacements = new Replacements();
        var indent = new IndentationAdapter();
        var replacer = new ContentReplacer(Set.of(new SimpleReplacer(), new MultiOccurrenceReplacer(),
            new TrimmedBoundaryReplacer(replacements), new LineTrimmedReplacer(replacements),
            new BlockAnchorReplacer(replacements), new ContextAwareReplacer(replacements), new InvisibleCharsReplacer(),
            new IndentationFlexibleReplacer(replacements), new WhitespaceNormalizedReplacer(replacements),
            new EscapeNormalizedReplacer(replacements, indent)), indent);
        var write = new WriteMcpTool(json, factory, () -> monitor, files, projects, markdown, editing, guard,
            log, codec, prefixes, tracker, refusals, work);
        var read = new ReadMcpTool(json, factory, MutationProbe::document, () -> monitor, files, projects,
            markdown, tracker, codec, work);
        var edit = new EditMcpTool(json, factory, MutationProbe::document, () -> monitor, files, projects, dispatch,
            replacer, markdown, editing, guard, store, opener, settings, tracker, codec, prefixes, work);
        var delete = new DeleteMcpTool(json, factory, () -> monitor, files, projects, markdown, editing, guard,
            tracker, refusals, work);
        return new McpTools(log, settings, Set.of(write, read, edit, delete), factory, json,
            proxy(IDevToolCallRecorder.class, (self, method, args) -> null));
    }

    private static void run(String id, String name, Map<String, Object> args) throws Exception {
        run(id, name, args, id.startsWith("error-") ? "error" : "ok");
    }

    private static void run(String id, String name, Map<String, Object> args, String status) throws Exception {
        args = new TreeMap<>(args);
        var call = new McpToolCall();
        call.id = callPrefix + id;
        call.callKind = ToolCallKind.CALL;
        call.type = "function";
        call.sourceChatId = "chat";
        call.sourceMessageId = "assistant";
        call.userInstruction = "Что было сделано в рамках задачи NPL-754?";
        call.function = new McpToolCallFunctionCall();
        call.function.name = name;
        call.function.arguments = json.serialize(args);
        var batch = new McpToolCalls();
        batch.add(call);
        var result = tools.callTools(batch, () -> false).join().messages.getFirst();
        if (!status.equals(result.status)) throw new AssertionError(json.serialize(result));
        result.durationMs = 0;
        boolean exists = Files.exists(checked());
        var disk = new Disk(target.getFileName().toString(), exists, exists ? Files.readString(checked()) : null);
        cases.add(new Sample(call.id, name, args, result,
            "Original McpTools.callTools and content replacer. Writable synthetic IFile and JFace document, no editor UI.", disk));
    }

    public static void main(String[] argv) throws Exception {
        if (argv.length != 2 && !(argv.length == 3 && "plan".equals(argv[2]))) {
            throw new IllegalArgumentException("MutationProbe root destination [plan]");
        }
        boolean plan = argv.length == 3;
        callPrefix = plan ? "plan-file-" : "mutation-";
        Locale.setDefault(Locale.forLanguageTag("ru-RU"));
        root = Path.of(argv[0]).toRealPath();
        target = root.resolve(plan ? "2026_01_01_03_00_00.md" : "mutation.txt");
        if (!"Demo".equals(root.getFileName().toString()) || !root.getParent().getFileName().toString().startsWith("kent-handlers-")
            || !Files.readString(root.resolve(".project")).equals("<projectDescription><name>Demo</name></projectDescription>")
            || Files.exists(target, LinkOption.NOFOLLOW_LINKS)) throw new AssertionError("Expected fresh synthetic Demo");
        installWorkspace();
        tools = mutationTools();
        if (plan) planCalls(target.toString());
        else mutationCalls(target.toString());
        if (plan) {
            if (!Files.readString(checked()).equals("Шаг один\r\nШаг два\r\nГотово\r\n")) throw new AssertionError("Plan changed");
        } else if (Files.exists(target)) throw new AssertionError("Expected deleted file");
        Files.writeString(Path.of(argv[1]), json.serialize(cases));
    }

    private static void planCalls(String path) throws Exception {
        run("1", "Write", Map.of("path", path, "content", "План\nШаг один\n"));
        run("2", "Read", Map.of("path", path));
        run("3", "Edit", Map.of("path", path, "old_content", "один", "new_content", "два"));
        run("4", "Delete", Map.of("path", path));
        run("5", "Read", Map.of("path", path), "error");
        run("6", "Edit", Map.of("path", path, "old_content", "x", "new_content", "y"), "error");
        run("7", "Write", Map.of("path", path, "content", "      1:План"), "error");
        run("8", "Write", Map.of("path", path, "content", "Шаг один\r\nШаг два\r\nКонец\r\n"));
        run("9", "Edit", Map.of("path", path, "old_content", "Шаг", "new_content", "Пункт"), "error");
        run("10", "Edit", Map.of("path", path, "old_content", "три", "new_content", "Пункт"), "error");
        run("11", "Edit", Map.of("path", path, "old_content", "Шаг один\nШаг два\nКонец", "new_content", "Готово"), "error");
        run("12", "Edit", Map.of("path", path, "old_content", "      3:Конец", "new_content", "      3:Готово"));
        run("13", "Write", Map.of("path", path, "content", "Замена"), "error");
        run("14", "Delete", Map.of("path", path), "error");
        run("15", "Read", Map.of("path", path));
    }

    private static void mutationCalls(String path) throws Exception {
        run("error-write-path", "Write", Map.of());
        run("error-write-content", "Write", Map.of("path", path));
        run("error-write-lines", "Write", Map.of("path", path, "content", "text", "line_endings", "bad"));
        run("error-write-prefix", "Write", Map.of("path", path, "content", "      1:test"));
        run("write", "Write", Map.of("path", path, "content", "Один\nДва\nДва\n", "line_endings", "CRLF"));
        run("error-edit-old", "Edit", Map.of("path", path));
        run("error-edit-new", "Edit", Map.of("path", path, "old_content", "Один"));
        run("error-edit-occurrence", "Edit", Map.of("path", path, "old_content", "Два", "new_content", "Три", "occurrence", 0));
        run("error-edit-empty", "Edit", Map.of("path", path, "old_content", "", "new_content", "Три"));
        run("error-edit-prefix", "Edit", Map.of("path", path, "old_content", "Два", "new_content", "      2:Три"));
        run("error-edit-not-found", "Edit", Map.of("path", path, "old_content", "XYZ", "new_content", "Три"));
        run("error-edit-whole", "Edit", Map.of("path", path, "old_content", "Один\nДва\nДва", "new_content", "Три"));
        run("error-edit-multiple", "Edit", Map.of("path", path, "old_content", "Два", "new_content", "Три"));
        run("edit-occurrence", "Edit", Map.of("path", path, "old_content", "Два", "new_content", "Три", "occurrence", 2));
        run("edit", "Edit", Map.of("path", path, "old_content", "Один", "new_content", "Первый"));
        run("edit-prefix", "Edit", Map.of("path", path, "old_content", "      2:Два", "new_content", "      2:Второй"));
        run("edit-fragment", "Edit", Map.of("path", path, "old_content", "рой", "new_content", "рой2"));
        run("error-write-exists", "Write", Map.of("path", path, "content", "none"));
        run("error-delete-refused", "Delete", Map.of("path", path));
        run("overwrite", "Write", Map.of("path", path, "content", "a < b\nb & c", "overwrite", true));
        run("delete", "Delete", Map.of("path", path));
        run("error-delete-missing", "Delete", Map.of("path", path));
        run("error-delete-path", "Delete", Map.of());
    }
}
