# Сравнение Кента с Напарником 1.1.1

Отчёт создаёт команда `npm run report:edt -- --write`. Плагин 1.1.1.v202612241433, сборки index.43aaebaf.js и chat-page.b85296a9.js. [Условия и ограничения](edt-chat-verification.md).

Локальные тесты прошли. Все известные пропуски HTTP входят в подсчёт.

## HTTP на границе fetchImpl

В парах чисел первым указан оригинал, вторым Кент. Пропущенный или лишний запрос даёт одно отличие. Для сопоставленных запросов считаются отличия полей, включая порядок элементов. Проверяются заголовки приложения, адрес, метод и JSON после сериализации.

| Сценарий | Запуск | Отличия запуска | Диалог | Отличия диалога | Из них в каталоге |
| --- | --- | --- | --- | --- | --- |
| empty | 7 / 2 | 5 | 8 / 8 | 0 | 0 |
| project | 10 / 4 | 6 | 9 / 9 | 0 | 0 |
| empty-defaults | 7 / 2 | 5 | 8 / 8 | 0 | 0 |
| project-defaults | 10 / 4 | 6 | 9 / 9 | 0 | 0 |
| retry | 7 / 2 | 5 | 5 / 5 | 0 | 0 |
| branch | 10 / 4 | 6 | 9 / 8 | 1 | 0 |

По всем вариантам с повторами найдено различий при запуске — 33, во время диалога — 1.

Пропущенные запросы без повторов по сценариям

- GET /api/v1/info
- GET /chat_api/v1/conversations/?limit=101&offset=0&ui_language=russian
- GET /chat_api/v1/conversations/workspaces?ui_language=russian
- GET /chat_api/v1/year-review/status?year=2026
- GET /chat_api/v1/conversations/folders
- POST /chat_api/v1/subagents (pending)
- POST /chat_api/v1/subagents (list_children)

## Выполнение инструментов

Прямых сравнений с Java — 85. Охвачено имён из каталога — 15 из 48. В столбце ошибок указано число входов с ожидаемым статусом error. Остальные столбцы после него показывают расхождения.

| Инструмент | Проверки | Ошибки EDT | JSON или текст | plain_content | Markdown | Статус | Прочие поля |
| --- | --- | --- | --- | --- | --- | --- | --- |
| GetProjects | 2 | 0 | 0 | 0 | 0 | 0 | 0 |
| GetVisualContext | 3 | 0 | 0 | 0 | 0 | 0 | 0 |
| NavigationHistory | 5 | 1 | 0 | 0 | 0 | 0 | 0 |
| SearchText | 13 | 3 | 0 | 0 | 0 | 0 | 0 |
| Glob | 11 | 3 | 0 | 0 | 0 | 0 | 0 |
| GetCommandCategories | 1 | 0 | 0 | 0 | 0 | 0 | 0 |
| GetCommands | 4 | 0 | 0 | 0 | 0 | 0 | 0 |
| GetMarkers | 4 | 1 | 0 | 0 | 0 | 0 | 0 |
| GetProfilingHistory | 2 | 2 | 0 | 0 | 0 | 0 | 0 |
| Read | 6 | 2 | 0 | 0 | 0 | 0 | 0 |
| LocalHistory | 6 | 2 | 0 | 0 | 0 | 0 | 0 |
| LocalChanges | 7 | 4 | 0 | 0 | 0 | 0 | 0 |
| JGit | 12 | 2 | 0 | 0 | 0 | 0 | 0 |
| ZipList | 5 | 2 | 0 | 0 | 0 | 0 | 0 |
| ZipRead | 4 | 3 | 0 | 0 | 0 | 0 | 0 |

| Группа | Результаты в POST | Различия вызовов и подтверждений | Различия HTTP |
| --- | --- | --- | --- |
| empty | 5 | 0 | 0 |
| ide | 18 | 0 | 0 |
| file | 42 | 0 | 0 |
| zip | 9 | 0 | 0 |
| git | 11 | 0 | 0 |

Для каждой группы сравнивается один POST с результатами. Для неизвестной команды JGit отдельно сравниваются ошибка Java и отказ веб-клиента до исполнения. Пустая команда подтверждается только на стенде.

