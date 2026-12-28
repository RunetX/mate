# 1С:Напарник (1C:EDT 1.0.7): встроенные навыки, клиентские инструменты и сбор контекста

[Что изменилось в 1.1.0 и 1.1.1](naparnik-1.1.1.md)

> [!NOTE]
> Данные получены из установленных артефактов **1C:EDT `2026.2.2+21-x86_64`**:
> - `com.e1c.edt.ai.ui.common_1.0.7.v202609241153.jar`
> - `com.e1c.edt.ai.context_1.0.7.v202609241153.jar`

---

## 1. Движок навыков (`com.e1c.edt.ai.skills`) и 22 встроенных `SKILL.md`

### Как работает движок навыков
Пакет `com.e1c.edt.ai.skills` реализует собственный конвейер загрузки и рендеринга `SKILL.md`:
1. **`SkillMdParser`** парсит YAML frontmatter с расширенными директивами:
   - `name`, `description`
   - `allowed-tools` — белый список клиентских MCP-инструментов (может быть пустым `[]` для чисто текстовых навыков);
   - `completion-marker: "#END#"` — маркер гарантированного завершения генерации;
   - `reject-tool-like-json: true` — защита от галлюцинации вызова инструмента в виде обычного JSON-текста (требуется настоящий function call).
2. **`SkillTemplateRenderer`** подставляет переменные окружения и IDE вида `${project_name}`, `${working_directory}`, `${absolute_file_path}`, `${from_revision_id}`, `${configuration_problems}` и т.д.
3. **`ToolDirectiveExecutor`** на этапе **препроцессинга** (до отправки промпта модели) находит директивы `!tool('имя')`, берёт JSON-спецификацию из `skills/<skill>/tools/<имя>.json`, подставляет в аргументы переменные `${...}`, локально выполняет соответствующий MCP-инструмент и встраивает его вывод прямо в тело промпта.

### Каталог всех 22 встроенных навыков (`skills/*/SKILL.md`)

#### А. Фоновый анализ, диагностика и быстрые исправления (Quick Fix)
| Навык | Размер | Ограничения / `!tool()` | Входные переменные и назначение |
| --- | ---: | --- | --- |
| `background-code-analysis` | 23.4 КБ | `allowed-tools`: `LocalHistory LocalChanges Read SetMarkers GetMarkers DeleteMarkers`; `#END#`; `!tool('localhistory')` | `${from_revision_id}`, `${project_name}`, `${relative_file_path}`, `${absolute_file_path}`, `${allowed_severities}`. Ревью **только diff последней ревизии** по Eclipse Local History (работает без Git), ставит/удаляет AI-маркеры поверх штатного анализатора EDT |
| `triage-problems` | 7.0 КБ | Read-only (без правок) | `${project_name}`, `${configuration_problems}`. Группирует проблемы из *Configuration Problems* по корневой причине (`check_id`/объект) и расставляет приоритеты |
| `quick-fix-ai-marker` | 2.5 КБ | — | `${absolute_file_path}`, `${line}`, `${marker_id}`, `${additional_problems}`, `${marker_details}`, `${action_prompt}`. Применяет исправление по AI-маркеру |
| `quick-fix-configuration-problem` | 2.4 КБ | — | `${project_name}`, `${configuration_problems}`. Исправляет выбранные проблемы проверки конфигурации EDT |
| `quick-fix-problem` | 2.3 КБ | — | `${absolute_file_path}`, `${line}`, `${problem_messages}`. Исправляет конкретную ошибку/предупреждение в строке файла |
| `explain-marker` | 4.0 КБ | Read-only | `${absolute_file_path}`, `${line}`, `${problem_messages}`. Объясняет причину и проявление проблемы без исправления |
| `explain-object` | 7.9 КБ | Read-only | `${working_directory}`, `${object_path}`. Объясняет назначение, структуру и места использования объекта конфигурации 1С |
| `explain-build-error` | 4.7 КБ | Read-only | `${working_directory}`, `${console_text}`. Разбирает ошибки сборки (Maven/Gradle/Tycho и т.п.) |
| `explain-console-output` | 4.1 КБ | Read-only | `${working_directory}`, `${console_text}`. Объясняет стектрейсы и вывод консоли |
| `explain-debug-stack-frame` | 4.3 КБ | Read-only | `${working_directory}`, `${frame_name}`, `${stack_trace}`, `${variables}`. Объясняет текущий стек-фрейм и переменные в отладчике |

