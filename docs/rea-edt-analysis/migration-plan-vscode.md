# План миграции функциональности 1С:Напарник (из 1C:EDT) в расширение VS Code (`h:\Prj\mate`)

> **Архивный план для 1.0.7.** Рекомендация оставить чат на `public/v1` устарела. Для разработки чата действует [главное правило проекта](../../AGENTS.md). См. [сравнение Напарника 1.1.1 и Кента 0.11.0](naparnik-1.1.1.md#проверка-чата).

Документ описывает поэтапный перенос ключевых возможностей официального плагина **1С:Напарник для 1C:EDT** (`com.e1c.edt.ai` v1.0.7) в расширение **1С:Напарник для VS Code** (`h:\Prj\mate`) с опорой на публичный API `code.1c.ai/public/v1` и без зависимости от нестабильной JVM 1C:EDT.

Основано на отчётах разбора:
- `docs/rea-edt-analysis/1c_naparnik_edt_architecture.md`
- `docs/rea-edt-analysis/1c_naparnik_skills_tools_context.md`

---

## 1. Текущее состояние (`h:\Prj\mate`) vs 1C:EDT

| Подсистема | Уже есть в `h:\Prj\mate` | Есть в 1C:EDT (`1.0.7`) | Стратегия миграции |
| --- | --- | --- | --- |
| **Транспорт и API** | `public/v1` (SSE, reasoning, compact, title, budget) | Внутренний `api/v1`, `chat_api/v1`, `tools_api/v1` | **Оставить `public/v1`**. Не привязываться к закрытому протоколу EDT; перенести клиентскую логику, инструменты и промпты |
| **Правка файлов** | `propose_edit` (полная перезапись файла + `vscode.diff`) | `Edit` с каскадом из 9 `Replacer`-стратегий, `FileModificationTracker`, `EditRollback`, `Delete` | **Мигрировать в P0** — критично для больших модулей `.bsl` (тысячи строк) |
| **Движок навыков (`SKILL.md`)** | Жёстко зашитые промпты в `codeCommands.ts` | `SkillRegistry`, `SkillMdParser`, `!tool()` препроцессинг, `allowed-tools`, `#END#`, 22 `SKILL.md` | **Мигрировать в P1** — даёт расширяемость и 1-в-1 перенос сценариев |
| **Git-сценарии** | Нет | `JGit` (38 команд) + 7 Git-навыков (`git-commit`, `git-review`, `git-impact-analysis`, `git-secrets-scan`, `git-blame-explain` и др.) | **Мигрировать в P1** через `git` CLI / встроенное расширение `vscode.git` |
| **Фоновый AI-анализ и маркеры** | Только чтение `get_diagnostics` (BSL LS) | `background-code-analysis` по diff локальной истории + `SetMarkers`/`GetMarkers`/`DeleteMarkers` + `quick-fix-ai-marker` | **Мигрировать в P2** через `vscode.DiagnosticCollection` + локальные снапшоты/Git diff |
| **Контекст 1С и метаданные** | `get_1c_metadata` (список имён объектов по папкам) | `1C_GetObject`, `1C_Find`, `RelatedEntities`, `CodePartsProvider` (BM/EMF/Xtext) | **Мигрировать в P2** — парсер `.mdo` / XML Конфигуратора / `.form` + граф связей BSL |
| **Визуальный и IDE-контекст** | Активный файл, выделение, диагностики | `GetVisualContext`, `NavigationHistory`, `explain-debug-stack-frame`, `explain-console-output` | **Мигрировать в P3** через VS Code API (Debug API, Terminal/Output, Tabs, Clipboard) |
| **Мутация метаданных** | Нет | `1C_EditMetadata` (60+ EMF/BM-операций) | **Мигрировать в P4 (поэтапно)** — типобезопасные XML/MDO-генераторы для частых операций (реквизиты, ТЧ, модули, команды) |
| **JShell в JVM EDT** | Нет | `JShellSession` / `JShell` + `restricted-types.properties` | **Не переносить** (специфика JVM EDT). Вместо этого — опциональный `run_command` с подтверждением (например, для `oscript`, `vanessa`, `bsl-language-server`) |

---

## 2. Поэтапный план миграции

### Этап 0 (P0) — Надёжное точечное редактирование и безопасность файлов
**Цель:** заменить полную перезапись файла в `src/tools/editTools.ts` на точечные правки, как в `EditMcpTool` (критично для крупных модулей 1С, экономит токены и 5-часовой лимит).

**Задачи:**
1. **`src/tools/contentReplacer.ts`** — реализовать каскад стратегий поиска фрагмента (по образцу `ContentReplacer` из EDT):
   - `SimpleReplacer` → `LineTrimmedReplacer` → `BlockAnchorReplacer` → `WhitespaceNormalizedReplacer` → `IndentationFlexibleReplacer` → `EscapeNormalizedReplacer` → `TrimmedBoundaryReplacer` → `ContextAwareReplacer`.
   - При нескольких совпадениях возвращать структурированную ошибку со списком строк (`MatchLocation`), не применяя правку вслепую.
2. **`src/tools/fileTracker.ts`** — аналог `FileModificationTracker` + `EditRollback`:
   - Запоминать mtime/SHA-256 файла при `read_file`; перед применением `edit_file` проверять, что файл не изменился извне.
   - Хранить стек откатов (`EditRollback`) в памяти сессии для команды **«Откатить последнюю AI-правку»**.
3. **Новые инструменты в `src/tools/editTools.ts`**:
   - `edit_file(path, old_text, new_text, replace_all?, description?)` — точечная правка с `vscode.diff` и подтверждением.
   - `write_file(path, content, description?)` — создание нового файла (оставить `propose_edit` как алиас для обратной совместимости).
   - `delete_file(path, description?)` — удаление файла с подтверждением (аналог `DeleteMcpTool`).
4. **Защита от записи** — настройка `naparnik.readOnlyPaths` (аналог `ReadOnlyProjectGuard`, например защита каталогов сторонних библиотек/БСП).
5. **Тесты:** покрыть все 8 стратегий `ContentReplacer`, конфликт mtime и откат в `test/contentReplacer.test.ts`.

---

### Этап 1 (P1) — Движок навыков (`SKILL.md`) и Git-инструменты
**Цель:** перенести архитектуру `com.e1c.edt.ai.skills` и все 7 Git-сценариев, чтобы работать в VS Code с тем же уровнем автоматизации, что и в EDT.

**Задачи:**
1. **`src/skills/`** — движок навыков:
   - `skillParser.ts` — парсер YAML frontmatter (`name`, `description`, `allowed-tools`, `completion-marker`, `reject-tool-like-json`).
   - `skillRenderer.ts` — подстановка `${...}` переменных (проект, путь файла, выделение, ветка, диагностики и т.д.).
   - `toolDirectiveExecutor.ts` — препроцессинг директив `!tool('name')` с загрузкой `skills/<skill>/tools/<name>.json` и выполнением локальных read-only инструментов **до** отправки промпта в модель.
   - `skillRegistry.ts` — загрузка встроенных навыков из `media/skills/` (или `skills/`) + пользовательских навыков из `.naparnik/skills/` в рабочем пространстве.
   - Интеграция с `ToolRegistry` (`src/tools/registry.ts`): фильтрация доступных инструментов по `allowed-tools` конкретного навыка и проверка `completion-marker` / `reject-tool-like-json` в `ChatController`.
2. **`src/tools/gitTools.ts`** — инструмент `git` (аналог `JGitMcpTool`):
   - Безопасная обёртка над `git` CLI (без shell-инъекций — `execFile('git', args)` с белым списком подкоманд).
   - Разделение на read-only (`status`, `diff`, `log`, `blame`, `show`, `branch`, `rev-parse`, `ls-files`, `grep`, `describe`, `shortlog`) — без подтверждения, и изменяющие (`add`, `commit`, `checkout`, `stash`, `restore` и т.д.) — только с явным подтверждением пользователя.
3. **Перенос Git-навыков (`skills/`) + команды в VS Code (Source Control / Command Palette)**:
   - `git-commit` — генерация commit message прямо в поле ввода SCM (`vscode.git` API `repo.inputBox.value`) с `!tool('git_diff_list')` и `!tool('git_recent_commits')`.
   - `git-review` — предкоммитное ревью изменений проекта 1С.
   - `git-secrets-scan` — проверка staged diff на пароли, токены, строки подключения 1С.
   - `git-impact-analysis` — анализ влияния коммита на смежные объекты конфигурации.
   - `git-blame-explain` — объяснение выделенных строк по `git blame` / `git log`.
   - `git-commit-message-check` и `git-commit-message-audit`.

---

### Этап 2 (P2) — Глубокий контекст 1С (`1C_GetObject`, `1C_Find`, `RelatedEntities`) и фоновый AI-анализ
**Цель:** компенсировать отсутствие Base Model / Xtext из EDT за счёт лёгкого локального индекса `.mdo` / Конфигуратор XML / `.bsl` и перенести фоновый анализ изменений.

**Задачи:**
1. **`src/context/metadataParser.ts`** — парсер метаданных 1С (EDT `.mdo` + Конфигуратор XML):
   - Разбор объектов в типизированные структуры (по образцу `com.e1c.edt.ai.context.DTO`): реквизиты, табличные части и их реквизиты, измерения/ресурсы регистров, значения перечислений, предопределённые элементы, подсистемы, права ролей, состав форм (`Form.form` / `Form.xml`), список модулей объекта.
   - Кэширование с инвалидацией по `vscode.workspace.createFileSystemWatcher('**/*.{mdo,xml,form}')`.
2. **`src/context/bslAnalyzer.ts`** — лёгкий парсер BSL (аналог `CodePartsProvider` + `RelatedEntities`):
   - Определение текущей процедуры/функции и директивы компиляции (`&НаКлиенте`, `&НаСервере`, `&НаСервереБезКонтекста` и т.д.) под курсором.
   - Извлечение экспортных методов модуля и документирующих комментариев.
   - Поиск упоминаний объектов конфигурации (`Справочники.*`, `Документы.*`, `РегистрыСведений.*`, `ОбщиеМодули.*` и англ. синонимы) вокруг курсора для автоматического подмешивания кратких описаний в `LocalContext` (в т.ч. для inline-автодополнения).
3. **Новые 1С-инструменты (`src/tools/oneCTools.ts`)**:
   - `1c_get_object(object_name)` — полная карточка объекта метаданных + список его модулей и форм (аналог `1C_GetObject`).
   - `1c_find(query, scope?, kind?)` — быстрый поиск по объектам метаданных, реквизитам, методам и тексту BSL (аналог `1C_Find`).
   - `glob_files(pattern)` — поиск файлов по glob-маске с лимитом `32` (аналог `GlobMcpTool`).
4. **Фоновый AI-анализ и AI-маркеры (`src/analysis/backgroundReview.ts`)**:
   - Отдельная коллекция `vscode.DiagnosticCollection('1c-naparnik-ai')`.
   - Хранение локальных снапшотов при открытии/сохранении файла (`src/tools/localHistoryTools.ts`: `local_history`, `local_changes` — аналог Eclipse Local History, работает даже без Git).
   - Инструменты `set_markers`, `get_markers`, `delete_markers` для агента.
   - Навыки `background-code-analysis` (запуск вручную или опционально `onDidSaveTextDocument` с дебаунсом и учётом 5-часового бюджета), `triage-problems`, `explain-marker`, `quick-fix-problem`, `quick-fix-ai-marker`, `explain-object`.

---

### Этап 3 (P3) — Контекст среды VS Code и UX-сценарии
**Цель:** перенести оставшиеся IDE-инструменты и диагностические навыки.

**Задачи:**
1. **`src/tools/ideTools.ts`**:
   - `get_visual_context` — адаптация `GetVisualContext` под VS Code: открытые вкладки (`vscode.window.tabGroups`), видимый диапазон строк активного редактора (`editor.visibleRanges`), выделение, позиция курсора, буфер обмена (`vscode.env.clipboard.readText()`).
   - `navigation_history` — трекер последних посещённых файлов/позиций (`onDidChangeActiveTextEditor` + `onDidChangeTextEditorSelection`, до 20 записей).
2. **Навыки объяснения вывода и отладки**:
   - `explain-console-output` / `explain-build-error` — действие для выделенного текста в терминале/Output/проблемах.
   - `explain-debug-stack-frame` — через `vscode.debug.activeDebugSession` (получение `stackTrace` и `variables` через DAP при отладке OneScript/BSL).
3. **Текстовые навыки для комментариев/описаний**:
   - `text-correct-errors`, `text-improve-style`, `text-in-other-words`, `text-expand` как Code Actions на комментариях/строковых литералах и в Markdown-файлах.

---

### Этап 4 (P4) — Поэтапная поддержка мутаций метаданных (`1c_edit_metadata`)
**Цель:** дать возможность создавать и изменять базовые элементы метаданных 1С без запуска EDT.

**Задачи:**
1. Выделить самые востребованные операции из `MetadataOperationRegistry` (сначала для формата **EDT `.mdo`** и/или **Конфигуратор XML**):
   - Создание/добавление модулей (`ObjectModule.bsl`, `ManagerModule.bsl`, `Module.bsl`).
   - Добавление реквизитов (`addObjectAttribute`), табличных частей (`addTabularSection`, `addTabularSectionAttribute`), значений перечислений (`addEnumValue`), измерений/ресурсов регистров (`addRegisterField`).
   - Генерация валидных UUID (`crypto.randomUUID()`), обновление ссылок в `Configuration.mdo` / `Configuration.xml`.
2. Строгая валидация XML перед записью + обязательный предпросмотр всех затрагиваемых файлов в `vscode.diff` + поддержка `EditRollback`.

---

## 3. Архитектурные рекомендации для `h:\Prj\mate`

1. **Экономия лимитов `code.1c.ai/public/v1`**:
   - Фоновый `background-code-analysis` по умолчанию делать **ручным** (по кнопке / команде) или с явной настройкой `naparnik.backgroundReview.mode: "manual" | "onSave"`, чтобы не сжигать 5-часовую квоту при каждом `Ctrl+S`.
   - Строго соблюдать лимиты вывода инструментов (как в `McpToolConstants` EDT: `1000` строк чтения, `32` файла/маркера, `100` совпадений поиска).
2. **Единый реестр инструментов (`ToolRegistry`)**:
   - Добавить в `RegisteredTool` поля `category` (`fs`, `edit`, `git`, `1c`, `markers`, `ide`) и поддержку `allowedTools?: Set<string>` в `getClientToolDefinitions(allowedTools?)`, чтобы каждый `SKILL.md` мог ограничивать набор инструментов модели.
3. **Отказоустойчивость**:
   - Все парсеры `.mdo` / XML / `.bsl` должны работать асинхронно и с ограничением размера файла, без тяжёлых внешних процессов, чтобы VS Code оставался быстрым на больших конфигурациях (ERP, УТ, БП).

---

## 4. Рекомендуемый порядок внедрения (Roadmap)

1. **Спринт 1 (P0):** `ContentReplacer` + `edit_file` / `write_file` / `delete_file` + `FileModificationTracker` + `EditRollback` + тесты.
2. **Спринт 2 (P1):** Движок `SKILL.md` (`!tool()`, `allowed-tools`, `#END#`) + `git` tool + `git-commit` (интеграция в SCM) + `git-review` + `git-secrets-scan`.
3. **Спринт 3 (P2):** Парсер `.mdo`/XML (`1c_get_object`, `1c_find`) + `bslAnalyzer` (обогащение контекста для чата и inline) + `background-code-analysis` с `DiagnosticCollection` и `quick-fix-ai-marker`.
4. **Спринт 4 (P3–P4):** `get_visual_context`, `navigation_history`, `explain-debug-stack-frame` и базовые операции `1c_edit_metadata`.
