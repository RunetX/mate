// No JDK, network, IDE or access to real credentials. Use a fresh output
// directory for every test run so that a failed scenario cannot inherit a zero.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const live = require('../../test/fixtures/edt-chat/reference/live-summary.json');
const pairs = require('../../docs/rea-edt-analysis/edt-live-results.json');
const batches = require('../../test/fixtures/edt-chat/reference/handlers.json');
const webScenarios = require('../../test/fixtures/edt-chat/reference/web-tools.json');
const catalog = require('../../test/fixtures/edt-chat/reference/catalog.json');
const base = path.resolve('builds/edt111/harness');
fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'report-'));
const run = spawnSync(process.execPath, [path.resolve('node_modules/vitest/vitest.mjs'), 'run',
  'test/edtReference.test.ts', 'test/talksRuns.test.ts', 'test/talksSubagents.test.ts', 'test/talksSession.test.ts'], {
  stdio: 'inherit', env: { ...process.env, KENT_EDT_DIFF: '1', KENT_EDT_REPORT_DIR: dir },
});
if (run.error) throw run.error;

const missing = [];
function read(name) {
  const file = path.join(dir, name + '-diff.json');
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  missing.push(name);
  return null;
}
const cases = ['empty', 'project', 'empty-defaults', 'project-defaults', 'retry', 'branch', 'branch-empty', 'early-list'];
const http = Object.fromEntries(cases.map(name => [name, read(name)]));
const sessionChanges = read('session-change');
const workspace = read('empty-workspace');
const starts = ['empty', 'project'].map(key => read('workspace-start-' + key));
const history = read('workspace-filter');
const recovery = read('session-recovery');
const attachments = read('attachments');
const polling = read('polling');
const compact = read('compact');
const runLabels = {
  requests: 'Дочерний диалог и результат',
  controls: 'Уточнение задания',
  lifecycle: 'Ошибка задания и повторная доставка результата',
  polling: 'Долгий опрос во время получения задания',
  earlyStop: 'Остановка до подтверждения выдачи задания',
};
const runs = Object.keys(runLabels).map(key => read('runs-' + key));
const groups = Object.fromEntries(batches.map(({ group }) => [group, read('handlers-' + group)]));
const streams = Object.fromEntries(['empty', 'project', 'installed-empty', 'installed-project', 'title-retry', 'transport-retry', 'mixed', 'integrated']
  .map(key => [key, read('sse-' + key)]));
const probes = Object.values(groups).flatMap(group => group?.handlers ?? []);
const byName = Map.groupBy(probes, row => row.name);
const web = Object.fromEntries(webScenarios.map(({ key }) => [key, read('web-' + key)]));
const webNames = new Set(Object.values(web).flatMap(s => s?.names ?? []));
const covered = new Set([...byName.keys(), ...webNames]);
const unchecked = catalog.map(t => t.name).filter(n => !covered.has(n));
const success = new Set(probes.filter(r => r.status === 'ok').map(r => r.name));
for (const scenario of webScenarios) {
  if (!web[scenario.key]) continue;
  for (const r of scenario.requests) {
    if (r.body?.role !== 'tool') continue;
    for (const t of r.body.content) {
      if (!['ok', 'accepted'].includes(t.status)) continue;
      const call = scenario.sse.flatMap(chunk => chunk.flatMap(event => event.content?.tool_calls ?? []))
        .find(c => c.id === t.tool_call_id);
      if (call) success.add(call.function.name);
    }
  }
}
const onlyErrors = [...covered].filter(name => !success.has(name));
const lines = [];
const add = (...text) => lines.push(...text, '');
const table = (heads, rows) => add(...[heads, heads.map(() => '---'), ...rows].map(row =>
  '| ' + row.map(cell => cell ?? 'нет замера').join(' | ') + ' |'));
const measured = run.status === 0 && !missing.length;
add('# Сравнение Кента с Напарником 1.1.1', '',
  'Отчёт создаёт команда `npm run report:edt -- --write`. Плагин 1.1.1.v202612241433, сборки index.43aaebaf.js и chat-page.b85296a9.js. [Условия и ограничения](edt-chat-verification.md).',
  '', measured ? 'Локальные тесты прошли. Каждая запись сравнивается целиком, включая фоновые запросы.' :
    '**Прогон неполный или есть регрессии.** Отсутствующие измерения помечены отдельно. ' + missing.join(', '));
