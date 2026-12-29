import java.lang.reflect.*;
import java.net.URI;
import java.net.http.HttpRequest;
import java.nio.file.*;
import java.time.Duration;
import java.util.*;
import com.e1c.edt.ai.Json;
import com.e1c.edt.ai.assistent.model.*;
import com.e1c.edt.ai.tools.*;
import org.osgi.framework.Version;

// Local contract probe for 1.1.1.v202612241433. No OSGi runtime, network, editor or user settings.
public class EdtBridge {
    private static final String AI = "com.e1c.edt.ai.";
    private static final String TOOLS = AI + "tools.";
    private static final String URL = "https://example.test/";
    private static final Json json = new Json();
    private static Map<String, Object> session;

    // The same command classes registered by the plugin. Only their descriptions are used.
    private static final String GIT = """
        Add Apply Blame Branch Checkout CherryPick Clean Clone Commit Connect Config Describe Diff
        Fetch PullRequest MergeBase Grep Init Log LsFiles LsRemote Merge Mv Pull Push Rebase Reflog
        Remote Reset Restore RevParse Revert Rm Shortlog Show ShowBranch Stash Status Switch Tag""";
    private static final String DEBUG = """
        AddBreakpoint CreateInfobase Evaluate GetState GetVariable GetVariables Launch ListApplications
        ListBreakpoints ListConfigurations ListRuntimes RmBreakpoint SetVariable Status StepAction
        Terminate ToggleBreakpoint UpdateInfobase WaitForSuspend""";
    // Order observed in all three Chromium requests of the empty4 capture.
    private static final String NAMES = """
        GetCommandCategories LocalChanges GetCallHierarchy ZipExtract JShellManual Glob debug.Debug
        ZipCreate GetCommands ImportProjects Delete context.tools.GetObject JShellSession Skills
        NavigationHistory context.tools.metadata.EditMetadata JGit SetMarkers Write SearchText JShell
        Read Svg Edit LocalHistory GetProjects GetVisualContext context.tools.Find Execute ZipRead
        GetProfilingHistory DeleteMarkers Fetch GetMarkers ZipList""";

    private static Object construct(Class<?> type) throws Exception {
        var constructor = type.getDeclaredConstructors()[0];
        constructor.setAccessible(true);
        var params = constructor.getParameters();
        Object[] args = new Object[params.length];
        for (int i = 0; i < args.length; i++) {
            Class<?> arg = params[i].getType();
            args[i] = switch (arg.getSimpleName()) {
                case "boolean" -> !type.getSimpleName().startsWith("JShell"); // JShell on, JShellReflection off
                case "Set" -> providers(params[i].getParameterizedType().getTypeName());
                case "IRestrictedTypesProvider" -> new RestrictedTypesProvider();
                case "IJson" -> json;
                case "IRequestBuilder" -> construct(Class.forName(AI + "assistent.RequestBuilder"));
                default -> arg.isInterface() ? fixture(arg) : construct(arg);
            };
        }
        return constructor.newInstance(args);
    }

    private static Set<?> providers(String type) throws Exception {
        if (type.contains("IJShellBindingProvider")) return Set.of(new EclipseBindings());
        if (type.contains("IJShellManualProvider")) return new LinkedHashSet<>(List.of(new EclipseBindings(), new EclipseManualCatalog(json)));
        boolean git = type.contains("IJGitCommand");
        if (!git && !type.contains("IDebugCommand")) return Set.of();
        Set<Object> result = new LinkedHashSet<>();
        for (String name : (git ? GIT : DEBUG).split("\\s+")) {
            result.add(construct(Class.forName(TOOLS + (git ? "JGit" + name : "debug." + name + "Command"))));
        }
        return result;
    }

    // These four Eclipse services are normally supplied by a running workbench. Give the
    // original description builders their metadata without opening a workspace or a shell.
    static class EclipseBindings extends EclipsePlatformBindingProvider {
        @Override public Map<String, JShellBindingDescription> getBindings() {
            var bindings = new HashMap<String, JShellBindingDescription>();
            bindings.put("workbench", new JShellBindingDescription("Eclipse workbench instance",
                "var activeWindow = workbench.getActiveWorkbenchWindow();\nSystem.out.println(\"Active window: \" + activeWindow);\nvar activePage = activeWindow != null ? activeWindow.getActivePage() : null;\nSystem.out.println(\"Active page: \" + activePage);", null, null));
            bindings.put("commandService", new JShellBindingDescription("Eclipse ICommandService: lookup Command objects and build ParameterizedCommand",
                "var cmd = commandService.getCommand(\"org.eclipse.ui.file.save\");\nSystem.out.println(\"defined=\" + cmd.isDefined());", null, null));
            bindings.put("handlerService", new JShellBindingDescription("Eclipse IHandlerService: execute commands and obtain the live IEvaluationContext",
                "Object result = handlerService.executeCommand(\"org.eclipse.ui.file.save\", null);\nSystem.out.println(\"result=\" + result);", null, null));
            try {
                var description = EclipsePlatformBindingProvider.class.getDeclaredMethod("buildWorkspaceRootDescription");
                description.setAccessible(true);
                bindings.put("workspaceRoot", new JShellBindingDescription("Eclipse workspace root for accessing all projects",
                    (String)description.invoke(this), null, null));
            } catch (Exception e) { throw new AssertionError(e); }
            return bindings;
        }
    }