#### Б. Git-сценарии (на базе `JGit`)
| Навык | Размер | Ограничения / `!tool()` | Назначение |
| --- | ---: | --- | --- |
| `git-commit` | 10.7 КБ | `allowed-tools: JGit`; `#END#`; `!tool('git_diff_list')`, `!tool('git_recent_commits')` | Пошагово анализирует `git diff --cached` и последние коммиты, возвращает только текст commit message |
| `git-review` | 21.1 КБ | — | Полное ревью изменений перед коммитом в проекте 1С (`${working_directory}`) |
| `git-impact-analysis` | 11.2 КБ | — | Анализ влияния коммитов `${commit_hashes}` на смежные объекты конфигурации + рекомендации по регрессионному тестированию |
| `git-commit-message-audit` | 9.7 КБ | — | Аудит истории сообщений коммитов `${commit_hashes}` на соответствие принятому стилю проекта |
| `git-commit-message-check` | 7.4 КБ | — | Проверка черновика `${draft_message}` до коммита |
| `git-secrets-scan` | 9.4 КБ | — | Проверка staged-изменений на токены, пароли, ключи и строки подключения |
| `git-blame-explain` | 7.3 КБ | — | Объяснение мотивации кода в `${file_path}:${start_line}-${end_line}` по истории `git blame`/`log` |

#### В. Текстовые действия в полях UI EDT (с визуальным контекстом)
Все 5 навыков имеют `allowed-tools: []`, `completion-marker: "#END#"`, `reject-tool-like-json: true` и препроцессорную директиву `!tool('visual_context')` (`GetVisualContext` с `scope: "all", max_field_length: 2000`) + переменные `${field_name}`, `${is_multiline}`, `${field_value}`, `${selected_text}`, `${language}`:
- `text-correct-errors` (4.6 КБ) — исправление ошибок в активном поле;
- `text-expand` (5.0 КБ) — развёртывание краткого текста в подробное описание;
- `text-improve-style` (4.3 КБ) — улучшение стиля;
- `text-in-other-words` (4.5 КБ) — перефразирование;
- `text-suggest` (5.0 КБ) — предложение текста поля на основе окружающего окна/диалога EDT.

---

## 2. Клиентские MCP-инструменты (`com.e1c.edt.ai.tools` + `com.e1c.edt.ai.context.tools`)

Всего реализовано **26 клиентских MCP-инструментов** (23 общих в `ai.ui.common` + 3 специализированных для 1С в `ai.context`). Базовые лимиты заданы в `McpToolConstants`:
- `Read`: `DEFAULT_READ_LINES = 1000`, `MAX_READ_LINES = 2000`
- `SearchText`: `DEFAULT_MAX_SEARCH_ELEMENTS = 100`
- `GetMarkers`: `DEFAULT_MAX_MARKERS = 32`
- `Glob`: `DEFAULT_MAX_FILES = 32`
- `Execute`: `DEFAULT_MAX_EXECUTION_LINES = 500`
- `LocalHistory` / `NavigationHistory`: по `20` записей
- `Svg`: до `262 144` символов, `5000` элементов, `65 536` Б превью

### 2.1. `EditMcpTool` (`Edit`) — каскадный поиск замен, защита и откат
- **Защита от гонок и read-only**: проверяет `ReadOnlyProjectGuard` и `IFileModificationTracker` (`checkFileWasNotModified`) — не перезапишет файл, изменённый вне агента после чтения.
- **Умный поиск фрагмента (`ContentReplacer`)**: принимает множество стратегий `Set<IReplacementStrategy>` (если точное совпадение не найдено, подключаются нормализующие стратегии):
  - `SimpleReplacer` (точное совпадение)
  - `LineTrimmedReplacer` (игнорирование пробелов по краям строк)
  - `BlockAnchorReplacer` (привязка по первой и последней строке блока)
  - `WhitespaceNormalizedReplacer` (схлопывание пробелов)
  - `IndentationFlexibleReplacer` (независимость от уровня отступа)
  - `EscapeNormalizedReplacer` (нормализация escape-последовательностей)
  - `TrimmedBoundaryReplacer` (обрезка границ)
  - `ContextAwareReplacer` (учёт окружающего контекста)
  - `MultiOccurrenceReplacer` (обработка множественных вхождений)
