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
import com.e1c.edt.ai.skills.*;
import com.e1c.edt.ai.tools.*;
import com.e1c.edt.ai.tools.debug.DebugMcpTool;
import com.e1c.edt.ai.tools.debug.IDebugCommand;
import org.eclipse.debug.core.IBreakpointManager;
import org.eclipse.debug.core.model.IBreakpoint;
import com.e1c.edt.ai.ui.ICurrentProjectResolver;
import com.e1c.edt.ai.ui.IDispatcher;
import com.e1c.edt.ai.ui.IResourceProvider;
import com.e1c.edt.ai.ui.IWorkmateLocations;
import com.e1c.edt.ai.ui.ProfilingServiceHelper;
import com._1c.g5.v8.dt.profiling.core.IProfilingService;
import com._1c.g5.v8.dt.profiling.core.IProfilingResult;
import com._1c.g5.v8.dt.profiling.core.ILineProfilingResult;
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
    // static getters in memory, using Eclipse's own interfaces for all data.
    static final class Services extends URLClassLoader {
        private static final String RESOURCES = "org.eclipse.core.resources.ResourcesPlugin";
        private static final String DEBUG = "org.eclipse.debug.core.DebugPlugin";
        private static final String UI = "org.eclipse.ui.PlatformUI";
        private static final String TOOLS = "com.e1c.edt.ai.tools.";
        private final Map<String, ByteArrayOutputStream> getters = new HashMap<>();

        Services() throws Exception {
            super(new URL[]{jar(GetProjectsMcpTool.class)}, IdeProbe.class.getClassLoader());
            JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
            try (var fm = compiler.getStandardFileManager(null, null, null)) {
                fm.setLocationFromPaths(StandardLocation.CLASS_PATH,
                    List.of(Path.of(jar(IWorkspace.class).toURI()), Path.of(jar(IWorkbench.class).toURI()), Path.of(jar(IBreakpointManager.class).toURI())));
                var out = new ForwardingJavaFileManager<>(fm) {
                    @Override public JavaFileObject getJavaFileForOutput(Location l, String name, JavaFileObject.Kind kind, FileObject sibling) {
                        var buffer = new ByteArrayOutputStream();
                        getters.put(name, buffer);
                        return new SimpleJavaFileObject(URI.create("memory:///" + name), kind) {
                            @Override public OutputStream openOutputStream() { return buffer; }
                        };
                    }
                };
                var sources = List.of(getter(RESOURCES, "Workspace"), getter(UI, "Workbench"), getter(DEBUG, "BreakpointManager"));
                if (!compiler.getTask(null, out, null, List.of("-proc:none"), null, sources).call()) throw new AssertionError("IDE fixtures");
            }
        }

        private static URL jar(Class<?> type) { return type.getProtectionDomain().getCodeSource().getLocation(); }

        private static JavaFileObject getter(String name, String type) {
            int i = name.lastIndexOf('.');
            return new SimpleJavaFileObject(URI.create("memory:///" + name.replace('.', '/') + ".java"), JavaFileObject.Kind.SOURCE) {
                @Override public String getCharContent(boolean ignored) {
                    if (name.equals(DEBUG)) return "package org.eclipse.debug.core; public class DebugPlugin { " +
                        "public static IBreakpointManager fixture; public static DebugPlugin getDefault(){return new DebugPlugin();}" +
                        "public IBreakpointManager getBreakpointManager(){return fixture;} }";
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
                        name.startsWith(TOOLS + "SetMarkersMcpTool") || name.startsWith(TOOLS + "DeleteMarkersMcpTool") ||
                        name.equals(TOOLS + "debug.ListBreakpointsCommand") ||
                        name.startsWith(TOOLS + "WorkspaceProjectImporter") ||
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

    // Same 4 ms measurement as the CPU profile in edtReference.test.ts. Only
    // raw timings are fixtures. EDT aggregates, filters and serializes them.
    private static final List<IProfilingResult> profiles = new ArrayList<>();

    private static ILineProfilingResult line(int number, String code, long own, long total) {
        return values(ILineProfilingResult.class, Map.of("getModuleName", MODULE, "getMethodSignature", "Тест",
            "getLineNo", number, "getLine", code, "getFrequency", 1L, "getPureDurability", own,
            "getDurability", total, "getPercentage", total / 40.0));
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

    private static boolean windowFocused = true;

    private static void tabs(VisualWindow window, String... labels) {
        var field = new VisualField();
        field.kind = "tabs";
        if (labels.length > 0) {
            field.options = Arrays.asList(labels);
            field.value = labels[0];
            var group = new VisualGroup();
            group.title = field.value;
            window.groups.add(group);
        }
        window.fields.add(field);
    }

    private static VisualSnapshot snapshot(String source) {
        var window = new VisualWindow();
        window.title = "Visual Studio Code";
        if (windowFocused) window.isActive = true;
        window.groups = new ArrayList<>();
        window.fields = new ArrayList<>();
        if (source == null) tabs(window);
        else tabs(window, "Module.bsl", ".project");
        tabs(window, "Кент");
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

    private static final String SESSION = "00000000-0000-4000-8000-000000000001";
    private static final String EXPRESSION = "int total = 2 + 3;";
    private static IJShellSessionManager shellManager(IJShellBindingProvider bindings, jdk.jshell.JShell shell) throws Exception {
        var constructor = Class.forName("com.e1c.edt.ai.tools.JShellSession").getDeclaredConstructors()[0];
        constructor.setAccessible(true);
        var session = (IJShellSession)constructor.newInstance(SESSION, shell,
            IdeProbe.class.getClassLoader(), new ByteArrayOutputStream(), new ByteArrayOutputStream(),
            fixture(IRestrictedTypesValidator.class, (method, args) -> {
                if (!method.equals("validate") || !EXPRESSION.equals(args[0])) throw new AssertionError("Only fixed arithmetic");
                return null;
            }), Set.of(bindings), List.of());
        return fixture(IJShellSessionManager.class, (method, args) -> switch (method) {
            case "getOrCreateSession" -> session;
            case "getSession" -> SESSION.equals(args[0]) ? session : null;
            default -> throw new AssertionError(method);
        });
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

    // Supply the configuration model's DIRECT permission. Let EDT decide
    // both GetProjects.read_only and whether its write guard accepts Demo.
    private static IEditingSupport editingSupport(ILog log, boolean permitted) {
        var config = values(com._1c.g5.v8.dt.metadata.mdclass.Configuration.class, Map.of());
        var project = values(com._1c.g5.v8.dt.core.platform.IConfigurationProject.class, Map.of("getConfiguration", config));
        return new com.e1c.edt.ai.context.EditingSupport(
            values(com.e1c.edt.ai.context.IBmObjectProvider.class, Map.of()),
            fixture(com._1c.g5.v8.dt.core.model.IModelEditingSupport.class, (name, args) -> {
                if (!name.equals("canEdit") || args[0] != config ||
                    args[1] != com._1c.g5.v8.dt.core.model.EditingMode.DIRECT) throw new AssertionError(name);
                return permitted;
            }),
            values(com._1c.g5.v8.dt.core.platform.IV8ProjectManager.class, Map.of("getProject", project)),
            log);
    }

    private static McpTools tools(Services services, Path root, jdk.jshell.JShell shell, Path descriptor) throws Exception {
        var description = root == null ? null : new ProjectDescriptionReader((IWorkspace)null)
            .read(IPath.fromOSString(descriptor.toString()));
        var project = root == null ? null : values(IProject.class, Map.of("getName", description.getName(), "isNatureEnabled", true, "isOpen", true, "exists", true,
            "isAccessible", true, "getDescription", description, "getLocation", IPath.fromOSString(root.toString())));
        var log = fixture(ILog.class, (name, args) -> null);
        var editing = editingSupport(log, true);
        if (project != null) {
            new ReadOnlyProjectGuard(editing).checkWritable(project);
            var protectedConfig = editingSupport(log, false);
            if (!protectedConfig.isReadOnly(project)) throw new AssertionError("Expected a protected configuration");
            try {
                new ReadOnlyProjectGuard(protectedConfig).checkWritable(project);
                throw new AssertionError("Missing protection against direct edits");
            } catch (ToolException expected) { /* protected configuration */ }
        }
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
        var files = fixture(IFiles.class, (name, args) -> {
            if (!name.equals("getDisplayedFileName")) throw new AssertionError(name);
            var file = (File)args[0];
            if (file.toPath().endsWith("src/CommonModules/Trace/Module.bsl")) return "CommonModule→Trace→Module";
            return file.getName();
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
        var manager = shellManager(eclipse, shell);
        services.loadClass(Services.DEBUG).getField("fixture").set(null,
            values(IBreakpointManager.class, Map.of("getBreakpoints", new IBreakpoint[0])));
        var listBreakpoints = (IDebugCommand)services.loadClass("com.e1c.edt.ai.tools.debug.ListBreakpointsCommand")
            .getConstructor().newInstance();
        Set<IMcpTool> handlers = Set.of(
            new DebugMcpTool(JSON, factory, Set.of(listBreakpoints)),
            services.handler("GetCallHierarchy", JSON, factory, hierarchy, markdown),
            new JShellManualMcpTool(JSON, factory, Set.of((IJShellManualProvider)eclipse, new EclipseManualCatalog(JSON)), false, work),
            new JShellSessionMcpTool(JSON, factory, manager, Set.of(eclipse), false, work),
            new JShellMcpTool(JSON, factory, manager, Set.of(eclipse),
                values(IRestrictedTypesProvider.class, Map.of("getRestrictedTypes", Set.of())),
                values(IJShellReflectionQuerySuggester.class, Map.of()), dispatcher,
                Set.of((IJShellManualProvider)eclipse, new EclipseManualCatalog(JSON)), false, work),
            services.handler("GetProjects", log, JSON, factory, sessions, Set.of(), markdown,
                editing,
                values(ICurrentProjectResolver.class, Map.of("resolve", Optional.ofNullable(project))),
                values(IProjectUuidProvider.class, Map.of("getUuid", "project")), work),
            services.handler("NavigationHistory", JSON, factory, dispatcher, markdown, work),
            services.handler("GetCommandCategories", JSON, factory, markdown, true, work),
            services.handler("GetCommands", JSON, factory, markdown, dispatcher, true, work),
            services.handler("GetMarkers", JSON, factory, values(IBuildWaiter.class, Map.of()), markdown, projectTools,
                Set.of(), values(IQueryCheckControl.class, Map.of())),
            new GetProfilingHistoryMcpTool(JSON, factory,
                new ProfilingServiceHelper(values(IProfilingService.class, Map.of("getResults", profiles)), JSON)),
            new GetVisualContextMcpTool(JSON, factory, () -> provider, work));
        return new McpTools(log, settings, handlers, factory, JSON, fixture(IDevToolCallRecorder.class, (name, args) -> null));
    }

    // Keep only Eclipse resource state in memory. The original handlers populate
    // and interpret all attributes and decide which markers to remove.
    static final class Markers {
        private long nextId = 1;
        private final Map<Long, IMarker> markers = new LinkedHashMap<>();
        private final IFile file;

        Markers(String path) {
            file = fixture(IFile.class, (name, args) -> switch (name) {
                case "exists" -> true;
                case "getLocation" -> IPath.fromOSString(path);
                case "getFullPath" -> IPath.fromPortableString("/Demo/" + MODULE);
                case "createMarker" -> create((String)args[0]);
                case "findMarkers" -> find(args[0]);
                default -> throw new AssertionError(name);
            });
        }

        private IMarker[] find(Object type) {
            return markers.values().stream().filter(marker -> {
                try { return type == null || type.equals(marker.getType()); }
                catch (Exception e) { throw new AssertionError(e); }
            }).toArray(IMarker[]::new);
        }

        private IMarker create(String type) {
            long id = nextId++;
            var attributes = new HashMap<String, Object>();
            var marker = fixture(IMarker.class, (name, args) -> switch (name) {
                case "getId" -> id;
                case "getType" -> type;
                case "getResource" -> file;
                case "setAttribute" -> attributes.put((String)args[0], args[1]);
                case "getAttribute" -> attributes.getOrDefault(args[0], args.length == 1 ? null : args[1]);
                case "delete" -> markers.remove(id);
                default -> throw new AssertionError(name);
            });
            markers.put(id, marker);
            return marker;
        }
    }

    private static void markerCases(Services services, Path root, List<Sample> cases) throws Exception {
        String path = root.resolve(MODULE).toString();
        var markers = new Markers(path);
        var project = fixture(IProject.class, (name, args) -> switch (name) {
            case "exists", "isOpen" -> true;
            case "getName" -> "Demo";
            case "getLocation" -> IPath.fromOSString(root.toString());
            case "findMarkers" -> markers.find(args[0]);
            default -> throw new AssertionError(name);
        });
        var workspaceRoot = values(IWorkspaceRoot.class, Map.of("getProject", project));
        var description = new ProjectDescriptionReader((IWorkspace)null).read(IPath.fromOSString(root.resolve(".project").toString()));
        var workspace = values(IWorkspace.class, Map.of("getRoot", workspaceRoot, "loadProjectDescription", description));
        services.loadClass(Services.RESOURCES).getField("fixture").set(null, workspace);
        var importer = (IWorkspaceProjectImporter)services.loadClass(Services.TOOLS + "WorkspaceProjectImporter")
            .getConstructor(ILog.class).newInstance(fixture(ILog.class, (name, args) -> null));
        var settings = values(ISettings.class, Map.of("isExperimental", false, "getVerbosity", Verbosity.INFO));
        var log = fixture(ILog.class, (name, args) -> null);
        var markdown = new MarkdownUtils(new LinkProvider(), values(IFiles.class, Map.of("getDisplayedFileName", "Module.bsl")));
        var factory = new McpToolsCallMessageFactory(settings, JSON, markdown);
        var work = new ToolWork();
        var projectTools = values(IProjectTools.class, Map.of("determineProjectName", "Demo", "getProjectFile", Optional.of(markers.file)));
        var document = new org.eclipse.jface.text.Document(Files.readString(root.resolve(MODULE)));
        var provider = values(IContentSourceProvider.class, Map.of("getFileDocument", Optional.of(
            values(IFileDocument.class, Map.of("getDocument", document)))));
        var replacer = new ContentReplacer(Set.of(new SimpleReplacer()), new IndentationAdapter());
        var locations = values(IWorkmateLocations.class, Map.of("projectRoot", Optional.of(root),
            "userHome", Optional.empty(), "workspaceRoot", Optional.empty()));
        var resources = values(IResourceProvider.class, Map.of("getTextResource", Optional.empty(), "listChildNames", Set.of()));
        var resolver = new SkillResourceResolver(locations, resources, log);
        var registry = new SkillRegistry(resources, locations, resolver,
            new SkillMdParser(new SkillTemplateProcessor(new RegexTemplateProcessor(), JSON)), log);
        Set<IMcpTool> handlers = Set.of(
            services.handler("SetMarkers", JSON, factory, provider, projectTools, replacer, work),
            services.handler("DeleteMarkers", log, JSON, factory, work),
            new ImportProjectsMcpTool(JSON, factory, markdown, importer, values(IEGitWorkspaceRegistrar.class, Map.of()),
                values(IBuildWaiter.class, Map.of()), work),
            services.handler("GetMarkers", JSON, factory, values(IBuildWaiter.class, Map.of()), markdown, projectTools,
                Set.of(new CommonMarkersProvider(provider)), values(IQueryCheckControl.class, Map.of())),
            new SkillsMcpTool(log, JSON, factory, registry, resolver, values(ISkillOverrideStore.class, Map.of()),
                values(ICurrentProjectResolver.class, Map.of("resolve", Optional.of(project))), locations, work));
        var tools = new McpTools(log, settings, handlers, factory, JSON, fixture(IDevToolCallRecorder.class, (name, args) -> null));
        var marker = new TreeMap<String, Object>(Map.of("type", "ai_marker", "path", path, "message", "Trace issue",
            "marker_line", 2, "marker_highlighted_text", "NPL-754", "severity", "warning"));
        var get = Map.of("project_name", "Demo", "marker_type", "ai_marker", "path", path);
        var delete = Map.of("project_name", "Demo", "path", path, "id", 1);
        cases.add(run(tools, "markers/set", "SetMarkers", Map.of("project_name", "Demo", "markers", List.of(marker))));
        if (markers.markers.size() != 1) throw new AssertionError("Expected one marker");
        cases.add(run(tools, "markers/read", "GetMarkers", get));
        cases.add(run(tools, "markers/delete", "DeleteMarkers", delete));
        if (!markers.markers.isEmpty()) throw new AssertionError("Deletion failed");
        cases.add(run(tools, "markers/after-delete", "GetMarkers", get));
        cases.add(run(tools, "markers/delete-again-invalid", "DeleteMarkers", delete));
        cases.add(run(tools, "markers/delete-invalid", "DeleteMarkers", Map.of("path", path, "id", 1)));
        cases.add(run(tools, "markers/set-invalid", "SetMarkers", Map.of("project_name", "Demo", "markers", List.of())));
        var missing = new TreeMap<>(marker);
        missing.put("marker_highlighted_text", "MISSING");
        var incomplete = new TreeMap<>(marker);
        incomplete.put("action_title", "Fix");
        cases.add(run(tools, "markers/rollback-invalid", "SetMarkers", Map.of("markers", List.of(marker, missing, incomplete))));
        if (!markers.markers.isEmpty()) throw new AssertionError("Rollback failed");
        cases.add(run(tools, "markers/after-rollback", "GetMarkers", get));
        cases.add(run(tools, "markers/list", "Skills", Map.of("action", "list")));
        cases.add(run(tools, "markers/read-skill", "Skills", Map.of("action", "read", "skill_id", "trace")));
        cases.add(run(tools, "markers/read-invalid", "Skills", Map.of("action", "read", "skill_id", "absent")));
        cases.add(run(tools, "markers/tool-invalid", "Skills", Map.of("action", "read", "skill_id", "trace", "tool_id", "Absent")));
        cases.add(run(tools, "markers/no-id-invalid", "Skills", Map.of("action", "read")));
        cases.add(run(tools, "markers/unknown-invalid", "Skills", Map.of("action", "unknown")));
        cases.add(run(tools, "markers/action-invalid", "Skills", Map.of()));
        cases.add(run(tools, "markers/scan", "ImportProjects", Map.of("operation", "scan", "path", root.toString())));
        cases.add(run(tools, "markers/scan-src", "ImportProjects", Map.of("operation", "scan", "path", root.resolve("src").toString())));
        cases.add(run(tools, "markers/operation-invalid", "ImportProjects", Map.of("operation", "unknown", "path", root.toString())));
    }

    record Sample(String id, String name, Map<String, ?> args, ToolCallMessage result, String coverage) {}

    private static Sample run(McpTools tools, String id, String name, Map<String, ?> args) throws Exception {
        args = new TreeMap<>(args);
        var call = new McpToolCall();
        call.id = id.startsWith("markers/") ? id.replace('/', '-') : "ide-" + id;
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
            case "GetMarkers" -> id.startsWith("markers/") ? "McpTools + GetMarkersMcpTool + CommonMarkersProvider, synthetic IMarker state"
                : "McpTools + GetMarkersMcpTool, synthetic project with no AI markers, no validation";
            case "SetMarkers", "DeleteMarkers" -> "McpTools + " + name + "McpTool, synthetic IMarker state, JFace Document and SimpleReplacer";
            case "Skills" -> "McpTools + SkillsMcpTool + SkillRegistry + SkillResourceResolver, project skill, no bundles or overrides";
            case "ImportProjects" -> "McpTools + ImportProjectsMcpTool + WorkspaceProjectImporter.scan + ProjectDescriptionReader, no workspace changes";
            case "GetCallHierarchy" -> "McpTools + GetCallHierarchyMcpTool + GetHierarchy.isInLoopByContainment, synthetic EMF nodes and two BSL modules, no Eclipse index";
            case "JShellManual" -> "McpTools + JShellManualMcpTool, original EclipsePlatformBindingProvider and EclipseManualCatalog";
            case "1c_debug" -> "Original DebugMcpTool and ListBreakpointsCommand with empty IBreakpointManager";
            case "JShell" -> "JShellMcpTool + original JShellSession, local JDK and one fixed arithmetic declaration";
            case "JShellSession" -> "McpTools + JShellSessionMcpTool + JShellSession, fixed session id, synthetic workbench without IHandlerService, no evaluation";
            case "GetProfilingHistory" -> "McpTools + GetProfilingHistoryMcpTool + ProfilingServiceHelper, synthetic CPU timings";
            case "GetCommands", "GetCommandCategories" -> "McpTools + " + name + "McpTool, Eclipse CommandManager with two synthetic editor commands";
            default -> throw new AssertionError(name);
        });
    }

    // Run the installed configuration provider on synthetic V8 model data
    // equivalent to the Configurator export in edtChatParity.test.ts.
    private static void verifyConfigurationParameters() {
        var project = values(IProject.class, Map.of("getName", "Demo", "isAccessible", true, "hasNature", true,
            "getFile", values(IFile.class, Map.of("exists", false))));
        var info = new org.eclipse.emf.common.util.BasicEMap<String, String>();
        info.put("ru", "Стенд");
        var config = values(com._1c.g5.v8.dt.metadata.mdclass.Configuration.class, Map.of(
            "getCompatibilityMode", com._1c.g5.v8.dt.metadata.mdclass.CompatibilityMode.getByName("Version8_3_27"),
            "getVersion", "1.2", "getVendor", "A & B", "getComment", "Demo <1>", "getBriefInformation", info));
        var v8 = values(com._1c.g5.v8.dt.core.platform.IConfigurationProject.class, Map.of("getConfiguration", config,
            "getDtProject", values(com._1c.g5.v8.dt.core.platform.IDtProject.class, Map.of("getName", "Demo")),
            "getScriptVariant", com._1c.g5.v8.dt.metadata.mdclass.ScriptVariant.RUSSIAN));
        var provider = new com.e1c.edt.ai.context.ConfigurationParametersProvider(
            values(com._1c.g5.v8.dt.core.platform.IV8ProjectManager.class, Map.of("getProject", v8)),
            values(com._1c.g5.v8.dt.core.platform.IWorkspaceOrchestrator.class, Map.of("isStarted", true)),
            values(com._1c.g5.v8.dt.platform.version.IRuntimeVersionSupport.class, Map.of("getSupportedVersions", List.of())),
            fixture(ILog.class, (name, args) -> null));
        var details = new HashMap<String, Object>();
        provider.fill(project, details);
        var session = provider.getProjectParameters(project).orElseThrow();
        var fields = provider.getParameters(project).orElseThrow();
        if (!"8.3.27".equals(session.compatibilityMode) || !"8.3.27".equals(fields.compatibility) ||
            !"Russian".equals(fields.scriptLanguage) || !"A & B".equals(fields.vendor) ||
            !"Demo <1>".equals(fields.comment) || !"Стенд".equals(fields.briefInformation.get("ru")) ||
            !JSON.serialize(fields).equals(JSON.serialize(details.get("1C project details")))) {
            throw new AssertionError(JSON.serialize(details));
        }
    }

    public static void main(String[] args) throws Exception {
        Locale.setDefault(Locale.forLanguageTag("ru-RU"));
        verifyConfigurationParameters();
        var root = Path.of(args[0]).toRealPath();
        if (!root.getFileName().toString().equals("Demo") ||
            !Files.readString(root.resolve(".project")).equals("<projectDescription><name>Demo</name></projectDescription>") ||
            !Files.readString(root.resolve(MODULE)).equals("Процедура Тест()\n// NPL-754 TRACE_BSL_2f19\nКонецПроцедуры\n")) {
            throw new IllegalArgumentException("Expected the synthetic Demo fixture");
        }
        var cases = new ArrayList<Sample>();
        try (var services = new Services(); var shell = jdk.jshell.JShell.builder().executionEngine("local").build()) {
            var tools = tools(services, root, shell, root.resolve(".project"));
            cases.add(run(tools, "projects", "GetProjects", Map.of()));
            cases.add(run(tools, "visual", "GetVisualContext", Map.of()));
            cases.add(run(tools, "visual-focused", "GetVisualContext", Map.of("scope", "focused_window", "max_field_length", 3)));
            windowFocused = false;
            cases.add(run(tools, "visual-blurred", "GetVisualContext", Map.of("scope", "all")));
            cases.add(run(tools, "visual-blurred-focused", "GetVisualContext", Map.of("scope", "focused_window")));
            cases.add(run(tools, "visual-blurred-invalid-limit", "GetVisualContext", Map.of("scope", "focused_window", "max_field_length", "bad")));
            cases.add(run(tools, "visual-invalid-scope", "GetVisualContext", Map.of("scope", List.of("all"), "max_field_length", 1)));
            windowFocused = true;
            cases.add(run(tools, "navigation", "NavigationHistory", Map.of()));
            cases.add(run(tools, "navigation-last", "NavigationHistory", Map.of("max_entries", 1)));
            cases.add(run(tools, "navigation-default", "NavigationHistory", Map.of("max_entries", 0)));
            cases.add(run(tools, "navigation-exact", "NavigationHistory", Map.of("max_entries", "2")));
            cases.add(run(tools, "navigation-hex-invalid", "NavigationHistory", Map.of("max_entries", "0x1")));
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
            var lines = Files.readAllLines(root.resolve(MODULE));
            profiles.add(values(IProfilingResult.class, Map.of("getName", "trace.cpuprofile", "getProfilingResults", List.of(
                line(1, lines.get(0), 2000, 3000), line(2, lines.get(1), 1000, 1000)))));
            cases.add(run(tools, "profiling-overview", "GetProfilingHistory", Map.of("result_type", "last")));
            cases.add(run(tools, "profiling-scope", "GetProfilingHistory", Map.of("result_type", "name",
                "result_name", "trace.cpuprofile", "scope", MODULE + "#Тест")));
            cases.add(run(tools, "profiling-all", "GetProfilingHistory", Map.of("result_type", "all",
                "scope", MODULE + "#Тест", "min_percentile", 0)));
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
            cases.add(run(tools, "breakpoints", "1c_debug", Map.of("command", "listBreakpoints", "params", Map.of())));
            cases.add(run(tools, "shell-session", "JShellSession", Map.of()));
            var expression = new TreeMap<String, Object>();
            for (var entry : List.of(Map.entry("repl_session_id", SESSION), Map.entry("code", EXPRESSION),
                    Map.entry("scope", "eclipse"), Map.entry("request_description", "Calculate total"),
                    Map.entry("response_description", "Calculated total"), Map.entry("manual_ids", List.of("workspace_projects")))) {
                cases.add(run(tools, "shell-" + entry.getKey() + "-invalid", "JShell", new TreeMap<>(expression)));
                expression.put(entry.getKey(), entry.getValue());
            }
            cases.add(run(tools, "shell", "JShell", expression));
            var descriptor = Path.of("test/fixtures/edt-chat/description.xml").toRealPath();
            cases.add(run(tools(services, root, shell, descriptor), "projects-description", "GetProjects", Map.of()));
            var empty = tools(services, null, shell, null);
            cases.add(run(empty, "projects-empty", "GetProjects", Map.of()));
            cases.add(run(empty, "visual-empty", "GetVisualContext", Map.of()));
            cases.add(run(empty, "visual-short-empty", "GetVisualContext", Map.of("max_field_length", 2)));
            cases.add(run(empty, "navigation-empty", "NavigationHistory", Map.of()));
            markerCases(services, root, cases);
        }
        Files.writeString(Path.of(args[1]), JSON.serialize(cases));
    }
}