Без прямого сравнения обработчика с Java в этой серии остаются GetCallHierarchy, JShellManual, ZipExtract, 1c_debug, ZipCreate, ImportProjects, Delete, 1C_GetObject, JShellSession, Skills, 1C_EditMetadata, SetMarkers, Write, JShell, Edit, Svg, Execute, 1C_Find, DeleteMarkers, Fetch, AskUser, MetaDataEdit, FormEdit, PlanExit, EnterPlanMode, NoCall, EditPlanFile, WritePlanFile, DeletePlanFile, ReadPlanFile, Skill, Code, ValidateQuery. Часть этих инструментов реализована в самом веб-клиенте.

## Повтор записанных SSE

В empty и project воспроизводятся живые записи. В mixed одна синтетическая группа объединяет серверный GrepResources и локальный GetProjects. В этих трёх случаях ответы локальных инструментов заданы записью. В integrated повторяется поток project с результатами Java на стороне JS и реальными обработчиками в Кенте. Эту строку не следует суммировать с project. Сравнение начинается после запуска клиента и продолжается до завершения последнего хода.

| Вход | События | Потоки | Ходы | Вызовы | Из них локально | HTTP | Различия решений | Различия HTTP |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| empty | 104 | 9 | 3 | 9 | 9 | 11 | 0 | 0 |
| project | 141 | 8 | 3 | 11 | 9 | 11 | 0 | 0 |
| mixed | 5 | 2 | 1 | 2 | 1 | 4 | 0 | 0 |
| integrated | 141 | 8 | 3 | 11 | 9 | 11 | 0 | 0 |

## Живые диалоги NPL-754 от 2026-12-29

При формировании отчёта живые запросы не повторяются. Сводка взята из сохранённых наблюдений. Кент работал в тестовом окне VS Code. Оригинальные JS-сборки работали в jsdom с тестовым мостом IDE. Запуск Chromium внутри установленного EDT не подтверждён.

| Клиент | Итог | Вопросы | Ответы в UI | Токены в начале | Вызовы | Ошибки ветки | HTTP ≥ 400 | POST с меткой | Ответы с меткой |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Кент без папки | завершён | 3 | 3 | 67030 | 9 | 0 | — | 0 | 0 |
| Кент Demo | завершён | 3 | 3 | 72797 | 11 | 0 | — | 3 | 3 |
| JS без папки | завершён | 3 | 3 | 67018 | 7 | 0 | — | 0 | 0 |
| JS Demo №1 | остановлен мостом | 1 | 0 | 72785 | 6 | 0 | — | 2 | 0 |
| JS Demo №2 | duplicate_token_usage | 0 | 0 | нет замера | 0 | нет замера | 403 | 0 | 0 |
| JS Demo №3 | завершён | 3 | 3 | 72785 | 8 | 0 | — | 3 | 3 |

| Клиент | Ход 1 | Ход 2 | Ход 3 |
| --- | --- | --- | --- |
| Кент без папки | GetProjects (ok), SearchText (ok) | GetVisualContext (ok), NavigationHistory (ok), Glob (error), Glob (error), Glob (error) | GetProjects (ok), Glob (error) |
| Кент Demo | GrepResources (accepted), GrepResources (accepted), GetProjects (ok), SearchText (ok), Glob (ok), Read (ok) | Read (ok), JGit (error), LocalHistory (ok) | SearchText (ok), Glob (ok) |
| JS без папки | GetProjects (ok), JGit (rejected) | NavigationHistory (ok), GetVisualContext (ok), Glob (rejected) | GetProjects (ok), GetVisualContext (ok) |
| JS Demo №1 | JGit (rejected), GrepResources (accepted), GetProjects (ok), SearchText (ok), Glob (ok), Read (ok) | — | — |
| JS Demo №3 | JGit (rejected), GrepResources (accepted), GetProjects (ok), SearchText (ok) | Glob (ok), Read (ok) | Glob (ok), SearchText (ok) |

| Завершённые пары | Ходы с разными вызовами или статусами | Разница токенов | Разница ответов с меткой |
| --- | --- | --- | --- |
| empty | 3 | 12 | 0 |
| project | 3 | 12 | 0 |

Разницы вычислены как Кент минус JS. Сравнение живых ответов зависит от выбора модели и разрешений стенда. Метка в вопросах обнаружена в 0 сериях. Полные живые HTTP-трассы не сопоставлялись. Отсутствие различий в повторе SSE не закрывает приёмку в EDT.