    private static Object fixture(Class<?> type) {
        return Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type}, (self, method, args) -> switch (method.getName()) {
            case "getUrl" -> URI.create(URL).toURL();
            case "getUserParameters" -> {
                var p = new Parameters();
                p.url = URI.create(URL).toURL();
                p.updateUrl = Optional.of(URL + "plugin/");
                yield p;
            }
            case "getTimeout" -> Duration.ofSeconds(15);
            case "getMinRequestDelay" -> Duration.ofMillis(300);
            case "getClientUniqueId" -> "client";
            case "getClientToken" -> "TEST-ONLY";
            case "getPluginVersion" -> Version.parseVersion("1.1.1.v202612241433");
            case "getPlatformVersion" -> "2026.2.2.21";
            case "getTabWidth" -> 4;
            case "getCodeCompletionLinesCount" -> 5;
            case "getCodeCompletionPolicy" -> CodeCompletionPolicy.MODERATE;
            case "getLineSeparator" -> "\r\n";
            case "getLanguage" -> "Russian";
            case "getParameters", "getProjectParameters", "getInstanceType" -> Optional.empty();
            case "getUuid" -> "project";
            case "get" -> {
                if (!type.getSimpleName().equals("IWorkspaceParametersProvider")) throw new AssertionError(type.getName());
                var workspace = new WorkspaceParameters();
                workspace.uuid = "workspace";
                workspace.path = "C:\\Demo";
                workspace.name = "Demo";
                yield workspace;
            }
            case "getOSName" -> "Test OS";
            case "getOSVersion" -> "10.0";
            case "getArch" -> "amd64";
            case "getAvailableProcessors" -> 4;
            case "getProcessorName" -> Optional.of("Test CPU");
            case "getTotalPhysicalMemorySize" -> Optional.of(8589934592L);
            case "trace", "getActive" -> null;
            case "request" -> {
                // SessionService invokes IHttpLog.request with the built request immediately before I/O.
                var request = (HttpRequest)args[0];
                var headers = new TreeMap<String, String>();
                request.headers().map().forEach((k,v) -> {
                    if (v.size() != 1) throw new AssertionError(k);
                    headers.put(k, v.get(0));
                });
                session = Map.of("url", request.uri().toString(), "method", request.method(), "headers", headers, "body", args[2]);
                throw new Captured();
            }
            default -> throw new AssertionError(method);
        });
    }
    static class Captured extends RuntimeException {}

    private static void captureSession() throws Exception {
        Class<?> service = Class.forName(AI + "assistent.SessionService");
        Class<?> project = Class.forName("org.eclipse.core.resources.IProject");
        var start = service.getDeclaredMethod("getSession", project);
        start.setAccessible(true);
        var pending = (java.util.concurrent.CompletableFuture<?>)start.invoke(construct(service), fixture(project));
        try { pending.join(); }
        catch (java.util.concurrent.CompletionException ex) {
            if (!(ex.getCause() instanceof Captured)) throw ex;
        }
        if (session == null) throw new AssertionError("Session not captured");
    }

    public static void main(String[] args) throws Exception {
        var definitions = new ArrayList<McpToolCallFunction>();
        for (String name : NAMES.split("\\s+")) {
            var cls = Class.forName((name.startsWith("context.") ? AI : TOOLS) + name + "McpTool");
            try {
                Method method;
                try { method = cls.getDeclaredMethod("createSpecification"); }
                catch (NoSuchMethodException ex) { method = cls.getMethod("getSpecification"); }
                method.setAccessible(true);
                var spec = (McpToolCallSpecification)method.invoke(Modifier.isStatic(method.getModifiers()) ? null : construct(cls));
                definitions.add(spec.function);
            } catch (Exception e) { throw new IllegalStateException("Cannot read " + name, e); }
        }
        System.out.println("Tools: " + definitions.size());
        captureSession();
        if (definitions.size() != 35) throw new AssertionError("Incomplete Java catalog");
        // Replace only java.io.tmpdir in Write. Preserve the trailing separator on Windows.
        var write = definitions.stream()
            .filter(tool -> "Write".equals(tool.name)).findFirst().orElseThrow();
        String temp = System.getProperty("java.io.tmpdir");
        if (!write.description.contains(temp)) throw new AssertionError("Missing temporary directory");
        write.description = write.description.replace(temp, "<temp>" + (temp.endsWith("\\") ? "\\" : ""));
        String data = json.serialize(Map.of("tools", definitions, "session", session));
        Files.writeString(Path.of(args[0]), data);
    }
}
