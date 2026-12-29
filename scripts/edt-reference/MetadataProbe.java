import com.e1c.edt.ai.*;
import com.e1c.edt.ai.assistent.model.*;
import com.e1c.edt.ai.context.tools.*;
import com.e1c.edt.ai.context.IEntityFactory;
import com.e1c.edt.ai.context.tools.metadata.EditMetadataMcpTool;
import com.e1c.edt.ai.tools.*;
import com._1c.g5.v8.bm.core.IBmTransaction;
import com._1c.g5.v8.bm.core.IBmEngine;
import com._1c.g5.v8.bm.core.BmUriUtil;
import com._1c.g5.v8.bm.core.IBmObject;
import com._1c.g5.v8.bm.core.IBmNamespace;
import com._1c.g5.v8.dt.core.filesystem.IProjectFileSystemSupport;
import com._1c.g5.v8.dt.core.filesystem.IProjectFileSystemSupportProvider;
import com._1c.g5.v8.dt.core.filesystem.IQualifiedNameFilePathConverter;
import com._1c.g5.v8.dt.metadata.mdclass.CommonModule;
import com._1c.g5.v8.bm.integration.IBmModel;
import com._1c.g5.v8.bm.integration.IBmTask;
import com._1c.g5.v8.dt.core.platform.IBmModelManager;
import com._1c.g5.v8.dt.search.core.text.ITextSearchIndex;
import com._1c.g5.v8.dt.search.core.text.ITextSearchIndexProvider;
import com._1c.g5.v8.dt.search.core.text.ITextSearchQuery;
import com._1c.g5.v8.dt.search.core.text.ITextSearchResultCollector;
import java.lang.reflect.*;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;
import java.util.concurrent.TimeUnit;
import org.eclipse.core.internal.resources.ProjectDescriptionReader;
import org.eclipse.core.internal.resources.Workspace;
import org.eclipse.core.internal.runtime.InternalPlatform;
import org.eclipse.core.resources.*;
import org.eclipse.core.runtime.IPath;
import org.eclipse.core.runtime.Plugin;
import org.eclipse.core.runtime.NullProgressMonitor;

// Read-only probe for Demo. Supply one BM object and synthetic Eclipse services;
// all argument handling, lookup decisions and responses come from the installed JARs.
public class MetadataProbe {
    record Sample(String id, String name, Map<String, ?> args, ToolCallMessage result, String coverage) {}
    private static final Json json = new Json();
    private static final List<Sample> cases = new ArrayList<>();
    private static Path root;
    private static IProject project;
    private static McpTools tools;
    private static int objectLookups, searches;
    private static final String MODULE = "src/CommonModules/Trace/Trace.mdo";
    private static final String FQN = "CommonModule.Trace";
    private static final String UUID_TEXT = "00000000-0000-4000-8000-000000000754";
    // Fixed id of this synthetic BM transaction. Shared with the local index fixture.
    private static final long MODULE_ID = 208735424299081L;
    private static IBmObject module;