- При неоднозначном совпадении возвращает `multipleMatches` со списком всех `MatchLocation` (смещение + номера строк).
- **Предпросмотр и откат**: генерирует diff-токен (`IDiffPreviewStore` / `IDiffPreviewOpener`) для открытия сравнения в EDT и регистрирует откат через `EditRollback`.

### 2.2. `JGitMcpTool` (`JGit`) — встроенный Git без внешней CLI
Реализован поверх библиотеки **Eclipse JGit** (не требует установленного `git.exe`). Содержит **38 отдельных классов-команд** (`IJGitCommand`):
`add`, `apply`, `blame`, `branch`, `checkout`, `cherry-pick`, `clean`, `clone`, `commit`, `config`, `describe`, `diff`, `fetch`, `grep`, `init`, `log`, `ls-files`, `ls-remote`, `merge`, `mv`, `pull`, `push`, `rebase`, `reflog`, `remote`, `reset`, `restore`, `revert`, `rev-parse`, `rm`, `shortlog`, `show`, `show-branch`, `stash`, `status`, `switch`, `tag`.

### 2.3. Подсистема `JShell` (4 инструмента: `JShellSession`, `JShell`, `JShellReflection`, `JShellManual`)
Позволяет агенту интерактивно выполнять Java-код внутри JVM самой 1C:EDT с доступом к привязкам Eclipse/EDT (например, `workbench`) через `IJShellBindingProvider`:
- **Управление сессиями (`JShellSessionManager`)**: Guava-кэш до **`MAX_SESSIONS = 16`** сессий со сроком жизни **`12` часов**, фоновый **предпрогрев сессии** (`preWarmSessionAsync`, таймаут `30 000` мс) при старте плагина, потокобезопасные блокировки на сессию (`sessionLocks`).
- **Рефлексия и справка**:
  - `JShellReflection` (`JShellReflectionMcpTool` + `JShellTypeIndex` + `JShellReflectionWarmUp`) — индексирует доступные типы/методы JVM и подсказывает сигнатуры агенту;
  - `JShellManual` (`JShellManualMcpTool` + `EclipseManualCatalog`) — отдаёт встроенные руководства из `resources/eclipse-manual/workflows`.
- **Песочница безопасности (`RestrictedTypesProvider` / `restricted-types.properties`)**: валидирует код перед выполнением и блокирует опасные классы и пакеты:
  - Файловая система: `java.io.File*`, `PrintWriter`, `RandomAccessFile`, `java.nio.file.*`, `FileChannel`
  - Сеть и процессы: `java.net.Socket`, `ServerSocket`, `HttpURLConnection`, `URL`, `URI`, `ProcessBuilder`, `Process`
  - Загрузка классов и безопасность: `ClassLoader`, `URLClassLoader`, `java.security.*`
  - Прочее: `java.sql.*`, `javax.script.*`, `java.rmi.*`, `javax.management.*`, `ObjectInputStream`/`OutputStream`, `java.awt.*`, `javax.swing.*`, `javax.mail.*`, `java.util.prefs.*`, `ThreadPoolExecutor`, `ForkJoinPool`, `Timer`, `javax.xml.transform.*`, `org.xml.sax.*`, `javax.naming.*`.

### 2.4. `GetVisualContextMcpTool` (`GetVisualContext`)
Снимает структурированный «снимок» живого GUI 1C:EDT через `VisualContextProvider` (наследник `SwtVisualContextProvider`, обходит как стандартные **SWT**-виджеты, так и проприетарные **LWT**-контролы 1C `com._1c.g5.lwt.ILightComposite`):
- Открытые окна и модальные диалоги (`title`, `is_active`, `is_modal`, `is_dialog`, `fields` типов `text`/`checkbox`/`combo`/`table`, `groups`, `is_focused`, `selected_text`);
- Активный редактор (`path`, `is_dirty`, `visible_text`, `selected_text`, `cursor_line`, `cursor_column`);
- Буфер обмена (`clipboard`: `text`, `path`).

