<div align="center">

<img src="media/logo.png" width="96" height="96" alt="1С:Кент (1C:Mate)" />

# 1С:Кент (1C:Mate) для Visual Studio Code

**AI-помощник для разработки на языке 1С (`BSL` / `OneScript`) в Visual Studio Code с поддержкой API [`code.1c.ai`](https://code.1c.ai/).**

[![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.90.0-007ACC?logo=visualstudiocode&logoColor=white)](https://code.visualstudio.com/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Tests](https://img.shields.io/badge/Vitest-52%20passed-6E9F18?logo=vitest&logoColor=white)](#скрипты-разработки)
[![API](https://img.shields.io/badge/API-code.1c.ai-F4C542)](https://code.1c.ai/public-api/)
[![License](https://img.shields.io/badge/License-MIT-green.svg)](#лицензия)

</div>

---

**1С:Кент (`1C:Mate`)** — независимое расширение для **Visual Studio Code**, переносящее привычные сценарии AI-разработки 1С в лёгкий и стабильный редактор без зависимости от JVM EDT: общая история диалогов с веб-чатом и 1C:EDT, потоковый агентский чат с режимами **Исполнение / Планирование**, 19 клиентских инструментов (включая метаданные 1С `.mdo`/XML, Git, локальную историю и AI-маркеры), движок встроенных и проектных навыков **`SKILL.md`** (18 готовых сценариев), точечные правки с каскадным поиском и откатом, фоновое AI-ревью, контекстное inline-автодополнение и мониторинг лимитов в реальном времени.

## ✨ Основные возможности

### 💬 Боковая панель чата (Activity Bar)
- **Общая история диалогов с 1C:EDT и `code.1c.ai/chat`:** полноэкранный список диалогов (кнопка `← Назад`), группировка по периодам (**Закреплённые**, **Сегодня**, **Вчера**, **Последние 7 дней**, **Ранее**), поддержка папок EDT, вкладка **Архив**, поиск, переименование, удаление и автогенерация заголовков (`POST /title`).
- **Потоковый вывод (SSE) и анимация активности:** живая индикация этапов («Думает…», «Размышляет…», «Готовит ответ…», «Выполняется инструмент…»), сворачиваемый блок **«Размышления»** (`reasoning_content`), автоматическое дописывание оборванных промежуточных ответов (`AutoContinuePolicy`), серверная перегенерация **↻ Заново**, оценки **👍 / 👎** и отмена (`AbortSignal`).
- **Режимы работы и подтверждения действий:**
  - Переключатель **`ИСПОЛНЕНИЕ` / `ПЛАНИРОВАНИЕ`** (`Shift+Tab`) — в режиме планирования разрешено только чтение.
  - Селектор **`Действия:`** (`mate1c.toolApprovalMode`): *Спрашивать всегда*, *Спрашивать при изменении*, *Не спрашивать (Авто)*, *Разрешать только чтение* + кнопка **«Не спрашивать в этом диалоге»** в карточке подтверждения.
- **Иерархические правила `WORKMATE.md`:** автоподключение глобальных (`~/.mate/WORKMATE.md`) и проектных (`WORKMATE.md`, `.mate/WORKMATE.md`) правил в начало диалога + кнопка **`WORKMATE`** в шапке чата.
- **Кликабельные ссылки и интерактивные карточки правок:** пути вида `src/.../Module.bsl:42` в ответах открывают файл на нужной строке; на карточках правок (`edit_file`, `write_file`, `delete_file`, `1c_edit_metadata`) доступны кнопки **Открыть**, **Diff** и **Откатить**.
- **Slash-команды `/` и контекст:** ввод `/` или кнопка `/ Навык` запускает любой из 18 встроенных или проектных `SKILL.md` прямо из чата; прикрепление контекста через `+ Файл`, `+ Выделение`, `+ Ошибки`, `@ Файл`, а также из контекстного меню **Explorer** и редактора.
- **Контроль контекста и блоки кода:** индикатор заполненности (`token_count / max_context_length`), сжатие контекста, кнопки **Копировать**, **Вставить** и **Diff** на блоках кода.

### ✏️ Безопасные точечные правки и откат
- **Каскадный поиск фрагментов (`edit_file`):** 8 стратегий сопоставления (`simple` → `indentation_flexible` с автовыравниванием отступов → `line_trimmed` → `whitespace_normalized` → `escape_normalized` → `trimmed_boundary` → `block_anchor` → `context_aware`) с сохранением **UTF-8 BOM** и **CRLF/LF** (критично для `.bsl`), защитой от неоднозначных замен и предпросмотром в `vscode.diff`.
- **Контроль конфликтов (`FileModificationTracker`):** проверяет SHA-256 файла перед записью и не перезаписывает изменения, внесённые извне после `read_file`.
- **Откат AI-правок (`EditRollbackStack`):** LIFO-стек до 50 операций (`edit` / `create` / `delete`) — команда **`1С:Кент: Откатить последнюю AI-правку`** восстанавливает файл в один клик.
- **Защита путей (`mate1c.readOnlyPaths`):** glob-шаблоны и каталоги, защищённые от записи, редактирования и удаления агентом (например, модули БСП и сторонние библиотеки).

### 📚 Движок навыков `SKILL.md` (18 встроенных + проектные)
Поддерживает формат `SKILL.md` с YAML-метаданными (`allowed-tools`, `completion-marker: "#END#"`, `reject-tool-like-json`), подстановкой переменных `${...}` и препроцессингом read-only директив `!tool('...')` до отправки промпта модели.

- **Запуск любого навыка:** `Ctrl+Shift+P` → **`1С:Кент: Запустить навык (SKILL.md)...`**
- **Свои навыки проекта:** положите `SKILL.md` в `.mate/skills/<имя>/SKILL.md` (с опциональными `tools/*.json`) — проектные навыки автоматически подхватываются и могут переопределять встроенные.

<details>
<summary><b>Полный список 18 встроенных навыков</b></summary>

| Категория | Навыки |
| --- | --- |
| **Git и Source Control** | `git-commit` *(кнопка ✨ в заголовке SCM — вставляет текст прямо в поле коммита)*, `git-review` *(кнопка в SCM)*, `git-secrets-scan`, `git-impact-analysis`, `git-blame-explain`, `git-commit-message-check` |
| **Фоновый анализ и Quick Fix** | `background-code-analysis`, `triage-problems`, `explain-marker`, `quick-fix-problem`, `quick-fix-ai-marker`, `explain-object` |
| **Отладка и логи** | `explain-console-output`, `explain-debug-stack-frame` *(читает стек и переменные активного отладчика VS Code через DAP)* |
| **Работа с текстом и комментариями** | `text-correct-errors`, `text-improve-style`, `text-in-other-words`, `text-expand` |

</details>

### 🧬 Понимание 1С и валидируемые правки метаданных (без EDT)
- **Поддержка форматов:** **1C:EDT (`.mdo`)**, **Конфигуратор (XML-выгрузка)** и **OneScript (`packagedef`)**.
- **Структурный анализ метаданных (`1c_get_object`, `1c_find`):** разбор реквизитов и типов, табличных частей, измерений/ресурсов регистров, значений перечислений, флагов общих модулей, форм, макетов и путей к `.bsl`-модулям (поддерживаются русские и английские алиасы: `Справочник.Номенклатура`, `Documents.ЗаказПокупателя` и др.).
- **Валидируемые мутации (`1c_edit_metadata`):** добавление реквизитов (`add_attribute`), табличных частей (`add_tabular_section`, `add_tabular_section_attribute`), значений перечислений (`add_enum_value`), полей регистров (`add_register_field`) и модулей (`add_module`) с генерацией UUID, проверкой дубликатов, контролем баланса XML, предпросмотром в `vscode.diff` и откатом.

### 🔎 Фоновый AI-анализ и AI-маркеры в «Проблемах»
- Сессионная локальная история файлов (`local_history`, `local_changes`) работает даже в проектах **без Git**.
- Команда **`1С:Кент: Проверить последние изменения (AI-маркеры)`** (или автозапуск при сохранении через `mate1c.backgroundReview.mode: "onSave"`) анализирует **только diff последних изменений** и выставляет замечания в панель **Problems** (`1С:Кент AI`).
- На каждом AI-маркере и диагностике BSL LS доступны быстрые действия (`Ctrl+.`): **Применить AI-исправление**, **Объяснить проблему**, **Исправить проблему**, **Снять AI-маркер**.

### 🛠️ Редакторские команды, Code Actions и контекстное Inline-автодополнение
- **Команды в контекстном меню (`1С:Кент`), Command Palette и `Ctrl+.`:** генерация кода по описанию/комментарию, документирующий комментарий по стандартам 1С, код-ревью, объяснение кода, рефакторинг по инструкции (`Ctrl+Shift+I`), Git Blame, обработка выделенного текста.
- **Ghost Text (`Alt+\`):** перед запросом локально анализирует текущий метод BSL, директиву компиляции (`&НаСервере`, `&НаКлиенте` и др.) и метаданные упомянутых объектов 1С вокруг курсора. По умолчанию работает в режиме `manual` для экономии 5-часового лимита.
- **Мониторинг бюджета в Status Bar:** отображает использование 5-часового и недельного лимитов (`GET /public/v1/budget`) с временем сброса во всплывающей подсказке.

---

## 🤖 Агентские инструменты (19 клиентских + серверные MCP)

| Категория | Инструменты | Режим доступа |
| --- | --- | --- |
| **Файлы и поиск** | `read_file` *(до 2000 строк)*, `list_files`, `glob_files`, `search_text` | Read-only |
| **Редактирование** | `edit_file`, `write_file`, `delete_file`, `propose_edit` | По режиму `Действия:` (`vscode.diff` / авто + откат) |
| **Метаданные 1С** | `get_1c_metadata`, `1c_get_object`, `1c_find` | Read-only |
| **Мутации 1С** | `1c_edit_metadata` *(EDT `.mdo` и Конфигуратор `.xml`)* | По режиму `Действия:` (`vscode.diff` / авто + откат) |
| **Git** | `git` *(через `execFile` без shell, белый список команд, блокировка опасных флагов)* | Read-only / Write по режиму `Действия:` |
| **История и маркеры** | `local_history`, `local_changes`, `get_diagnostics`, `get_markers`, `set_markers`, `delete_markers` | Read-only / маркеры Problems |
| **Контекст VS Code** | `get_visual_context`, `navigation_history` | Read-only |
| **Серверные MCP** | Инструменты `code.1c.ai` | По режиму `Действия:` |

---

## 🚀 Установка и запуск

### Требования
- **VS Code** версии `1.90.0` или выше
- **Node.js** `20+` (только для сборки из исходников)
- **Git** в `PATH` (опционально — для Git-инструментов и навыков)
- Личный **API-ключ** из раздела «Ключи доступа» на [code.1c.ai](https://code.1c.ai)

### Вариант 1. Установка готового `.vsix`
```bash
code --install-extension 1c-mate-0.3.0.vsix
```
Или в VS Code: `Ctrl+Shift+P` → **`Extensions: Install from VSIX...`** → выберите `1c-mate-0.3.0.vsix`.

### Вариант 2. Сборка из исходников
```bash
npm install
npm run package
```
Для отладки расширения откройте репозиторий в VS Code, выполните `npm run build` и нажмите **`F5`**.

### Настройка API-ключа
1. Нажмите `Ctrl+Shift+P` → **`1С:Кент: Задать API-ключ`** (или кнопку на стартовом экране панели чата).
2. Вставьте ключ с `code.1c.ai` — он проверяется через `GET /public/v1/budget` и хранится локально в **`vscode.SecretStorage`**.

---

## ⌨️ Горячие клавиши и ключевые команды

| Комбинация / Место | Команда |
| --- | --- |
| `Shift+Tab` в поле ввода чата | Переключить режим работы `ИСПОЛНЕНИЕ` / `ПЛАНИРОВАНИЕ` |
| `Alt+\` | Предложить inline-автодополнение кода |
| `Ctrl+Shift+I` (`Cmd+Shift+I`) | Изменить / исправить код по инструкции (`.bsl` / `.os`) |
| `Ctrl+.` на диагностике / AI-маркере | Quick Fix / Применить AI-исправление / Объяснить проблему |
| Заголовок Source Control (`✨` / `☑`) | Сгенерировать сообщение коммита / Провести ревью изменений |
| `Ctrl+Shift+P` → `1С:Кент: ...` | Запуск навыков `SKILL.md`, откат правки, Triage проблем, обзор объекта 1С, разбор консоли и стека отладчика |

---

## ⚙️ Настройки расширения (`mate1c.*`)

| Параметр | По умолчанию | Описание |
| --- | --- | --- |
| `mate1c.apiBaseUrl` | `https://code.1c.ai` | Базовый URL API |
| `mate1c.apiMode` | `auto` | Источник диалогов: `auto` (EDT/web + Public API), `chat_api`, `public_v1` |
| `mate1c.toolApprovalMode` | `changes` | Режим действий: `confirm`, `changes`, `auto`, `readonly` |
| `mate1c.uiLanguage` | `ru` | Язык ответов ассистента (`ru` \| `en`) |
| `mate1c.scriptLanguage` | `ru` | Язык кода и комментариев 1С (`ru` \| `en`) |
| `mate1c.programmingLanguage` | `1c` | Основной язык программирования для новых диалогов |
| `mate1c.enableTools` | `true` | Разрешить вызов клиентских агентских инструментов |
| `mate1c.readOnlyPaths` | `[]` | Относительные пути и glob-шаблоны, защищённые от записи агентом |
| `mate1c.backgroundReview.mode` | `manual` | Режим фонового AI-анализа изменений: `manual`, `onSave` или `disabled` |
| `mate1c.chat.maxAutoContinues` | `2` | Максимум автопродолжений ответа (`AutoContinuePolicy`, `0` — отключить) |
| `mate1c.inlineCompletion.mode` | `manual` | Режим ghost text: `manual` (`Alt+\`), `auto` или `disabled` |
| `mate1c.inlineCompletion.debounceMs` | `600` | Пауза (мс) перед автозапросом в режиме `auto` |
| `mate1c.budgetRefreshMinutes` | `5` | Интервал (мин) обновления статуса лимитов в Status Bar |

---

## 🏗️ Архитектура проекта

```text
├── src/
│   ├── extension.ts               # Точка входа: активация, регистрация команд, инструментов и провайдеров
│   ├── config.ts                  # Типизированные настройки mate1c.*
│   ├── api/                       # Типы, HTTP-клиент (/chat_api/v1 + /public/v1) и SSE-парсер
│   ├── auth/                      # TokenManager (vscode.SecretStorage)
│   ├── chat/                      # ChatController, протокол Webview, правила WORKMATE.md и WebviewViewProvider
│   ├── skills/                    # Парсер SKILL.md, !tool()-рендерер, SkillRegistry, SkillRunner, SkillCommands
│   ├── analysis/                  # AiMarkersManager (DiagnosticCollection) и BackgroundReviewService
│   ├── context/                   # Парсер и мутатор метаданных 1С (.mdo/XML), BSL-анализатор, контекст редактора
│   ├── tools/                     # Реестр инструментов, ContentReplacer, FileTracker/Rollback, Git, 1C, History, IDE
│   ├── editor/                    # Редакторские команды, CodeActionProvider, DiffPreview, InlineCompletion
│   └── status/                    # Индикатор бюджета в Status Bar
├── media/
│   ├── logo.png / icon.svg        # Иконки расширения и Activity Bar
│   └── skills/                    # 18 встроенных навыков SKILL.md и препроцессорных tools/*.json
├── webview/                       # UI боковой панели чата, безопасный Markdown-рендерер, стили VS Code
├── test/                          # 52 юнит-теста (Vitest)
└── esbuild.mjs                    # Бандлинг extension host (Node/CJS) и webview (Browser/IIFE)
```

---

## 🧪 Скрипты разработки

| Команда | Назначение |
| --- | --- |
| `npm run typecheck` | Проверка типов TypeScript (`tsc --noEmit`) |
| `npm test` | Запуск всех 52 юнит-тестов (Vitest) |
| `npm run build` | Сборка `dist/extension.js` и `dist/webview.js` |
| `npm run watch` | Сборка в режиме отслеживания изменений |
| `npm run package` | Сборка и упаковка в `.vsix` |

---

## Лицензия

Проект распространяется под лицензией **MIT**. **1С:Кент (1C:Mate)** является независимым open-source расширением для VS Code и не аффилировано с фирмой «1С». Все торговые марки принадлежат их правообладателям.