add('## HTTP на границе fetchImpl', '',
  'В парах чисел первым указан оригинал, вторым Кент. Пропущенный или лишний запрос даёт одно отличие. Для сопоставленных запросов считаются отличия полей, включая порядок элементов. Проверяются заголовки приложения, адрес, метод и JSON после сериализации.');
const pair = p => p && p.edt + ' / ' + p.kent;
table(['Сценарий', 'Запуск', 'Отличия запуска', 'Диалог', 'Отличия диалога', 'Из них в каталоге'], cases.map(key => {
  const row = http[key];
  return [key, pair(row?.requests.startup), row?.startup.length, pair(row?.requests.dialog), row?.dialog.length,
    row?.dialog.filter(d => d.path.includes('.content.tools')).length];
}));
const wireDiff = Object.values(http).flatMap(t => t ? [...t.startup, ...t.dialog] : []);
const startupDiff = Object.values(http).reduce((n, t) => n + (t?.startup.length ?? 0), 0);
if (Object.values(http).every(Boolean)) {
  const total = key => Object.values(http).reduce((n, t) => n + t.requests[key].edt, 0);
  add('В эталонах ' + total('startup') + ' запросов запуска и ' + total('dialog') +
    ' запросов диалога с учётом всех вариантов. Различий при запуске — ' + startupDiff +
    ', во время диалога — ' + (wireDiff.length - startupDiff) + '.',
    '', 'В early-list первый список загружается до передачи ключа. В branch-empty история открывается без проекта. В остальных случаях первый список ещё загружается при передаче ключа. Первый pending остаётся без ответа. Выдача и исполнение задания подагента в эти числа не входят.');
}
const absent = new Set(wireDiff.filter(d => d.kind === 'missing' && d.expected?.url).map(({ expected: r }) =>
  r.method + ' ' + r.url.replace('https://example.test', '') + (r.body?.action ? ' (' + r.body.action + ')' : '')));
if (absent.size) add('Пропущенные запросы без повторов по сценариям', '', ...Array.from(absent, v => '- ' + v));

if (sessionChanges) {
  add('### Смена сессии на открытой странице', '',
    'Отдельно проверены вызовы setSessionId после инициализации. Сравнение начинается с момента получения идентификатора от IDE.');
  const labels = ['Другой проект', 'Сброс без проекта', 'Открытие проекта', 'Повтор того же ID'];
  table(['Переход', 'Запросы', 'Отличия'], sessionChanges.map((step, i) => [labels[i], pair(step.requests), step.diff.length]));
}

if (workspace && history) {
  add('### Рабочая область и история', '',
    'Для пустой сохранённой области сверено создание фоновой сессии с записью Java. Эталон списка и архива получен из ChatList с тестовыми данными. В таблице суммируются все запросы каждого участка.');
  const rows = [
    ['Запуск с сохранённым фильтром', ['boot']],
    ['Фильтр, архив и смена сессии', ['options', 'both', 'include-empty', 'archived', 'selected', 'session', 'remove-second', 'empty', 'reset']],
    ['Страницы и фоновое обновление', ['initial-page', 'next', 'last', 'exhausted', 'quiet']],
  ];
  table(['Проверка', 'Запросы', 'Различия HTTP'], [
    ['Фоновая сессия без проекта', '1 / ' + workspace.requests, workspace.diff.length],
    ...starts.map((step, i) => ['Открытие области ' + (i ? 'с Demo' : 'без проекта'), pair(step?.requests), step?.diff.length]),
    ...rows.map(([label, keys]) => {
      const matched = history.filter(s => keys.includes(s.action));
      const sum = side => matched.reduce((n, r) => n + r.requests[side], 0);
      return [label, sum('edt') + ' / ' + sum('kent'), matched.flatMap(r => r.diff).length];
    }),
  ]);
}

