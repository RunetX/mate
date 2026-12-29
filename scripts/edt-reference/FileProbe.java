import com.e1c.edt.ai.*;
import com.e1c.edt.ai.assistent.model.*;
import com.e1c.edt.ai.tools.*;
import com.e1c.edt.ai.ui.FileSystem;
import java.lang.reflect.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.FileTime;
import java.util.*;
import java.util.concurrent.CompletableFuture;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipOutputStream;
import org.eclipse.core.internal.resources.Workspace;
import org.eclipse.core.internal.runtime.InternalPlatform;
import org.eclipse.core.resources.*;
import org.eclipse.core.runtime.IPath;
import org.eclipse.core.runtime.Plugin;
import org.eclipse.jface.text.Document;

// A separate test JVM provides the narrow Eclipse API used by the installed
// handlers. No EDT workspace, user plugin settings, remote search or editor.
public class FileProbe {
    record Sample(String id, String name, Map<String, Object> args, ToolCallMessage result, String coverage) {}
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
        project = (IProject)resource(root);
        var workspaceRoot = proxy(IWorkspaceRoot.class, (self, method, args) -> switch (method.getName()) {
            case "getProjects" -> project == null ? new IProject[0] : new IProject[]{ project };
            case "getProject" -> "Demo".equals(args[0]) ? project : null;
            default -> throw new AssertionError(method);
        });
        set(type, customizer, "workspace", new Workspace() {
            @Override public IWorkspaceRoot getRoot() { return workspaceRoot; }
        });
    }

    private static IResource resource(Path path) {
        if (!path.startsWith(root) || Files.isSymbolicLink(path)) throw new AssertionError("Unexpected fixture path");
        Class<? extends IResource> type = path.equals(root) ? IProject.class :
            Files.isDirectory(path) ? IFolder.class : IFile.class;
        return proxy(type, (self, method, args) -> switch (method.getName()) {
            case "getName" -> path.getFileName().toString();
            case "getLocation" -> IPath.fromOSString(path.toString());
            case "getFullPath" -> IPath.fromOSString("/" + root.getParent().relativize(path));
            case "getProject" -> project;
            case "refreshLocal" -> null;
            case "isAccessible", "isOpen", "exists" -> true;
            case "isDerived", "isLinked" -> false;
            case "members" -> {
                try (var files = Files.list(path)) { yield files.map(FileProbe::resource).toArray(IResource[]::new); }
            }
            case "getContents" -> Files.newInputStream(path);
            case "getCharset" -> "UTF-8";
            case "getLocalTimeStamp" -> Files.getLastModifiedTime(path).toMillis();
            case "getHistory" -> path.equals(root.resolve(".project"))
                ? new IFileState[]{ proxy(IFileState.class, (state, operation, parameters) -> switch (operation.getName()) {
                    case "getName" -> ".project";
                    case "getModificationTime" -> 1767225599000L;
                    case "getContents" -> new java.io.ByteArrayInputStream("old\n".getBytes(StandardCharsets.UTF_8));
                    case "exists" -> true;
                    default -> throw new AssertionError(operation);
                }) } : new IFileState[0];
            default -> throw new AssertionError(method);
        });
    }

    private static Optional<IFileDocument> document(IFile file) {
        return Optional.of(proxy(IFileDocument.class, (self, method, args) -> switch (method.getName()) {
            case "getDocument" -> new Document(Files.readString(file.getLocation().toFile().toPath()));
            case "getCharset" -> StandardCharsets.UTF_8;
            case "isOpened", "isDirty" -> false;
            default -> throw new AssertionError(method);
        }));
    }

    private static McpTools fileTools() throws Exception {
        var settings = proxy(ISettings.class, (self, method, args) -> switch (method.getName()) {
            case "getVerbosity" -> Verbosity.INFO;
            case "isExperimental" -> false;
            default -> throw new AssertionError(method);
        });
        var markdown = new MarkdownUtils(new LinkProvider(), proxy(IFiles.class, (self, method, args) -> {
            if (!method.getName().equals("getDisplayedFileName")) throw new AssertionError(method);
            var file = (java.io.File)args[0];
            // IFiles label observed on the open Demo project in EDT 2026.2.2.21.
            if (file.toPath().endsWith("src/CommonModules/Trace/Module.bsl")) return "CommonModule→Trace→Module";
            return file.getName();
        }));
        var factory = new McpToolsCallMessageFactory(settings, json, markdown);
        var files = new FileSystem();
        var matcher = new PatternMatcher();
        var projects = new IProjectTools() {
            public String determineProjectName(String path) {
                if (!Path.of(path).startsWith(root)) throw new AssertionError(path);
                return "Demo";
            }
            public Optional<IFile> getProjectFile(IProject project, String path) {
                Path file = root.resolve(path).normalize();
                if (!file.startsWith(root)) throw new AssertionError(path);
                return Files.isRegularFile(file) ? Optional.of((IFile)resource(file)) : Optional.empty();
            }
        };
        IToolWork work = action -> CompletableFuture.completedFuture(action.get());
        var glob = new GlobMcpTool(json, factory, markdown, matcher,
            () -> project == null ? List.of() : List.of(new IOpenProjectRoots.Root("Demo", root.toString())), work);
        var read = new ReadMcpTool(json, factory, FileProbe::document, () -> { throw new AssertionError(); },
            files, projects, markdown, proxy(IFileModificationTracker.class, (self, method, args) -> null),
            new TextFileCodec(), work);
        var search = new SearchTextMcpTool(json, factory, markdown, projects, files, matcher, work,
            (query, scope, cancel) -> Optional.empty(), Map::of);
        var zipList = new ZipListMcpTool(json, factory, markdown, projects, matcher, work);
        var zipRead = new ZipReadMcpTool(json, factory, markdown, projects, work);
        var guard = proxy(IReadOnlyProjectGuard.class, (self, method, args) -> {
            if (!method.getName().equals("checkWritable") || args[0] != project) throw new AssertionError(method);
            return null;
        });
        var create = new ZipCreateMcpTool(json, factory, markdown, projects, guard, work);
        var extract = new ZipExtractMcpTool(json, factory, markdown, projects, guard, matcher, work);
        var ctor = Class.forName("com.e1c.edt.ai.tools.LocalHistoryUtils").getDeclaredConstructor(IContentSourceProvider.class);
        ctor.setAccessible(true);
        var utils = (ILocalHistoryUtils)ctor.newInstance((IContentSourceProvider)FileProbe::document);
        var history = new LocalHistoryMcpTool(json, factory, () -> { throw new AssertionError(); }, markdown, utils, projects, work);
        var changes = new LocalChangesMcpTool(json, factory, () -> { throw new AssertionError(); }, markdown, utils, projects, work);
        var helper = new JGitCommonHelper();
        var git = new JGitMcpTool(json, factory, markdown, helper, Set.of(new JGitStatus(helper)), work);
        return new McpTools(proxy(ILog.class, (self, method, args) -> null), settings,
            Set.of(glob, read, search, zipList, zipRead, create, extract, history, changes, git),
            factory, json, proxy(IDevToolCallRecorder.class, (self, method, args) -> null));
    }

    private static void run(String id, String name, Map<String, Object> args) {
        args = new TreeMap<>(args);
        var call = new McpToolCall();
        boolean archive = name.equals("ZipCreate") || name.equals("ZipExtract");
        call.id = (archive ? "archive-" : name.startsWith("Zip") ? "zip-" : "file-") + id;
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
        if (!(id.startsWith("error-") ? "error" : "ok").equals(result.status)) throw new AssertionError(json.serialize(result));
        result.durationMs = 0;
        cases.add(new Sample(call.id, name, args, result, archive
            ? "Original McpTools.callTools, synthetic writable Eclipse project, verified ZIP entries and extracted bytes"
            : name.startsWith("Zip")
            ? "Original McpTools.callTools, synthetic Eclipse project, ZIP_STORED demo.txt"
            : name.startsWith("Local")
            ? "Original McpTools.callTools and LocalHistoryUtils, synthetic Eclipse project, one saved .project revision, none for BSL"
            : project == null
            ? "Original McpTools.callTools, synthetic Eclipse workspace without projects"
            : "Original McpTools.callTools, one synthetic Eclipse project, UTF-8 documents, no prefilter or dirty editors"));
    }

    private static void zipCases() throws Exception {
        var archive = root.resolve("sample.zip");
        var data = "hello".getBytes(StandardCharsets.UTF_8);
        var crc = new CRC32();
        crc.update(data);
        var entry = new ZipEntry("demo.txt");
        entry.setMethod(ZipEntry.STORED);
        entry.setSize(data.length);
        entry.setCrc(crc.getValue());
        entry.setLastModifiedTime(FileTime.fromMillis(1767225600000L));
        var stream = Files.newOutputStream(archive, StandardOpenOption.CREATE_NEW);
        try (stream) {
            try (var out = new ZipOutputStream(stream)) {
                out.putNextEntry(entry);
                out.write(data);
                out.closeEntry();
            }
            String path = archive.toString();
            run("list", "ZipList", Map.of("path", path));
            run("list-pattern", "ZipList", Map.of("path", path, "pattern", "**/*.txt"));
            run("list-miss", "ZipList", Map.of("path", path, "pattern", "*.bsl"));
            run("read", "ZipRead", Map.of("path", path, "entry_path", "demo.txt"));
            run("error-list-path", "ZipList", Map.of());
            run("error-read-blank", "ZipRead", Map.of("path", path));
            run("error-read-miss", "ZipRead", Map.of("path", path, "entry_path", "missing.txt"));
            run("error-list-missing", "ZipList", Map.of("path", root.resolve("missing.zip").toString()));
            run("error-read-invalid", "ZipRead", Map.of("path", root.resolve(".project").toString(), "entry_path", "demo.txt"));
        } finally {
            Files.deleteIfExists(archive);
        }
    }

    private static void archiveCases(Path module) throws Exception {
        var scratch = Files.createDirectory(root.resolve("zip-test"));
        var archive = scratch.resolve("bundle.zip");
        var unpacked = scratch.resolve("unpacked");
        var complete = scratch.resolve("complete");
        var miss = scratch.resolve("miss");
        String path = archive.toString();
        String name = module.getFileName().toString();
        String nested = root.relativize(module).toString().replace('\\', '/');
        var inputs = List.of(module.toString(), root.resolve("src").toString());
        try {
            run("error-create-path", "ZipCreate", Map.of("paths", inputs));
            run("error-create-paths", "ZipCreate", Map.of("path", path, "paths", List.of()));
            run("error-create-blank", "ZipCreate", Map.of("path", path, "paths", List.of(" ")));
            run("error-create-missing", "ZipCreate", Map.of("path", path, "paths", List.of(root.resolve("missing.bsl").toString())));
            run("error-create-duplicate", "ZipCreate", Map.of("path", path, "paths", List.of(module.toString(), module.toString())));
            if (Files.exists(archive)) throw new AssertionError("Unexpected archive after error");
            run("create", "ZipCreate", Map.of("path", path, "paths", inputs));
            var original = Files.readAllBytes(archive);
            run("error-create-existing", "ZipCreate", Map.of("path", path, "paths", inputs));
            if (!Arrays.equals(original, Files.readAllBytes(archive))) throw new AssertionError("Archive changed");
            try (var zip = new ZipFile(archive.toFile())) {
                if (!zip.stream().map(ZipEntry::getName).toList().equals(List.of(name, nested))) throw new AssertionError("Entry names");
                for (String entry : List.of(name, nested)) {
                    try (var stream = zip.getInputStream(zip.getEntry(entry))) {
                        if (!Arrays.equals(stream.readAllBytes(), Files.readAllBytes(module))) throw new AssertionError(entry);
                    }
                }
            }
            run("error-extract-path", "ZipExtract", Map.of("destination", unpacked.toString()));
            run("error-extract-destination", "ZipExtract", Map.of("path", path));
            run("error-extract-missing", "ZipExtract", Map.of("path", scratch.resolve("missing.zip").toString(), "destination", unpacked.toString()));
            run("extract-pattern", "ZipExtract", Map.of("path", path, "destination", unpacked.toString(), "pattern", "src/**/[Mm]odule.bsl"));
            if (Files.mismatch(module, unpacked.resolve(nested)) != -1 || Files.exists(unpacked.resolve(name))) throw new AssertionError("Pattern");
            run("error-extract-existing", "ZipExtract", Map.of("path", path, "destination", unpacked.toString()));
            if (Files.exists(unpacked.resolve(name))) throw new AssertionError("Partial extraction");
            run("extract-miss", "ZipExtract", Map.of("path", path, "destination", miss.toString(), "pattern", "*.xml"));
            if (Files.exists(miss)) throw new AssertionError("Unexpected directory");
            run("extract", "ZipExtract", Map.of("path", path, "destination", complete.toString()));
            for (String entry : List.of(name, nested)) {
                if (Files.mismatch(module, complete.resolve(entry)) != -1) throw new AssertionError(entry);
            }
        } finally {
            // Only this newly created subdirectory of the validated fixture.
            try (var files = Files.walk(scratch)) {
                for (var file : files.sorted(Comparator.reverseOrder()).toList()) Files.delete(file);
            }
        }
    }

    // Compare a shallow project listing with the stand layout used in edtTools.test.ts.
    // The directories are ephemeral and must not change the other recorded results.
    private static void checkBuildDirectories() throws Exception {
        Path dir = Files.createDirectory(root.resolve("ui-tests"));
        List<String> names = List.of("dist", "out", "target", "build", "bin", "cache", "obj", "node_modules");
        try {
            for (String name : names) Files.createDirectory(dir.resolve(name));
            run("glob-stand", "Glob", Map.of("path", dir.toString(), "depth", 1, "ignore", List.of()));
            var result = cases.removeLast().result().content;
            if (!result.contains("\"total_items\": 4,")) throw new AssertionError(result);
            for (String name : List.of("dist", "out", "target", "build")) {
                if (!result.contains(json.serialize(dir.resolve(name).toString()))) throw new AssertionError(result);
            }
            // The two tools do not share the same exclusions. Check actual
            // SearchText over identical XML markers, including ignored paths.
            for (String name : names) Files.writeString(dir.resolve(name).resolve("Configuration.xml"), "<Name>STAND_XML</Name>");
            Files.writeString(dir.resolve("dist/1Cv8.1CD"), "STAND_XML");
            run("search-stand", "SearchText", Map.of("search_query", "STAND_XML"));
            var search = cases.removeLast().result().content;
            if (!search.contains("\"total_results\": 2,")) throw new AssertionError(search);
            for (String name : List.of("dist", "out")) {
                if (!search.contains(json.serialize(dir.resolve(name).resolve("Configuration.xml").toString()))) throw new AssertionError(search);
            }
        } finally {
            Files.deleteIfExists(dir.resolve("dist/1Cv8.1CD"));
            for (String name : names) Files.deleteIfExists(dir.resolve(name).resolve("Configuration.xml"));
            for (String name : names) Files.deleteIfExists(dir.resolve(name));
            Files.delete(dir);
        }
    }

    public static void main(String[] argv) throws Exception {
        Locale.setDefault(Locale.forLanguageTag("ru-RU"));
        root = Path.of(argv[0]).toRealPath();
        var module = root.resolve("src/CommonModules/Trace/Module.bsl");
        var descriptor = root.resolve(".project");
        try (var entries = Files.walk(root)) {
            if (!"Demo".equals(root.getFileName().toString()) || entries.anyMatch(entry ->
                Files.isSymbolicLink(entry) || (!entry.equals(descriptor) && !module.startsWith(entry))) ||
                !Files.readString(descriptor).equals("<projectDescription><name>Demo</name></projectDescription>") ||
                !Files.readString(module).equals("Процедура Тест()\n// NPL-754 TRACE_BSL_2f19\nКонецПроцедуры\n")) {
                throw new AssertionError("Expected synthetic Demo");
            }
        }
        installWorkspace();
        tools = fileTools();
        String path = module.toString();
        run("read", "Read", Map.of("path", path));
        run("read-part", "Read", Map.of("path", path, "first_line", 2, "lines_number", 1));
        run("read-strings", "Read", Map.of("path", path, "first_line", "2", "lines_number", "1"));
        run("error-read-lines", "Read", Map.of("path", path, "lines_number", 1.5));
        run("read-end", "Read", Map.of("path", path, "first_line", 5));
        run("read-project", "Read", Map.of("path", root.resolve(".project").toString()));
        run("error-read-missing", "Read", Map.of("path", root.resolve("missing.bsl").toString()));
        run("error-read-blank", "Read", Map.of());
        run("search", "SearchText", Map.of("search_query", "NPL-754"));
        run("search-filter", "SearchText", Map.of("search_query", "npl-754", "case_sensitive", false,
            "path", root.toString(), "file_path_patterns", List.of("src/**/*.bsl", "*.mdo")));
        run("search-unanchored", "SearchText", Map.of("search_query", "NPL-754", "file_path_patterns", List.of("src/**/*.bsl")));
        run("search-unicode", "SearchText", Map.of("search_query", "\\b\\w+\\b", "file_path_patterns", List.of("/Demo/src/**/*.bsl")));
        run("search-descriptor", "SearchText", Map.of("search_query", "Demo", "path", descriptor.toString()));
        run("search-count", "SearchText", Map.of("search_query", "Процедур", "output_mode", "count"));
        run("search-files", "SearchText", Map.of("search_query", "NPL-754", "output_mode", "files_with_matches"));
        run("search-part", "SearchText", Map.of("search_query", ".", "max_count", 1, "first_index", 1));
        run("search-strings", "SearchText", Map.of("search_query", "процедур", "case_sensitive", "false", "max_count", "1", "first_index", "1"));
        run("error-search-count", "SearchText", Map.of("search_query", "NPL", "max_count", "bad"));
        run("search-missing", "SearchText", Map.of("search_query", "A|B", "regex", false));
        run("error-search-blank", "SearchText", Map.of());
        run("error-search-path", "SearchText", Map.of("search_query", "NPL", "path", root.resolve("missing.bsl").toString()));
        run("error-search-mode", "SearchText", Map.of("search_query", "NPL", "output_mode", "unknown"));
        run("glob", "Glob", Map.of());
        run("glob-all", "Glob", Map.of("path", root.toString(), "pattern", "**/*"));
        run("glob-all-modified", "Glob", Map.of("path", root.toString(), "pattern", "**/*", "sort", "modified"));
        run("glob-bsl", "Glob", Map.of("path", root.toString(), "pattern", "**/*.bsl"));
        run("glob-alt", "Glob", Map.of("pattern", "*.xml|**/[Mm]odule.{mdo,bsl}"));
        run("glob-modified", "Glob", Map.of("sort", "modified", "max_count", 2));
        run("glob-first", "Glob", Map.of("depth", 0, "max_count", 1));
        run("glob-ignore", "Glob", Map.of("pattern", "*.bsl", "ignore", List.of("src/")));
        run("glob-ignore-case", "Glob", Map.of("pattern", "*.BSL", "ignore_case", true, "ignore", List.of("SRC/")));
        run("glob-slash", "Glob", Map.of("pattern", "src/CommonModules/"));
        run("glob-strings", "Glob", Map.of("depth", "0", "max_count", "1", "ignore_case", "false"));
        run("error-glob-depth", "Glob", Map.of("depth", "bad"));
        run("error-glob-pattern", "Glob", Map.of("pattern", List.of("*.bsl")));
        run("error-glob-sort", "Glob", Map.of("sort", "random"));
        run("error-glob-path", "Glob", Map.of("path", path));
        String rel = "src/CommonModules/Trace/Module.bsl";
        run("history", "LocalHistory", Map.of("project_name", "Demo", "file_path", rel));
        run("history-page", "LocalHistory", Map.of("project_name", "Demo", "file_path", rel, "max_entries", 20));
        run("history-one", "LocalHistory", Map.of("project_name", "Demo", "file_path", path, "max_entries", 1));
        run("history-saved", "LocalHistory", Map.of("project_name", "Demo", "file_path", ".project"));
        run("changes-saved", "LocalChanges", Map.of("project_name", "Demo", "file_path", ".project"));
        run("error-history-project", "LocalHistory", Map.of("file_path", rel));
        run("error-history-file", "LocalHistory", Map.of("project_name", "Demo", "file_path", "missing.bsl"));
        run("changes", "LocalChanges", Map.of("project_name", "Demo", "file_path", rel));
        run("changes-current", "LocalChanges", Map.of("project_name", "Demo", "file_path", rel, "from_index", 0, "context_lines", 5));
        run("error-changes-path", "LocalChanges", Map.of("project_name", "Demo"));
        run("error-changes-latest", "LocalChanges", Map.of("project_name", "Demo", "file_path", rel, "revision_id", "latest"));
        run("error-changes-index", "LocalChanges", Map.of("project_name", "Demo", "file_path", rel, "from_index", 1));
        run("error-changes-id", "LocalChanges", Map.of("project_name", "Demo", "file_path", rel, "revision_id", "missing"));
        for (Path ancestor = root; ancestor != null; ancestor = ancestor.getParent()) {
            if (Files.exists(ancestor.resolve(".git"), LinkOption.NOFOLLOW_LINKS)) throw new AssertionError("Use a temp dir outside Git.");
        }
        System.setProperty("user.home", root.getParent().toString());
        run("git-no-repository", "JGit", Map.of("working_directory", root.toString(), "args", List.of("status")));
        zipCases();
        archiveCases(module);
        checkBuildDirectories();
        project = null;
        run("search-empty", "SearchText", Map.of("search_query", "NPL-754"));
        run("error-glob-empty", "Glob", Map.of());
        // Exact arguments observed in the empty-workspace NPL-754 run.
        // JGitMcpTool checks the workspace before dispatching to a command.
        run("error-git-log-empty", "JGit", Map.of("args", List.of("log", "--all", "--grep", "NPL-754", "--oneline", "-n50")));
        Files.writeString(Path.of(argv[1]), json.serialize(cases));
    }
}
