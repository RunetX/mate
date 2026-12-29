[← Быстрый старт](../README.md)

# Установка и сборка Кента

## Главное правило разработки чата

Кент должен полностью воспроизводить взаимодействие 1С:Напарника в EDT с моделью через чат talks. При изменениях сверяйте весь цикл от открытия сессии до возврата результатов инструментов и следующего ответа модели. Критерии проверки указаны в [AGENTS.md](https://github.com/RunetX/mate/blob/main/AGENTS.md) в корне репозитория.

## Выбрать пакет

Для установки готового VSIX нужен VS Code 1.90 или новее. Git в `PATH` понадобится только для работы с репозиторием и Git-инструментами.

| Пакет | Когда выбрать |
| --- | --- |
| `kent-win32-x64-0.11.5.vsix` | Windows x64. В пакет входит [Развертка](https://github.com/RunetX/cf-unwrapper) для локальной работы с CF, CFE и EPF |
| `kent-0.11.5.vsix` | Универсальный пакет. Для чата достаточно API-ключа. Развертку можно подключить отдельно |

В VS Code нажмите `Ctrl+Shift+P` → **Extensions: Install from VSIX...** и выберите файл. Для установки из терминала перейдите в каталог с пакетом и выполните команду для своей версии.

```bash
code --install-extension kent-win32-x64-0.11.5.vsix
```

Для универсального пакета замените имя файла на `kent-0.11.5.vsix`. Чтобы подключить [Развертку](unwrapper.md), укажите в пользовательской настройке `mate1c.cfUnwrapperPath` абсолютный путь к исполняемому файлу `cf-unwrapper` для своей системы. Кент игнорирует путь из настроек проекта.

После установки выполните **Кент: Открыть чат** из палитры команд. При обновлении сохраняются идентификатор `SemenTian.1c-mate`, настройки `mate1c.*` и доступ к прежнему API-ключу.

## Собрать из исходников

Установите Node.js 20+ и npm. Выполняйте команды из корня [репозитория Кента](https://github.com/RunetX/mate). Готовые пакеты появятся в `builds/`.

### Универсальный пакет

```sh
npm ci
npm run package
```

### Windows x64 с Разверткой

Дополнительно понадобятся Rust stable для Windows x64, компилятор C и локальная копия [репозитория Развертки](https://github.com/RunetX/cf-unwrapper) с командами `db-status`, `db-export`, `db-import`, `db-verify`, `db-extensions` и `db-recover` (JSON API 1). Путь ниже замените на свой.

```powershell
npm ci
npm run package:win32-x64 -- "..\cf-unwrapper"
npm test
.\test\verify-vsix.ps1 -Vsix .\builds\kent-win32-x64-0.11.5.vsix
```

Сборка вызывает Cargo с `--locked` и помещает VSIX в `builds/`. Проверка в PowerShell 7.4+ запускает VS Code с временным профилем. Для отладки откройте репозиторий Кента в VS Code и нажмите **`F5`**.

Для отдельного интеграционного теста после сборки выполните `.\test\verify-infobase.ps1 -Version 8.3.27.2342`. Сценарий поддерживает также 8.3.24.1819 и 8.5.1.1529. Нужен установленный Конфигуратор выбранной версии. Тест создаёт новую одноразовую базу в `builds/lab/test-*`, по очереди проверяет запись и чтение двумя движками и оставляет результаты там же. Существующую базу передать этому сценарию нельзя.

Добавьте `-Launch` к `./test/verify-infobase.ps1`, чтобы также проверить старт 1С:Предприятия после обновления. Тест запускает клиент на созданной им временной базе и закрывает только свой процесс. Загрузка прикладного интерфейса и авторизация не проверяются.

## Команды разработки

| Команда | Назначение |
| --- | --- |
| `npm run typecheck` | Проверка типов TypeScript (`tsc --noEmit`) |
| `npm test` | Запуск тестов Vitest, включая проверку CLI при наличии бинарника |
| `npm run build` | Сборка `dist/extension.js` и `dist/webview.js` |
| `npm run watch` | Сборка в режиме отслеживания изменений |
| `npm run package` | Универсальный VSIX для внешней утилиты |
| `npm run package:win32-x64 -- <путь к cf-unwrapper>` | VSIX для Windows x64 с Разверткой и текстами лицензий |

## Устройство проекта

```text
├── src/
│   ├── extension.ts               # Точка входа: активация, регистрация команд, инструментов и провайдеров
│   ├── project/                   # Привязки, состояние проекта, провайдеры базы, сверка и команды
│   ├── config.ts                  # Типизированные настройки mate1c.*
│   ├── api/                       # ModelRouter, история проекта, Напарник, Chat Completions и разбор SSE
│   ├── auth/                      # Профили, выбор модели в рабочей области и ключи в SecretStorage
│   ├── chat/                      # ChatController, протокол Webview, правила WORKMATE.md и WebviewViewProvider
│   ├── skills/                    # Парсер SKILL.md, !tool()-рендерер, SkillRegistry, SkillRunner, SkillCommands
│   ├── analysis/                  # AiMarkersManager (DiagnosticCollection) и BackgroundReviewService
│   ├── context/                   # Парсер и мутатор метаданных 1С (.mdo/XML), BSL-анализатор, контекст редактора
│   ├── unwrapper/                 # Запуск cf-unwrapper, команды Проводника и просмотр модулей
│   ├── tools/                     # Реестр инструментов, ContentReplacer, FileTracker/Rollback, Git, 1C, History, IDE
│   ├── editor/                    # Редакторские команды, CodeActionProvider, DiffPreview, InlineCompletion
│   └── status/                    # Индикатор бюджета в Status Bar
├── media/
│   ├── logo.png / icon.svg        # Иконки расширения и Activity Bar
│   └── skills/                    # 19 встроенных навыков SKILL.md и препроцессорных tools/*.json
├── webview/                       # UI боковой панели чата, безопасный Markdown-рендерер, стили VS Code
├── test/                          # Тесты Vitest и проверка в VS Code
└── esbuild.mjs                    # Бандлинг extension host (Node/CJS) и webview (Browser/IIFE)
```

## Лицензия

**Кент** — независимое расширение для VS Code под лицензией **MIT**. Проект не связан с фирмой «1С». Все торговые марки принадлежат их правообладателям.

Исходный код [Развертки](https://github.com/RunetX/cf-unwrapper) распространяется под MIT. В пакете Windows x64 тексты лицензий и SHA-256 утилиты находятся в `dist/bin/win32-x64/NOTICES.txt`. Происхождение встроенных ресурсов описано в [аудите Развертки](https://github.com/RunetX/cf-unwrapper/blob/main/docs/extraction-audit.md).