    private static IBmObject module() {
        return (IBmObject)Proxy.newProxyInstance(IBmObject.class.getClassLoader(),
            new Class<?>[]{IBmObject.class, CommonModule.class}, (self, m, args) -> switch (m.getName()) {
                case "bmIsTop" -> true;
                case "bmGetTopObject" -> self;
                case "bmGetId" -> MODULE_ID;
                case "bmGetFqn" -> FQN;
                case "bmGetUriAsString" -> BmUriUtil.createTopBmObjectUriAsString("Demo", FQN);
                case "bmGetNamespace" -> proxy(IBmNamespace.class, (ns, method, values) -> {
                    if (method.getName().equals("getName")) return "Demo";
                    throw new AssertionError(method);
                });
                case "getUuid" -> UUID.fromString(UUID_TEXT);
                case "getName" -> "Trace";
                case "getComment" -> "Demo module";
                case "getSynonym" -> null;
                default -> throw new AssertionError(m);
            });
    }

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
        var description = new ProjectDescriptionReader((IWorkspace)null).read(IPath.fromOSString(root.resolve(".project").toString()));
        project = proxy(IProject.class, (self, method, args) -> switch (method.getName()) {
            case "exists", "isOpen", "isAccessible" -> true;
            case "getName" -> "Demo";
            case "getLocation" -> IPath.fromOSString(root.toString());
            case "getDescription" -> description;
            case "hashCode" -> 1;
            case "equals" -> self == args[0];
            case "toString" -> "Demo";
            default -> throw new AssertionError(method);
        });
        var workspaceRoot = proxy(IWorkspaceRoot.class, (self, method, args) -> switch (method.getName()) {
            case "getLocation" -> location;
            case "getProjects" -> new IProject[]{ project };
            case "getProject" -> "Demo".equals(args[0]) ? project : null;
            default -> throw new AssertionError(method);
        });
        set(type, customizer, "workspace", new Workspace() {
            @Override public IWorkspaceRoot getRoot() { return workspaceRoot; }
        });
    }

    // A single LF-delimited BSL file is indexed for literal text queries.
    // TextSearcher and FindMcpTool consume the SDK text collector themselves.
    private static void search(ITextSearchQuery query, ITextSearchResultCollector collector) throws Exception {
        var path = root.resolve("src/CommonModules/Trace/Module.bsl");
        if (!path.toRealPath().equals(path)) throw new AssertionError(path);
        var file = proxy(IFile.class, (f, method, args) -> switch (method.getName()) {
            case "getRawLocation" -> IPath.fromOSString(path.toString());
            case "getProject" -> project;
            case "hashCode" -> 2;
            case "equals" -> f == args[0];
            default -> throw new AssertionError(method);
        });
        var text = Files.readString(path);
        if (!text.equals("Процедура Тест()\n// NPL-754 TRACE_BSL_2f19\nКонецПроцедуры\n")) throw new AssertionError(path);
        String key = query.getSearchString();
        int start = 0, number = 0;
        for (String line : text.split("\n")) {
            number++;
            int hit = line.indexOf(key);
            if (hit >= 0) collector.collect(file, line, hit, key.length(), start + hit, number);
            start += line.length() + 1;
        }
    }

    private static Object dependency(Class<?> t) throws Exception {
        if (t == IEntityFactory.class) return dependency(Class.forName("com.e1c.edt.ai.context.EntityFactory"));
        if (t == IQualifiedNameFilePathConverter.class) return proxy(t, (self, m, args) -> {
            if (m.getName().equals("getFilePath") && FQN.equals(args[0])) return MODULE;
            throw new AssertionError(m);
        });
        if (t == IProjectFileSystemSupportProvider.class) return proxy(t, (self, m, args) -> {
            if (args[0] != project) throw new AssertionError(m);
            return proxy(IProjectFileSystemSupport.class, (support, method, values) -> {
                if (!method.getName().equals("getFile") || values[0] != module) throw new AssertionError(method);
                return proxy(IFile.class, (file, getter, a) -> {
                    if (getter.getName().equals("getRawLocation")) return IPath.fromOSString(root.resolve(MODULE).toString());
                    throw new AssertionError(getter);
                });
            });
        });
        if (t == IJson.class) return json;
        if (t == IMarkdownUtils.class) return markdown;
        if (t == IMcpToolsCallMessageFactory.class) return factory;
        if (t == Set.class) return Set.of();
        if (t == ITextSearchIndexProvider.class) return proxy(t, (self, m, args) -> {
            if (!m.getName().equals("get")) throw new AssertionError(m);
            return proxy(ITextSearchIndex.class, (index, method, params) -> {
                if (!method.getName().equals("search")) throw new AssertionError(method);
                searches++;
                search((ITextSearchQuery)params[0], (ITextSearchResultCollector)params[1]);
                return null;
            });
        });
        if (t == IBmModelManager.class) return proxy(t, (self, m, args) -> {
            if (m.getName().equals("getProject")) return project;
            if (m.getName().equals("getModel")) return dependency(IBmModel.class);
            throw new AssertionError(m);
        });
        if (t == IBmModel.class) return proxy(t, (self, m, args) -> {
            if (m.getName().equals("hashCode")) return 3;
            if (m.getName().equals("equals")) return self == args[0];
            if (m.getName().equals("getEngine")) return proxy(IBmEngine.class, (engine, method, params) -> {
                if (method.getName().equals("getCurrentTransaction")) return null;
                throw new AssertionError(method);
            });
            if (!m.getName().equals("executeReadonlyTask")) throw new AssertionError(m);
            return ((IBmTask<?>)args[0]).execute(proxy(IBmTransaction.class, (tx, method, parameters) -> {
                if (method.getName().equals("getObjectById")) {
                    objectLookups++;
                    return Long.valueOf(MODULE_ID).equals(parameters[0]) ? module : null;
                }
                if (method.getName().equals("getTopObjectEClasses")) return java.util.Collections.emptyIterator();
                throw new AssertionError(method);
            }), new NullProgressMonitor());
        });
        if (t.isInterface()) return proxy(t, (self, m, args) -> { throw new AssertionError(m); });
        if (!t.getName().equals("com.e1c.edt.ai.context.EntityFactory") && !t.getName().startsWith("com.e1c.edt.ai.context.tools.") &&
            !t.getName().equals("com._1c.g5.v8.dt.form.service.FormItemInformationService")) throw new AssertionError(t);
        var ctor = t.getDeclaredConstructors()[0];
        ctor.setAccessible(true);
        var parameters = ctor.getParameterTypes();
        Object[] args = new Object[parameters.length];
        for (int i = 0; i < args.length; i++) args[i] = dependency(parameters[i]);
        return ctor.newInstance(args);
    }

    private static MarkdownUtils markdown;
    private static McpToolsCallMessageFactory factory;

    private static void run(String id, String name, Map<String, ?> args) throws Exception {
        args = new TreeMap<>(args);
        var call = new McpToolCall();
        call.id = "metadata-" + id;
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
        var result = tools.callTools(batch, () -> false).get(15, TimeUnit.SECONDS).messages.getFirst();
        if (!(id.startsWith("error-") ? "error" : "ok").equals(result.status) ||
            result.content.startsWith("public abstract ")) throw new AssertionError(json.serialize(result));
        cases.add(new Sample(call.id, name, args, result, switch (name) {
            case "1C_GetObject" -> "McpTools + GetObjectMcpTool + EntityFactory + BmUriUtil, synthetic CommonModule index";
            case "1C_Find" -> "McpTools + FindMcpTool + TextSearcher, synthetic literal ITextSearchIndex over one BSL file, empty BM classes";
            case "1C_EditMetadata" -> "McpTools + EditMetadataMcpTool + MetadataOperationRegistry, help and validation only";
            default -> throw new AssertionError(name);
        }));
    }

    public static void main(String[] argv) throws Exception {
        Locale.setDefault(Locale.forLanguageTag("ru-RU"));
        root = Path.of(argv[0]).toRealPath();
        if (!"Demo".equals(root.getFileName().toString()) || !root.getParent().getFileName().toString().startsWith("kent-handlers-")
            || !Files.readString(root.resolve(".project")).equals("<projectDescription><name>Demo</name></projectDescription>"))
            throw new AssertionError("Expected synthetic Demo");
        installWorkspace();
        module = module();
        var settings = proxy(ISettings.class, (self, m, args) -> switch (m.getName()) {
            case "isExperimental" -> false;
            case "getVerbosity" -> Verbosity.INFO;
            default -> throw new AssertionError(m);
        });
        var log = proxy(ILog.class, (self, m, args) -> null);
        markdown = new MarkdownUtils(new LinkProvider(), (IFiles)dependency(IFiles.class));
        factory = new McpToolsCallMessageFactory(settings, json, markdown);
        Set<IMcpTool> handlers = Set.of((IMcpTool)dependency(GetObjectMcpTool.class),
            (IMcpTool)dependency(FindMcpTool.class), (IMcpTool)dependency(EditMetadataMcpTool.class));
        tools = new McpTools(log, settings, handlers, factory, json, proxy(IDevToolCallRecorder.class, (s, m, a) -> null));
        run("error-no-project", "1C_GetObject", Map.of("object_id", 754));
        run("error-no-id", "1C_GetObject", Map.of("project_name", "Demo"));
        run("error-id-type", "1C_GetObject", Map.of("project_name", "Demo", "object_id", "Catalog.Products"));
        run("error-missing", "1C_GetObject", Map.of("project_name", "Demo", "object_id", 754));
        run("error-no-query", "1C_Find", Map.of("project_names", List.of("Demo")));
        run("error-no-projects", "1C_Find", Map.of("search_query", "NPL-754"));
        run("error-invalid-area", "1C_Find", Map.of("project_names", List.of("Demo"), "search_query", "NPL-754", "in", List.of("bad")));
        run("error-invalid-for", "1C_Find", Map.of("project_names", List.of("Demo"), "search_query", "NPL-754", "for", List.of("bad")));
        run("error-invalid-scope", "1C_Find", Map.of("project_names", List.of("Demo"), "search_query", "NPL-754", "scopes", List.of("bad")));
        run("error-batch", "1C_EditMetadata", Map.of("operations", List.of()));
        run("error-params", "1C_EditMetadata", Map.of("operation", "addObjectAttribute", "project_name", "Demo", "dry_run", true));
        run("error-no-name", "1C_EditMetadata", Map.of("operation", "addEnumValue", "project_name", "Demo", "dry_run", true,
            "object_name", "Enum.Status"));
        for (String topic : List.of("addObjectAttribute", "addTabularSection", "addTabularSectionAttribute", "addEnumValue", "addRegisterField"))
            run("help-" + topic, "1C_EditMetadata", Map.of("operation", "help", "topic", topic));
        run("find", "1C_Find", Map.of("project_names", List.of("Demo"), "search_query", "ABSENT"));
        run("find-area", "1C_Find", Map.of("project_names", List.of("Demo"), "search_query", "*Catalog*", "in", List.of("metadata")));
        run("find-file", "1C_Find", Map.of("project_names", List.of("Demo"), "search_query", "Тест", "in", List.of("modules")));
        run("find-comment", "1C_Find", Map.of("project_names", List.of("Demo"), "search_query", "NPL-754"));
        if (objectLookups != 1 || searches < 3 || !cases.getLast().result.content.contains("TRACE_BSL_2f19"))
            throw new AssertionError("Missing BM or index invocation");
        run("object-module", "1C_GetObject", Map.of("project_name", "Demo", "object_id", MODULE_ID));
        if (objectLookups != 2) throw new AssertionError("Missing BM module lookup");
        Files.writeString(Path.of(argv[1]), json.serialize(cases));
    }
}