if (recovery && attachments) {
  add('### Открытие диалога, повторы и вложения', '',
    'Исходный JS и Кент получают одинаковые HTTP-ошибки и смену сессии от тестового моста. Проверяются адреса, заголовки, задержки повторов и итоговый статус. Для вложений сверены также имена файлов, повтор после 404 и граница пяти минут с загрузки диалога.');
  const names = { refresh: 'Смена сессии', limited: 'Лимит ожиданий', timeout: 'Сессия не сменилась',
    denied: 'Отказ и временные ошибки', failed: 'Повторы исчерпаны', load: 'Вложения, дубликат и 404',
    cached: 'Открытие через 299 999 мс', expired: 'Открытие через 300 000 мс', retry: 'Следующие пять минут' };
  table(['Проверка', 'Запросы', 'Различия'], [...recovery, ...attachments].map(row =>
    [names[row.action] ?? row.action, pair(row.requests), row.diff.length]));
}

if (polling) {
  add('### Фоновые запросы по общим часам', '',
    'Воспроизведены таймеры страницы, а также запросы info, pending и list_children. Обе стороны получили одинаковые моменты открытия страницы, создания диалога и активности. Очередь пуста. Ответ pending задержан на 20 060 мс, list_children на 52 мс. Число запросов показано на двух отметках времени из записей recheck и EDT. Счёт ведётся после первого info. Время и содержимое сверяются для всей записи.');
  table(['Условия', 'Отметка, мс', 'Запросы к отметке', 'Различия за весь интервал'], polling.flatMap(row =>
    row.checkpoints.map((point, i) => [row.project ? 'Demo' : 'Без проекта', point.end, pair(point), i ? row.diff.length : '—'])));
}

if (compact) {
  add('### Сжатие контекста', '',
    'На одинаковых ответах user_compact сверены исходящие запросы и число токенов после команды. ' +
    'Веб-клиент и Кент получили синтетические ответы. Тексты уведомлений и очередь команд во время генерации в сравнение не входят.');
  table(['Варианты ответа', 'Запросы Кента', 'Различия HTTP', 'Различия счётчика'], [[compact.length,
    compact.reduce((n, row) => n + row.requests, 0), compact.flatMap(row => row.http).length,
    compact.flatMap(row => row.counter).length]]);
}

add('## Подагенты', '',
  'Синтетическая очередь исходного клиента. В пробе с ошибкой первый finish получает HTTP 503, а первые две отправки результата родителю получают HTTP 400. В пробе долгого опроса учтены pending и claim. Обновление списка дочерних диалогов в панели Кента проверяется отдельно.');
table(['Сценарий', 'Запросы', 'Различия HTTP'], runs.map((row, index) =>
  [Object.values(runLabels)[index], row?.requests, row?.diff.length]));
add('## Выполнение инструментов', '',
  'Парные пробы затронули ' + covered.size + ' из ' + catalog.length + ' имён. Успешный результат или подтверждение есть для ' +
    success.size + '.' + (onlyErrors.length ? ' Только отказы и ошибки проверены для ' + onlyErrors.join(', ') + '.' : '') +
    ' Каждый замер относится к указанным входным данным.',
  ...(unchecked.length ? ['', 'Без измерений остались ' + unchecked.join(', ') + '.'] : []));
add('### Обработчики Java', '',
  'Прямых сравнений с Java — ' + probes.length + '. Охвачено имён из каталога — ' + byName.size + ' из ' + catalog.length +
  '. В столбце ошибок указано число входов с ожидаемым статусом error. Остальные столбцы после него показывают расхождения.');
const toolStats = [];
for (const [name, rows] of byName) {
  const diffs = rows.flatMap(row => row.diff);
  const fields = [/\.content$/, /\.plain_content$/, /\.response_markdown$/, /\.status$/].map(re => diffs.filter(d => re.test(d.path)).length);
  toolStats.push([name, rows.length, rows.filter(r => r.status === 'error').length, ...fields,
    diffs.length - fields.reduce((a, b) => a + b, 0)]);
}
table(['Инструмент', 'Проверки', 'Ошибки EDT', 'JSON или текст', 'plain_content', 'Markdown', 'Статус', 'Прочие поля'], toolStats);
table(['Группа', 'POST', 'Результаты', 'Проверки файлов', 'Различия файлов', 'Различия вызовов и подтверждений', 'Различия HTTP'],
  Object.entries(groups).map(([key, g]) => [key, g?.posts, g?.posted, g?.diskChecks, g?.disk.length, g?.decisions.length, g?.http.length]));
