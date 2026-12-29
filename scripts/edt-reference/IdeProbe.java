import java.io.*;
import java.lang.reflect.Proxy;
import java.net.URI;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import javax.tools.*;

import com.e1c.edt.ai.*;
import com.e1c.edt.ai.assistent.ISessionService;
import com.e1c.edt.ai.assistent.model.*;
import com.e1c.edt.ai.tools.*;
import com.e1c.edt.ai.ui.ICurrentProjectResolver;
import com.e1c.edt.ai.ui.IDispatcher;
import org.eclipse.core.commands.AbstractHandler;
import org.eclipse.core.commands.Category;
import org.eclipse.core.commands.Command;
import org.eclipse.core.commands.CommandManager;
import org.eclipse.core.commands.ExecutionEvent;
import org.eclipse.core.internal.resources.ProjectDescriptionReader;
import org.eclipse.core.resources.*;
import org.eclipse.core.runtime.IPath;
import org.eclipse.emf.ecore.EClass;
import org.eclipse.emf.ecore.EObject;
import org.eclipse.jface.bindings.TriggerSequence;
import org.eclipse.ui.*;
import org.eclipse.ui.commands.ICommandService;
import org.eclipse.ui.keys.IBindingService;

// Run only on the synthetic Demo fixture. The original handlers and McpTools
// run unmodified. No SWT display, Eclipse workspace, network or user settings.
public class IdeProbe {
    private static final Json JSON = new Json();
    private static final String MODULE = "src/CommonModules/Trace/Module.bsl";
    private static final String CALLER = "Caller.bsl";

    // Some handlers obtain IDE services through static Eclipse entry points.
    // Give just these handlers a local view of those entry points. Compile the
    // two tiny getters in memory, using Eclipse's own interfaces for all data.
    static final class Services extends URLClassLoader {
        private static final String RESOURCES = "org.eclipse.core.resources.ResourcesPlugin";
        private static final String UI = "org.eclipse.ui.PlatformUI";
        private static final String TOOLS = "com.e1c.edt.ai.tools.";
        private final Map<String, ByteArrayOutputStream> getters = new HashMap<>();

        Services() throws Exception {
            super(new URL[]{jar(GetProjectsMcpTool.class)}, IdeProbe.class.getClassLoader());
            JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
            try (var fm = compiler.getStandardFileManager(null, null, null)) {
                fm.setLocationFromPaths(StandardLocation.CLASS_PATH,
                    List.of(Path.of(jar(IWorkspace.class).toURI()), Path.of(jar(IWorkbench.class).toURI())));
                var out = new ForwardingJavaFileManager<>(fm) {
                    @Override public JavaFileObject getJavaFileForOutput(Location l, String name, JavaFileObject.Kind kind, FileObject sibling) {
                        var buffer = new ByteArrayOutputStream();
                        getters.put(name, buffer);
                        return new SimpleJavaFileObject(URI.create("memory:///" + name), kind) {
                            @Override public OutputStream openOutputStream() { return buffer; }
                        };
                    }
                };
                var sources = List.of(getter(RESOURCES, "Workspace"), getter(UI, "Workbench"));
                if (!compiler.getTask(null, out, null, List.of("-proc:none"), null, sources).call()) throw new AssertionError("IDE fixtures");
            }
        }

        private static URL jar(Class<?> type) { return type.getProtectionDomain().getCodeSource().getLocation(); }

        private static JavaFileObject getter(String name, String type) {
            int i = name.lastIndexOf('.');
            return new SimpleJavaFileObject(URI.create("memory:///" + name.replace('.', '/') + ".java"), JavaFileObject.Kind.SOURCE) {
                @Override public String getCharContent(boolean ignored) {
                    return "package " + name.substring(0, i) + "; public class " + name.substring(i + 1) +
                        " { public static I" + type + " fixture; public static I" + type + " get" + type + "(){ return fixture; } }";
                }
            };
        }