### 2.5. Специализированные 1С-инструменты (`com.e1c.edt.ai.context.tools`)
| Инструмент | Класс | Возможности |
| --- | --- | --- |
| `1C_Find` | `FindMcpTool` | Полнотекстовый и модельный поиск по проекту 1C:EDT через внутренний `TextSearcher` и `ITextSearchIndexProvider` (фильтры `SearchIn`, `SearchFor`, `SearchScope`, по умолчанию до 16 элементов) |
| `1C_GetObject` | `GetObjectMcpTool` | Получение структурированного описания объекта метаданных из Base Model (BM) 1C:EDT |
| `1C_EditMetadata` | `EditMetadataMcpTool` | Прямая мутация метаданных и управляемых форм 1С через BM/EMF API (`MetadataMutationService`, `FormMutationService`, `MetadataStructuralValidator`, `FormLoadValidator`). Поддерживает **60+ атомарных операций**: `inspectObject`, `createObject`, `adoptObject`, `renameObject`, `removeObject`, `setObjectProperty`, `addObjectAttribute`/`removeObjectAttribute`, `addTabularSection`/`addTabularSectionAttribute`, `addEnumValue`, `addRegisterField`, `addDocumentRegister`, `createObjectForm`, `createObjectTemplate`, `setTemplateQuery`, `setTemplateArea`, `setRoleRight`/`setRoleRightRestriction`, `addPredefinedItem`, `inspectForm`, `addFormAttribute`, `addFormField`, `addFormGroup`, `addFormButton`, `addFormCommand`, `addFormEventHandler`, `moveFormItem`, `setFormItemProperty`, `setDynamicListQuery`, `addFormTable`, `addValueTableColumn`, `listModules` и др. |

---

## 3. Подсистема сбора контекста 1C:EDT (`com.e1c.edt.ai.context`)

В отличие от текстового парсинга файлов, `com.e1c.edt.ai.context` работает напрямую с **внутренней моделью 1C:EDT (BM / EMF / Xtext AST)**:

1. **Доступ к модели конфигурации (`BmPovider`, `BmObjectProvider`, `BmRoot`, `V8Model`, `ModuleProvider`)**:
   - Читает EMF/BM-объекты метаданных без разбора XML вручную и получает Xtext `ResourceSet` для BSL-модулей.
2. **Обход графа связанных сущностей (`RelatedEntities`, `EntitiesWalker`, `EntityVisitor`, `FormWalker`, `FormVisitor`)**:
   - По позиции курсора и Xtext-узлу (`ICompositeNode` / `EObject`) вычисляет связанные объекты конфигурации, методы и формы (`related_objects`, `related_functions`) для отправки в `LocalContext` и кэширования в `GlobalContext`.
3. **Разбор структуры BSL-кода (`CodePartsProvider`, `CodeProvider`, `CommentFactory`, `MethodListProvider`)**:
   - Выделяет методы (`isMethod`), аргументы и смысловые части модуля (`CodePart`) по Xtext `ILeafNode`, а также парсит структурированные документирующие комментарии BSL (`Comment`, `CommentParameters`, `CommentReturn`, `CommentTypeDefinition`, `SignatureStructurized`).
4. **Типизированные DTO метаданных (`com.e1c.edt.ai.context.DTO.*`)**:
   - Отдельные сериализуемые сущности для каждого вида объектов 1С: `ObjectEntity`, `AttributeEntity`, `TabularSectionEntity`, `RegisterDimensionEntity`, `RegisterResourceEntity`, `RegisterRecordEntity`, `EnumValueEntity`, `PredefinedEntity`, `SubsystemEntity`, `TemplateEntity`, `DynamicListEntity`, `FormEntity` (`FormFieldEntity`, `FormGroupEntity`, `FormTableEntity`, `FormButtonEntity`, `FormParameterEntity`), `MethodEntity` и др.