if (Object.values(groups).every(Boolean)) {
  const total = key => Object.values(groups).reduce((n, g) => n + g[key], 0);
  add('В ' + batches.length + ' группах проверено ' + total('posts') + ' POST с результатами и ' +
    total('diskChecks') + ' состояний файлов. Ожидаемых ошибок Java — ' + probes.filter(p => p.status === 'error').length + '.');
}
add('В shell второй пакет использует идентификатор из первого POST. В git неизвестная команда отклоняется веб-клиентом до выполнения. Её ошибка Java сверяется отдельно. В external проверяется валидация без запуска команд и без сети.',
  '', 'В git обе стороны создают первый коммит. Перед сравнением короткий хеш в ответе сверяется с HEAD своего репозитория. Также проверяются автор, сообщение, число коммитов и список файлов.',
  '', 'В столбце подтверждений сверяются решения чата. Дополнительные диалоги безопасности Кента перед вычислением JShell и включением ранее подготовленного модуля в коммит проверяются отдельно и не входят в счётчик подтверждений чата.');
add('### Решения веб-клиента', '',
  'Оригинальные сборки и Кент получают одинаковые синтетические события и действия пользователя. В plan-write проверяются данные проекта до и после одобрения плана, создание и правка файла. В plan-file 15 вызовов обёрток передаются в оригинальные Write, Read, Edit и Delete. Эти результаты проверяются в составе HTTP и не входят в таблицу Java. Сравниваются запуск инструментов, подтверждения, последнее сообщение и состояние клиента, а также все HTTP-запросы от создания диалога. Отладка проверена в двух состояниях. Здесь показан запрет, в группе ide выше доступ включён.');
table(['Сценарий', 'Инструменты', 'Вызовы в SSE', 'HTTP', 'Различия решений', 'Различия HTTP'],
  Object.entries(web).map(([key, s]) => [key, s && [...new Set(s.names)].join(', '), s?.names.length, s?.requests, s?.decisions.length, s?.http.length]));
if (Object.values(web).every(Boolean)) {
  const results = Object.values(web);
  add('Всего сценариев веб-клиента — ' + results.length + ', вызовов в SSE — ' + results.flatMap(r => r.names).length +
    ', запросов — ' + results.reduce((n, r) => n + r.requests, 0) + '.');
  add('Отдельно сравнено поле `environment` в ответах ValidateQuery. В ' + web['validate-query'].validationEnvironments +
    ' случаях среда различается. EDT указывает Java и Xtext, Кент сообщает о локальной проверке подмножества языка запросов. ' +
    'Столбец HTTP не учитывает это поле. Для Code проверен исходный Worker с QuickJS и нормализовано время работы.');
}
add('## Повтор записанных SSE', '',
  'В empty и project воспроизводятся прежние записи. В installed-empty и installed-project использованы новые потоки Chromium от 29 декабря, включая ReadResource. Свободный текст обезличен. В title-retry повторён installed-empty при двух HTTP 424 на запрос названия. В transport-retry проверены три повтора POST после HTTP 429, 503 и 429, задержки и пропуск строки без пробела после data:. В mixed одна синтетическая группа объединяет серверный GrepResources и локальный GetProjects. В этих семи случаях ответы локальных инструментов заданы записью. В integrated повторяется поток project с результатами Java на стороне JS и реальными обработчиками в Кенте. Повторные прогоны не следует суммировать с исходными. Сравнение начинается после запуска клиента и продолжается до завершения последнего хода.');
table(['Вход', 'События', 'Потоки', 'Ходы', 'Вызовы', 'Из них локально', 'HTTP', 'Различия решений', 'Различия HTTP'],
  Object.entries(streams).map(([key, s]) => [key, s?.packets, s?.streams, s?.turns, s?.calls, s?.local, s?.requests, s?.decisions.length, s?.http.length]));