        @Override protected synchronized Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
            Class<?> type = findLoadedClass(name);
            if (type == null) {
                if (getters.containsKey(name)) {
                    byte[] bytes = getters.get(name).toByteArray();
                    type = defineClass(name, bytes, 0, bytes.length);
                } else if (name.startsWith(TOOLS + "GetProjectsMcpTool") || name.startsWith(TOOLS + "NavigationHistoryMcpTool") ||
                        name.startsWith(TOOLS + "GetMarkersMcpTool") || name.startsWith(TOOLS + "GetCallHierarchyMcpTool") ||
                        name.equals(TOOLS + "EclipsePlatformBindingProvider") ||
                        name.startsWith(TOOLS + "GetCommandsMcpTool") || name.startsWith(TOOLS + "GetCommandCategoriesMcpTool")) {
                    type = findClass(name);
                } else return super.loadClass(name, resolve);
            }
            if (resolve) resolveClass(type);
            return type;
        }

        IMcpTool handler(String name, Object... dependencies) throws Exception {
            return (IMcpTool)loadClass(TOOLS + name + "McpTool").getConstructors()[0].newInstance(dependencies);
        }
    }

    interface Reply { Object get(String method, Object[] args); }
    private static <T> T fixture(Class<T> type, Reply reply) {
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type}, (self, method, args) ->
            switch (method.getName()) {
                case "equals" -> self == args[0];
                case "hashCode" -> System.identityHashCode(self);
                case "toString" -> type.getName();
                default -> reply.get(method.getName(), args);
            }));
    }

    private static <T> T values(Class<T> type, Map<String, ?> values) {
        return fixture(type, (name, args) -> {
            if (!values.containsKey(name)) throw new AssertionError(type.getName() + "." + name);
            return values.get(name);
        });
    }

    private static INavigationLocation location(IProject project, Path path) {
        IFile file = values(IFile.class, Map.of("getLocation", IPath.fromOSString(path.toString()), "getProject", project));
        IFileEditorInput input = values(IFileEditorInput.class, Map.of("getFile", file, "getAdapter", file));
        return values(INavigationLocation.class, Map.of("getText", path.getFileName().toString(), "getInput", input));
    }

    // Use Eclipse's own Command/Category model. VS Code exposes only the
    // command identifiers for these built-ins. Never execute an IDE command.
    private static ICommandService editorCommands() {
        var manager = new CommandManager();
        var category = manager.getCategory("editor");
        category.define("Editor", null);
        var commands = new ArrayList<Command>();
        for (String id : List.of("editor.action.formatDocument", "editor.action.commentLine")) {
            var command = manager.getCommand(id);
            command.define(id, null, category);
            command.setHandler(new AbstractHandler() {
                @Override public Object execute(ExecutionEvent event) { throw new AssertionError("Discovery cannot execute a command"); }
            });
            commands.add(command);
        }
        return values(ICommandService.class, Map.of("getDefinedCommands", commands.toArray(Command[]::new),
            "getDefinedCategories", new Category[]{category}));
    }

    private static VisualSnapshot snapshot(String source) {
        var window = new VisualWindow();
        window.title = "Visual Studio Code";
        window.isActive = true;
        var snapshot = new VisualSnapshot();
        snapshot.windows = new ArrayList<>(List.of(window));
        if (source != null) {
            var editor = new VisualEditorInfo();
            editor.title = "Module.bsl";
            editor.path = "Demo/" + MODULE;
            editor.visibleText = source;
            editor.selectedText = "NPL-754";
            editor.isDirty = false;
            editor.cursorLine = 2;
            editor.cursorColumn = 11;
            snapshot.activeEditor = editor;
        }
        return snapshot;
    }

    // Only inspect the original session metadata. No source is evaluated,
    // no remote VM is started, and there is no command execution service.
    private static IMcpTool sessionTool(IJShellBindingProvider bindings, McpToolsCallMessageFactory factory,
            ToolWork work, jdk.jshell.JShell shell) throws Exception {
        var constructor = Class.forName("com.e1c.edt.ai.tools.JShellSession").getDeclaredConstructors()[0];
        constructor.setAccessible(true);
        var session = (IJShellSession)constructor.newInstance("00000000-0000-4000-8000-000000000001", shell,
            IdeProbe.class.getClassLoader(), new ByteArrayOutputStream(), new ByteArrayOutputStream(),
            values(IRestrictedTypesValidator.class, Map.of()), Set.of(bindings), List.of());
        var manager = values(IJShellSessionManager.class, Map.of("getOrCreateSession", session));
        return new JShellSessionMcpTool(JSON, factory, manager, Set.of(bindings), false, work);
    }

    // Give the actual EDT containment predicate a small synthetic EMF tree.
    // No Xtext index or workbench is started.
    private static boolean loopFlag(String container) throws Exception {
        var owner = fixture(EObject.class, (name, args) -> switch (name) {
            case "eContainer" -> null;
            case "eClass" -> values(EClass.class, Map.of("getName", container));
            default -> throw new AssertionError(name);
        });
        var call = values(EObject.class, Map.of("eContainer", owner, "eClass", values(EClass.class, Map.of("getName", "Invocation"))));
        var type = Class.forName("com.e1c.edt.ai.ui.GetHierarchy");
        var predicate = type.getDeclaredMethod("isInLoopByContainment", EObject.class);
        predicate.setAccessible(true);
        return (boolean)predicate.invoke(type.getConstructor().newInstance(), call);
    }

    private static McpTools tools(Services services, Path root, jdk.jshell.JShell shell) throws Exception {
        var description = root == null ? null : new ProjectDescriptionReader((IWorkspace)null)
            .read(IPath.fromOSString(root.resolve(".project").toString()));
        var project = root == null ? null : values(IProject.class, Map.of("getName", description.getName(), "isOpen", true, "exists", true,
            "getDescription", description, "getLocation", IPath.fromOSString(root.toString())));
        var projects = root == null ? new IProject[0] : new IProject[]{project};
        var workspaceRoot = fixture(IWorkspaceRoot.class, (name, args) -> switch (name) {
            case "getProjects" -> projects;
            case "getProject" -> "Demo".equals(args[0]) ? project : null;
            default -> throw new AssertionError(name);
        });
        var workspace = values(IWorkspace.class, Map.of("getRoot", workspaceRoot));
        services.loadClass(Services.RESOURCES).getField("fixture").set(null, workspace);

        var locations = root == null ? new INavigationLocation[0] : new INavigationLocation[]{
            location(project, root.resolve(".project")), location(project, root.resolve(MODULE))};
        var history = fixture(INavigationHistory.class, (name, args) -> switch (name) {
            case "getLocations" -> locations;
            case "getCurrentLocation" -> locations.length == 0 ? null : locations[locations.length - 1];
            default -> throw new AssertionError(name);
        });
        var page = values(IWorkbenchPage.class, Map.of("getNavigationHistory", history));
        var window = values(IWorkbenchWindow.class, Map.of("getActivePage", page));
        var commands = editorCommands();
        var bindings = values(IBindingService.class, Map.of("getActiveBindingsFor", new TriggerSequence[0]));
        var workbench = fixture(IWorkbench.class, (name, args) -> {
            if (name.equals("getActiveWorkbenchWindow")) return window;
            if (name.equals("getService") && args[0] == ICommandService.class) return commands;
            if (name.equals("getService") && args[0] == IBindingService.class) return bindings;
            if (name.equals("getService") && args[0] == org.eclipse.ui.handlers.IHandlerService.class) return null;
            throw new AssertionError(name);
        });
        services.loadClass(Services.UI).getField("fixture").set(null, workbench);

        String source = root == null ? null : Files.readString(root.resolve(MODULE));
        var settings = values(ISettings.class, Map.of("isExperimental", false, "getVerbosity", Verbosity.INFO));
        var log = fixture(ILog.class, (name, args) -> null);
        var files = fixture(IFiles.class, (name, args) -> {
            if (!name.equals("getDisplayedFileName")) throw new AssertionError(name);
            return ((File)args[0]).getName();
        });
        var markdown = new MarkdownUtils(new LinkProvider(), files);
        var factory = new McpToolsCallMessageFactory(settings, JSON, markdown);
        var work = new ToolWork();
        var session = new Session();
        session.sessionId = "S:test";
        var sessions = values(ISessionService.class, Map.of("getSessionAsync", CompletableFuture.completedFuture(Optional.of(session))));
        var dispatcher = fixture(IDispatcher.class, (name, args) -> Optional.ofNullable(((com.google.common.base.Supplier<?>)args[0]).get()));
        var provider = fixture(IVisualContextProvider.class, (name, args) -> snapshot(source));
        var projectTools = fixture(IProjectTools.class, (name, args) -> {
            if (!name.equals("getProjectFile")) throw new AssertionError(name);
            return root != null && project == args[0] && root.resolve(MODULE).toString().equals(args[1])
                ? Optional.of(values(IFile.class, Map.of("exists", true))) : Optional.empty();
        });
        var eclipse = (IJShellBindingProvider)services.loadClass("com.e1c.edt.ai.tools.EclipsePlatformBindingProvider")
            .getConstructor().newInstance();
        IGetHierarchy hierarchy = (name, module, line, direction, depth) -> {
            if (!"Demo".equals(name) || depth != 3) throw new AssertionError("Unexpected project/depth");
            boolean callers = direction == IGetHierarchy.Direction.CALLERS;
            var target = new IGetHierarchy.CallHierarchyEntry();
            target.projectName = name;
            target.modulePath = CALLER;
            if (MODULE.equals(module) && line == 1) {
                if (!callers) return List.of();
                target.lineNumber = 1;
                target.methodSignature = "Старт";
                target.inLoop = loopFlag("Method");
            } else if (CALLER.equals(module) && line == (callers ? 9 : 4)) {
                target.lineNumber = callers ? 4 : 9;
                target.methodSignature = callers ? "Повтор" : "Проверка";
                target.inLoop = loopFlag("ForEachStatement");
            } else throw new AssertionError("Unexpected method");
            // GetHierarchy.convertReferenceDescriptionsGroup in 1.1.1
            // assigns neither offset nor length for either direction.
            if (!Files.readAllLines(root.resolve(CALLER)).get(target.lineNumber - 1).contains(target.methodSignature)) {
                throw new AssertionError("Wrong synthetic BSL method");
            }
            return List.of(target);
        };
        Set<IMcpTool> handlers = Set.of(
            services.handler("GetCallHierarchy", JSON, factory, hierarchy, markdown),
            new JShellManualMcpTool(JSON, factory, Set.of((IJShellManualProvider)eclipse, new EclipseManualCatalog(JSON)), false, work),
            sessionTool(eclipse, factory, work, shell),
            services.handler("GetProjects", log, JSON, factory, sessions, Set.of(), markdown,
                values(IEditingSupport.class, Map.of("isReadOnly", false)),
                values(ICurrentProjectResolver.class, Map.of("resolve", Optional.ofNullable(project))),
                values(IProjectUuidProvider.class, Map.of("getUuid", "project")), work),
            services.handler("NavigationHistory", JSON, factory, dispatcher, markdown, work),
            services.handler("GetCommandCategories", JSON, factory, markdown, true, work),
            services.handler("GetCommands", JSON, factory, markdown, dispatcher, true, work),
            services.handler("GetMarkers", JSON, factory, values(IBuildWaiter.class, Map.of()), markdown, projectTools,
                Set.of(), values(IQueryCheckControl.class, Map.of())),
            new GetProfilingHistoryMcpTool(JSON, factory, values(IProfilingServiceHelper.class, Map.of("hasResults", false))),
            new GetVisualContextMcpTool(JSON, factory, () -> provider, work));
        return new McpTools(log, settings, handlers, factory, JSON, fixture(IDevToolCallRecorder.class, (name, args) -> null));
    }

    record Sample(String id, String name, Map<String, ?> args, ToolCallMessage result, String coverage) {}

    private static Sample run(McpTools tools, String id, String name, Map<String, ?> args) throws Exception {
        args = new TreeMap<>(args);
        var call = new McpToolCall();
        call.id = "ide-" + id;
        call.callKind = ToolCallKind.CALL;
        call.type = "function";
        call.function = new McpToolCallFunctionCall();
        call.function.name = name;
        call.function.arguments = JSON.serialize(args);
        var calls = new McpToolCalls();
        calls.add(call);
        var message = tools.callTools(calls, () -> false).get(15, TimeUnit.SECONDS).messages.getFirst();
        boolean error = id.endsWith("-invalid") || id.equals("profiling-no-results");
        if (!(error ? "error" : "ok").equals(message.status)) throw new AssertionError(JSON.serialize(message));
        return new Sample(call.id, name, args, message, switch (name) {
            case "GetProjects" -> "McpTools + GetProjectsMcpTool + ProjectDescriptionReader, synthetic workspace, project, session and permissions";
            case "NavigationHistory" -> "McpTools + NavigationHistoryMcpTool, synthetic workbench and INavigationLocation list";
            case "GetVisualContext" -> "McpTools + GetVisualContextMcpTool, synthetic VisualSnapshot without SWT or clipboard";
            case "GetMarkers" -> "McpTools + GetMarkersMcpTool, synthetic project with no AI markers, no validation";
            case "GetCallHierarchy" -> "McpTools + GetCallHierarchyMcpTool + GetHierarchy.isInLoopByContainment, synthetic EMF nodes and two BSL modules, no Eclipse index";
            case "JShellManual" -> "McpTools + JShellManualMcpTool, original EclipsePlatformBindingProvider and EclipseManualCatalog";
            case "JShellSession" -> "McpTools + JShellSessionMcpTool + JShellSession, fixed session id, synthetic workbench without IHandlerService, no evaluation";
            case "GetProfilingHistory" -> "McpTools + GetProfilingHistoryMcpTool, empty synthetic profiling service";
            case "GetCommands", "GetCommandCategories" -> "McpTools + " + name + "McpTool, Eclipse CommandManager with two synthetic editor commands";
            default -> throw new AssertionError(name);
        });
    }

    public static void main(String[] args) throws Exception {
        Locale.setDefault(Locale.forLanguageTag("ru-RU"));
        var root = Path.of(args[0]).toRealPath();
        if (!root.getFileName().toString().equals("Demo") ||
            !Files.readString(root.resolve(".project")).equals("<projectDescription><name>Demo</name></projectDescription>") ||
            !Files.readString(root.resolve(MODULE)).equals("Процедура Тест()\n// NPL-754 TRACE_BSL_2f19\nКонецПроцедуры\n")) {
            throw new IllegalArgumentException("Expected the synthetic Demo fixture");
        }
        var cases = new ArrayList<Sample>();
        try (var services = new Services(); var shell = jdk.jshell.JShell.builder().executionEngine("local").build()) {
            var tools = tools(services, root, shell);
            cases.add(run(tools, "projects", "GetProjects", Map.of()));
            cases.add(run(tools, "visual", "GetVisualContext", Map.of()));
            cases.add(run(tools, "visual-focused", "GetVisualContext", Map.of("scope", "focused_window", "max_field_length", 3)));
            cases.add(run(tools, "navigation", "NavigationHistory", Map.of()));
            cases.add(run(tools, "navigation-last", "NavigationHistory", Map.of("max_entries", 1)));
            cases.add(run(tools, "navigation-default", "NavigationHistory", Map.of("max_entries", 0)));
            cases.add(run(tools, "navigation-invalid", "NavigationHistory", Map.of("max_entries", "invalid")));
            cases.add(run(tools, "categories", "GetCommandCategories", Map.of()));
            cases.add(run(tools, "commands", "GetCommands", Map.of("category_id", "editor")));
            cases.add(run(tools, "commands-case", "GetCommands", Map.of("category_id", "EDITOR")));
            cases.add(run(tools, "commands-all", "GetCommands", Map.of("category_id", "uncategorized")));
            cases.add(run(tools, "commands-unknown", "GetCommands", Map.of("category_id", "unknown")));
            cases.add(run(tools, "markers", "GetMarkers", Map.of("project_name", "Demo", "marker_type", "ai_marker")));
            cases.add(run(tools, "markers-file", "GetMarkers", Map.of("project_name", "Demo", "marker_type", "ai_marker",
                "path", root.resolve(MODULE).toString())));
            cases.add(run(tools, "markers-unknown", "GetMarkers", Map.of("project_name", "Demo", "marker_type", "invalid")));
            cases.add(run(tools, "markers-invalid", "GetMarkers", Map.of("marker_type", "ai_marker")));
            cases.add(run(tools, "profiling-no-results", "GetProfilingHistory", Map.of("result_type", "all")));
            cases.add(run(tools, "profiling-invalid", "GetProfilingHistory", Map.of("result_type", "name")));
            cases.add(run(tools, "hierarchy", "GetCallHierarchy", Map.of("project_name", "Demo", "module_path", MODULE,
                "line_number", 1, "method_signature", "Тест()")));
            cases.add(run(tools, "hierarchy-leaf", "GetCallHierarchy", Map.of("project_name", "Demo", "module_path", MODULE,
                "line_number", 1, "method_signature", "Тест()", "direction", "CALLEES")));
            cases.add(run(tools, "hierarchy-loop-callers", "GetCallHierarchy", Map.of("project_name", "Demo", "module_path", CALLER,
                "line_number", 9, "method_signature", "Проверка()", "direction", "CALLERS")));
            cases.add(run(tools, "hierarchy-loop-callees", "GetCallHierarchy", Map.of("project_name", "Demo", "module_path", CALLER,
                "line_number", 4, "method_signature", "Повтор()", "direction", "CALLEES")));
            cases.add(run(tools, "hierarchy-invalid", "GetCallHierarchy", Map.of("project_name", "Demo", "module_path", MODULE,
                "line_number", 0, "method_signature", "Тест()")));
            cases.add(run(tools, "manual", "JShellManual", Map.of()));
            cases.add(run(tools, "manual-browse", "JShellManual", Map.of("category", "misc", "api_scope", "edt")));
            cases.add(run(tools, "manual-exact", "JShellManual", Map.of("scenario", " workspace_projects ", "api_scope", "Eclipse")));
            cases.add(run(tools, "manual-fuzzy", "JShellManual", Map.of("scenario", "project", "max_results", 1)));
            cases.add(run(tools, "manual-miss", "JShellManual", Map.of("scenario", "active_unknown")));
            cases.add(run(tools, "manual-scope", "JShellManual", Map.of("api_scope", "edt")));
            cases.add(run(tools, "manual-invalid", "JShellManual", Map.of("max_results", "invalid")));
            cases.add(run(tools, "shell-session", "JShellSession", Map.of()));
            var empty = tools(services, null, shell);
            cases.add(run(empty, "projects-empty", "GetProjects", Map.of()));
            cases.add(run(empty, "visual-empty", "GetVisualContext", Map.of()));
            cases.add(run(empty, "navigation-empty", "NavigationHistory", Map.of()));
        }
        Files.writeString(Path.of(args[1]), JSON.serialize(cases));
    }
}
