# Архитектура и протокол официального плагина 1С:Напарник (1C:EDT 2026.2.2)

[Сравнение версий 1.1.0 и 1.1.1 и изменения в Кенте](naparnik-1.1.1.md)

> [!NOTE]
> Анализ выполнен по установленным артефактам **1C:EDT `2026.2.2+21-x86_64`** (`C:\Program Files\1C\1CE\components\1c-edt-2026.2.2+21-x86_64\plugins\`), версия плагина: **`1.0.7.v202609241153`**, целевая платформа: **Java 11 / OSGi / Google Guice / Gson / `java.net.http.HttpClient`**.

---

## 1. Модульная архитектура (5 OSGi-бандлов)

Плагин разбит на 5 Eclipse/OSGi-бандлов с внедрением зависимостей через **Google Guice** (`AIModule`, `AssistentModule`, `MCPToolsModule`, `SkillsModule`):

| Бандл | Размер | Назначение |
| --- | ---: | --- |
| `com.e1c.edt.ai_1.0.7...jar` | 449 КБ | Ядро: HTTP-клиент (`com.e1c.edt.ai.assistent`), DTO-модели (`assistent.model`), сессии, стриминг, `ConversationFacade`, `DevAutopilot`, `CodeCompletionSession`, `GlobalContext`, `HardwareIdProvider`, `HashTools` |
| `com.e1c.edt.ai.context_1.0.7...jar` | 479 КБ | Сбор контекста 1C:EDT (объекты метаданных, связанные модули/функции, AST/Xtext-узлы, позиция курсора, локальный и глобальный контекст) |
| `com.e1c.edt.ai.ui_1.0.7...jar` | 263 КБ | Интеграция с редактором и UI Eclipse (`DefaultSettings`, `plugin.xml`, иконки, обработчики команд и инлайн-подсказок) |
| `com.e1c.edt.ai.ui.common_1.0.7...jar` | 1.36 МБ | Общие UI-компоненты, **клиентские MCP-инструменты** (`com.e1c.edt.ai.tools.*`, 163 класса) и **движок навыков** (`com.e1c.edt.ai.skills.*` + встроенные `skills/*/SKILL.md`) |
| `com.e1c.edt.ai.cli_1.0.7...jar` | 36 КБ | Поддержка CLI-команд EDT для AI |

```mermaid
flowchart LR
  UI["com.e1c.edt.ai.ui + ui.common\n(Чат, Inline-подсказки, Настройки)"]
  Skills["com.e1c.edt.ai.skills\n(SKILL.md + шаблоны)"]
  Tools["com.e1c.edt.ai.tools\n(Клиентские MCP-инструменты:\nRead/Edit/Write/JGit/JShell/Markers)"]
  Ctx["com.e1c.edt.ai.context\n(Метаданные EDT, Xtext, курсор)"]
  Core["com.e1c.edt.ai\n(SessionService, CodeAssistant,\nConversations, Tools, GlobalContextService)"]
  Backend["https://code.1c.ai/\n(api/v1, chat_api/v1, tools_api/v1)"]

  UI --> Core
  UI --> Skills
  Skills --> Tools
  Core --> Tools
  Core --> Ctx
  Core -- "HTTPS + JSON / GZIP / Stream" --> Backend
```

---

## 2. Базовые URL, авторизация и общие заголовки

- **Базовый URL по умолчанию** (`com.e1c.edt.ai.ui.DefaultSettings`): `https://code.1c.ai/`
- **URL обновлений плагина**: `https://code.1c.ai/plugin/` (feature group: `com.e1c.edt.ai.feature.feature.group`)
- **HTTP-клиент**: стандартный `java.net.http.HttpClient` (`HttpClientBuilder`).

Каждый запрос формируется через `com.e1c.edt.ai.assistent.RequestBuilder.create(String url)` и несёт стандартный набор заголовков:

| Заголовок | Источник / Значение |
| --- | --- |
| `Accept` | `application/json` |
| `Content-Type` | `application/json` |
| `Authorization` | Токен из `RequestTokenOverride` или `ISettings` (передаётся в заголовке `Authorization`) |
| `Unique-Id` | Идентификатор клиента (`ISettings.getClientUniqueId()`, задействует `HardwareIdProvider`) |
| `plugin_version` | Версия OSGi-бандла плагина (`1.0.7.v202609241153`) |
| `EDT_version` | Версия платформы 1C:EDT (`IVersionProvider.getPlatformVersion()`) |
| `Session-Id` | Добавляется в запросах к API после получения сессии (`api/v1/create_session`) |
| `Content-Encoding` | `gzip` — используется в `api/v1/complete`, `api/v1/context/update`, `tools_api/v1/invoke` |
| `X-Free-Physical-Memory-Size` | Свободная физическая память хоста — передаётся в `api/v1/complete` и `api/v1/context/update` |
| `Instance-Type` | Используется при создании сессии (`SessionService`) |

---

## 3. Карта API-эндпоинтов

> [!IMPORTANT]
> Официальный плагин для 1C:EDT использует **внутренний плагинный API** (`api/v1/*`, `chat_api/v1/*`, `tools_api/v1/*`), а **не** публичный `public/v1/*`, описанный на `code.1c.ai/public-api/`.

### 3.1. Сессии и диагностика
| Эндпоинт | Класс | Назначение |
| --- | --- | --- |
| `api/v1/health` | `HealthCheckDiagnosticTest` | Проверка доступности сервиса |
| `api/v1/create_session` | `SessionService` | Создание сессии (глобальной или для конкретного проекта EDT). Возвращает `session_id` и серверные `user_parameters` (`Parameters`) |

**Механизм `SessionCall` (отказоустойчивость)**:
- Все вызовы к `complete`, `context/update`, `tools_api/v1/*` идут через `SessionCall`.
- Поддерживается до **`MAX_RETRY_ATTEMPTS = 3`** повторов с базовой задержкой **`INITIAL_RETRY_DELAY_SECONDS = 5`** сек.
- При отсутствии `session_id` или неожиданном HTTP-статусе сессия пересоздаётся автоматически.

**Тело `SessionRequest`**:
- `service_parameters` (`Parameters`) — гиперпараметры и лимиты контекста (`prefix_length`, `suffix_length`, `form_length`, `meta_length`, `local_functions_length`, `external_functions_length`, `global_meta_length`, `clipboard_length`, `max_new_tokens`, `temperature`, `top_p`, `top_k`, `token_healing`, `url`, `chat_url`, `update_url`, `global_context`, `instance_type`, `extra_tools` и др.).
- `user_parameters` (`UserParameters`)
- `system_info` (`SystemInfo`) — сведения об ОС/JVM/памяти.
- `project_parameters` (`ProjectParameters`) — UUID и параметры проекта 1C:EDT.
- `workspace_parameters` (`WorkspaceParameters`) — UUID рабочего пространства.

---

### 3.2. Inline-автодополнение кода и синхронизация глобального контекста
| Эндпоинт | Класс | Сжатие | Назначение |
| --- | --- | --- | --- |
| `api/v1/complete` | `CodeAssistant` | `gzip` | Потоковая генерация inline-подсказки по `CompletionRequest` (`local_context`) |
| `api/v1/context/update` | `GlobalContextService` | `gzip` | Инкрементальная синхронизация глобального контекста проекта |

**Как устроен `LocalContext` в `api/v1/complete`**:
- `prefix`, `suffix`, `path`, `offset`, `forced`
- `clipboard` (`ClipboardInfo`), `content_assist` (boolean)
- `script_language`, `programing_language`
- `cursor_object`, `current_method`, `cursor_areas`, `cursor_environments`
- `related_objects`, `related_functions` (списки `IContextEntity`)
- `proposals` (подсказки контент-ассиста EDT)

**Контентно-адресуемая синхронизация контекста (`unk_keys` / `unk_vals` / `used_keys`)**:
- В ответе `Completion` (и `GlobalContextUpdateResponse`) сервер возвращает:
  - `unk_keys` — ключи сущностей, которых нет в кэше сервера;
  - `unk_vals` — неизвестные значения по хешу;
  - `used_keys` — ключи, использованные моделью.
- Клиент (`GlobalContextService`) отправляет недостающие фрагменты через `api/v1/context/update` (`path`, `field`, `hash`, `value`) в сжатом `gzip`-виде — это экономит трафик и позволяет серверу кэшировать метаданные конфигурации 1С.

---

### 3.3. Чат и агентский цикл (`chat_api/v1`)
| Эндпоинт | Класс | Назначение |
| --- | --- | --- |
| `chat_api/v1/conversations` | `Conversations` | Создание нового диалога (`ConversationRequest`: `skill_name`, `ui_language`, `programming_language`, `script_language`, `is_chat`) → возвращает `{ "uuid": "..." }` |
| `chat_api/v1/conversations/{uuid}/messages` | `Conversations` | Отправка сообщения (`ConversationAskRequest`: `parent_uuid`, `role`, `content`) и получение потокового ответа (`ConversationAskResponse`: `uuid`, `role`, `parent_uuid`, `content`, `content_delta`, `finished`) |

**Протокол вызова инструментов (Tool Calling) в чате**:
- В `ConversationRequestContent` клиент передаёт `content` и список определений клиентских инструментов `tools` (`List<ToolDefinition>`).
- В потоковом ответе поддерживаются **два формата tool calls**:
  1. Структурированные `tool_calls` в `AssistantMessageContentDelta` (`ChoiceDeltaToolCall`).
  2. XML-теги в текстовом потоке (парсятся регулярными выражениями в `Conversations`):
     ```xml
     <invoke name="tool_name">
       <parameter name="param">value</parameter>
     </invoke>
     ```
     (также обрабатывается спецмаркер `]<]minimax[>[`).
- Результаты выполнения клиентских инструментов отправляются обратно в тот же диалог с `role: "tool"` и `ToolMessageContent` (`tool_call_id`, `status` — например `ok` / `accepted`, `content`).
- В `Conversations` реализован агентский цикл (`MAX_TOOL_ROUNDS = Integer.MAX_VALUE`, с возможностью ограничения через `ConversationAskRequest.maxToolRounds`).

---

### 3.4. Инструменты/действия и телеметрия (`tools_api/v1`, `api/v1/feedbacks`)
| Эндпоинт | Класс | Назначение |
| --- | --- | --- |
| `tools_api/v1/invoke` | `Tools` | Вызов серверного инструмента (`tool_name`, `ui_language`, `programming_language`, `script_language`, `tool_content`), `gzip`, потоковый ответ (`ToolInvokeResponse`) |
| `tools_api/v1/feedbacks/final_text` | `Tools` | Отправка итогового принятого/отредактированного текста после `tools_api/v1/invoke` |
| `api/v1/feedbacks/accepted_code` | `FeedbackService` | Телеметрия принятия inline-подсказки (`AcceptedCodeFeedback`) |
| `api/v1/feedbacks/final_code` | `FeedbackService` | Телеметрия финального кода после редактирования (`FinalCodeFeedback`) |
| `api/v1/feedbacks/issue` | `FeedbackService` | Отправка жалобы/проблемы (`IssueFeedback`) |

---

## 4. Клиентские MCP-инструменты и встроенные навыки (`com.e1c.edt.ai.ui.common`)

Внутри `com.e1c.edt.ai.ui.common` реализована полноценная клиентская агентская инфраструктура:

### Клиентские инструменты (`com.e1c.edt.ai.tools.*`)
- **Файлы и поиск**: `ReadMcpTool`, `WriteMcpTool`, `EditMcpTool` (с каскадом стратегий замены: `SimpleReplacer`, `LineTrimmedReplacer`, `BlockAnchorReplacer`, `WhitespaceNormalizedReplacer`, `IndentationFlexibleReplacer`, `EscapeNormalizedReplacer`, `ContextAwareReplacer`, `MultiOccurrenceReplacer` и откатом `EditRollback`), `DeleteMcpTool`, `GlobMcpTool`, `SearchTextMcpTool`.
- **Проекты и маркеры EDT**: `GetProjectsMcpTool`, `GetMarkersMcpTool`, `SetMarkersMcpTool`, `DeleteMarkersMcpTool`, `GetVisualContextMcpTool`, `NavigationHistoryMcpTool`, `LocalChangesMcpTool`, `LocalHistoryMcpTool`.
- **Команды и выполнение**: `GetCommandCategoriesMcpTool`, `GetCommandsMcpTool`, `ExecuteMcpTool`, `JShellSessionMcpTool` (встроенный JShell-исполнитель с рефлексией и валидацией ограниченных типов `RestrictedTypesValidator`).
- **Git (JGit)**: `JGitMcpTool` с набором команд (`add`, `apply`, `blame`, `branch`, `checkout`, `cherry-pick`, `clean`, `clone`, `commit`, `config`, `describe`, `diff`, `fetch`, `grep`, `init`, `log`, `ls-files`, `ls-remote` и др.).
- **SVG**: `SvgMcpTool` с санитайзером (`SvgSanitizer`).

### Встроенные навыки (`skills/*/SKILL.md`)
Плагин поставляется со встроенным движком навыков (`SkillRegistry`, `SkillMdParser`, `SkillTemplateRenderer`, `ToolDirectiveExecutor`) и 18 преднастроенными `SKILL.md`:
- **Анализ и исправление**: `background-code-analysis`, `explain-build-error`, `explain-console-output`, `explain-debug-stack-frame`, `explain-marker`, `explain-object`, `triage-problems`, `quick-fix-ai-marker`, `quick-fix-configuration-problem`, `quick-fix-problem`.
- **Git-сценарии**: `git-commit`, `git-commit-message-audit`, `git-commit-message-check`, `git-blame-explain`, `git-impact-analysis`, `git-review`, `git-secrets-scan`.
- **Работа с текстом**: `text-correct-errors`, `text-expand`, `text-improve-style`, `text-in-other-words`, `text-suggest`.