const replayDiff = Object.values(streams).flatMap(t => t ? [...t.decisions, ...t.http] : []);
const webDiff = Object.values(web).flatMap(t => t ? [...t.decisions, ...t.http] : []);
const diskDiff = Object.values(groups).flatMap(t => t?.disk ?? []);
const handlerDiff = Object.values(groups).flatMap(t => t ? [...t.decisions, ...t.http, ...t.handlers.flatMap(r => r.diff)] : []);
const counts = { http: wireDiff.length + (sessionChanges?.flatMap(step => step.diff).length ?? 0) +
  (workspace?.diff.length ?? 0) + starts.flatMap(step => step?.diff ?? []).length + (history?.flatMap(step => step.diff).length ?? 0) +
  (compact?.flatMap(row => row.http).length ?? 0), compactCounter: compact?.flatMap(row => row.counter).length ?? 0, handlers: handlerDiff.length,
  recovery: recovery?.flatMap(step => step.diff).length, attachments: attachments?.flatMap(step => step.diff).length,
  polling: polling?.flatMap(step => step.diff).length, disk: diskDiff.length, web: webDiff.length, sse: replayDiff.length,
  subagents: runs.flatMap(t => t?.diff ?? []).length };
add('## Запуск установленных клиентов после исправления', '',
  'Отдельные записи открытия чата без отправки вопросов. Сравнены запросы Chromium с соответствующими запросами Кента. Создание сессий Java сопоставлено отдельно. Скрытые поля не проверены.');
const openings = ['start-empty', 'start-project'].map(key => pairs[key]);
table(['Сценарий', 'Сопоставлено HTTP', 'Сессии EDT / Кент', 'Скрыто полей', 'Различия сессий', 'Последовательность',
  'Метод, адрес и параметры', 'Заголовки приложения', 'JSON', 'Статусы', 'Транспорт', 'Заголовки ответов'],
  openings.map(({ counts: c, compared, session, complete, startupOnly }, i) => {
    if (!complete || !startupOnly) throw Error('Expected a complete startup-only capture');
    return [i ? 'Demo' : 'Без папки', compared.requests, pair(session), session.redacted.length, c.session, c.sequence,
      c.method + c.path + c.query, c.headers, c.json, c.responseStatus, c.transport, c.responseHeaders];
  }));
add('## NPL-754 в установленных клиентах', '',
  'Строки взяты из [результатов последних парных сравнений](edt-live-results.json). Запросы Кента сопоставлены с сохранёнными записями Chromium и Java. В строгую проверку синтетических сценариев эти независимые ответы не входят. [Условия и ограничения](edt-live-pair.md).');
const latest = ['toolcheck-empty', 'toolcheck-project'].map(key => pairs[key]);
table(['Сценарий', 'Токены EDT / Кент', 'Различия сессий', 'Последовательность', 'Заголовки приложения', 'Статусы', 'Транспорт',
  'Обычные поля JSON', 'Каталог по имени / позиции за один ход', 'Поля результатов', 'Время инструментов', 'Поля SSE'],
  latest.map(({ counts: c, first: f, catalog: t, session }, i) => {
    return [i ? 'Demo' : 'Без папки', pair(f.promptTokens), session.edt ? c.session : 'нет записи Java',
      c.sequence, c.headers, c.responseStatus, c.transport, c.json, t.differingDefinitions.length + ' / ' + t.differingPositions.length,
      c.toolResults, c.timings, c.sse];
  }));
table(['Сценарий', 'HTTP с созданием сессий', 'Ответы', 'Вызовы', 'POST с меткой', 'Ответы с меткой', 'Потоки', 'События'],
  latest.map(({ edt, kent, session }, i) => [i ? 'Demo' : 'Без папки', pair({ edt: edt.http + session.edt, kent: kent.http }),
    ...['answered', 'callCount', 'markerPosts',
    'markerAnswers', 'streams', 'events'].map(field => pair({ edt: edt[field], kent: kent[field] }))]));
add('В Demo последний pending в Кенте отменён при закрытии после третьего ответа, в EDT сопоставленный запрос получил 200. Для отменённого запроса заголовки и принадлежность сессии проверяются до учёта отмены.');
table(['Сценарий', 'Определений по имени', 'Изменений порядка исключений ZipCreate', 'Других изменений определений', 'Сопоставлено результатов', 'Только EDT', 'Только Кент'],
  latest.map(({ catalog, compared, edt, kent }, i) => [i ? 'Demo' : 'Без папки',
    pair({ edt: edt.catalogSizes.reduce((sum, n) => sum + n, 0), kent: kent.catalogSizes.reduce((sum, n) => sum + n, 0) }),
    catalog.exclusionOrderOnly, catalog.otherDefinitionChanges, compared.results,
    compared.unmatchedEdtResults, compared.unmatchedKentResults]));
add('Изменение порядка исключений подтверждается только при совпадении хешей обоих определений с записями до обезличивания и равенстве всего остального текста и схемы. Исходные счётчики различий сохранены. Имена изменившихся заголовков транспорта перечислены в headerDifferences файла edt-live-results.json.');
add('## Ранние диалоги NPL-754 от ' + live.date, '',
  'Это наблюдения до последних исправлений запуска чата и обработчиков. При формировании отчёта живые запросы не повторяются. Сводка взята из сохранённых наблюдений. Кент работал в тестовом окне VS Code. Оригинальные JS-сборки работали в jsdom с тестовым мостом IDE. Запуск Chromium внутри установленного EDT не подтверждён.');
const sessions = [['Кент без папки', live.kent.empty], ['Кент Demo', live.kent.project],
  ['JS без папки', live.web.empty], ...live.web.projectAttempts.map((a, i) => ['JS Demo №' + (i + 1), a])];
const status = s => s.complete ? 'завершён' : s.stopped ? 'остановлен мостом' :
  s.duplicateToken ? 'duplicate_token_usage' : 'не завершён';
table(['Клиент', 'Итог', 'Вопросы', 'Ответы в UI', 'Токены в начале', 'Вызовы', 'Ошибки ветки', 'HTTP ≥ 400', 'POST с меткой', 'Ответы с меткой'],
  sessions.map(([label, s]) => [label, status(s), s.users, s.replies, s.promptTokens, s.tools.length,
    s.branchErrors, s.httpErrors.join(', ') || '—', s.markerPosts, s.markerReplies]));
table(['Клиент', 'Ход 1', 'Ход 2', 'Ход 3'], sessions.filter(([, s]) => s.users).map(([label, s]) =>
  [label, ...[1, 2, 3].map(turn => turn > s.users ? '—' : s.tools.filter(t => t[0] === turn)
    .map(([, name, state]) => name + ' (' + state + ')').join(', ') || 'нет')]));
function compareLive(kent, web) {
  if (!kent?.complete || !web?.complete) return null;
  const changedTurns = [1, 2, 3].filter(n => {
    const tools = s => JSON.stringify(s.tools.filter(t => t[0] === n));
    return tools(kent) !== tools(web);
  });
  return { changedTurns, tokens: kent.promptTokens == null || web.promptTokens == null ? null : kent.promptTokens - web.promptTokens,
    markerReplies: kent.markerReplies - web.markerReplies };
}
const observations = { empty: compareLive(live.kent.empty, live.web.empty),
  project: compareLive(live.kent.project, live.web.projectAttempts.findLast(a => a.complete)) };
table(['Завершённые пары', 'Ходы с разными вызовами или статусами', 'Разница токенов', 'Разница ответов с меткой'],
  Object.entries(observations).map(([key, value]) => [key, value?.changedTurns.length, value?.tokens, value?.markerReplies]));
add('Разницы вычислены как Кент минус JS. Сравнение живых ответов зависит от выбора модели и разрешений стенда. Метка в вопросах обнаружена в ' +
  sessions.filter(([, s]) => s.markerInUser).length + ' сериях. Полные живые HTTP-трассы не сопоставлялись. Отсутствие различий в повторе SSE не закрывает приёмку в EDT.');
const summary = { measured, missing, counts, http, sessionChanges, workspace, starts, history, recovery, attachments, polling,
  compact, groups, streams, web, runs, unchecked, onlyErrors, observations, live, openings, latest };
const output = lines.join('\n');
for (const folder of [dir, base]) {
  fs.writeFileSync(path.join(folder, 'report.json'), JSON.stringify(summary, null, 2) + '\n');
  fs.writeFileSync(path.join(folder, 'report.md'), output);
}
if (process.argv.includes('--write') && measured) fs.writeFileSync('docs/rea-edt-analysis/edt-chat-report.md', output);
console.log(path.relative('.', dir), { measured, missing, counts });
if (!measured || (process.argv.includes('--strict') && Object.values(counts).some(Boolean))) process.exitCode = 1;
