import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { normalize1CKind, parseMetadataXml } from '../context/metadataParser';
import { xmlConfigurationRoot } from '../project/configuration';
import { edtPath, source } from './edtWorkspace';
import type { ToolExecutionContext } from './registry';

interface Token { text: string; line: number }
interface Issue { severity: 'error'; line: number; message: string }
const unsupported = 'Локальная проверка не поддерживает эту конструкцию. Требуется валидатор QL EDT.';
const identifier = /^[\p{L}_][\p{L}\p{N}_]*$/u;
const reserved = new Set([
  'выбрать select из from где where упорядочить order по by как as итоги totals поместить into',
  'сгруппировать group имеющие having объединить union соединение join левое left правое right внутреннее inner полное full',
  'выбор case первые top различные distinct разрешенные allowed или or и and не not в in подобно like между between есть is',
].flatMap(s => s.split(' ')));

function* statements(query: string) {
  // Tokenize once, preserving line numbers in the original input. A comment
  // marker inside a quoted string is data, as are doubled double quotes.
  const lexer = /[^\S\r\n]+|\r\n?|\n|\/\/[^\r\n]*|"(?:[^"\r\n]|"")*"|&?[\p{L}_][\p{L}\p{N}_]*|\d+(?:\.\d+)?|<>|<=|>=|[.,;()*+\-/=<>]/uy;
  let line = 1, tokens: Token[] = [];
  while (lexer.lastIndex < query.length) {
    const text = lexer.exec(query)?.[0];
    if (!text) throw Error(unsupported);
    if (/^[\r\n]/.test(text)) line++;
    else if (text === ';') {
      if (!tokens.length) throw Error(unsupported);
      yield { tokens, line };
      tokens = [];
    } else if (!/^\s|^\/\//.test(text)) tokens.push({ text, line });
  }
  if (tokens.length) yield { tokens, line };
}

function parseSelect(tokens: Token[], line: number) {
  const fields: Token[] = [], filter: Token[] = [], order: Token[] = [], totals: Token[] = [];
  const syntax: Issue[] = [], issues: Issue[] = [];
  const aliases = new Set<string>();
  const eof = { text: '<EOF>', line };
  let table: Token | undefined, alias: string | undefined;
  let i = 0;
  const next = () => tokens[i] ?? eof;
  const take = (test: RegExp) => test.test(next().text) ? tokens[i++] : undefined;
  const name = () => !reserved.has(next().text.toLowerCase()) ? take(identifier) : undefined;
  function invalid(token: Token) {
    if (syntax.length) return;
    const message = token === eof || !identifier.test(token.text) || reserved.has(token.text.toLowerCase())
      ? 'Недопустимая лексема "\'' + token.text + '\'" в данном контексте'
      : 'Неизвестная лексема';
    syntax.push({ severity: 'error', line: token.line, message: 'Синтаксическая ошибка. ' + message });
  }

  function reference(star: boolean): Token {
    const first = name();
    if (!first) throw Error(unsupported);
    if (!take(/^\.$/)) return first;
    const field = name() ?? (star && take(/^\*$/));
    if (!field) throw Error(unsupported);
    return { text: first.text + '.' + field.text, line: first.line };
  }

  function value(refs: Token[], allowAggregate: boolean) {
    if (next() === eof) { invalid(eof); return; }
    if (take(/^[+-]$/)) {
      if (!take(/^\d/)) throw Error(unsupported);
    } else if (take(/^\d|^["&]|^(?:истина|ложь|true|false|null)$/iu)) {
      if (/^\d/.test(tokens[i - 1].text) && /^\d/.test(next().text)) {
        invalid(next());
        issues.push({ severity: 'error', line: next().line, message: 'Ошибка в литерале типа Число' });
        while (take(/^\d/)) { /* skip adjacent number fragments */ }
      }
    } else if (allowAggregate && tokens[i + 1]?.text === '(' &&
        take(/^(?:сумма|sum|количество|count|среднее|avg|максимум|max|минимум|min)$/iu)) {
      const count = /^(?:количество|count)$/iu.test(tokens[i - 1].text);
      i++;
      if (!count || !take(/^\*$/)) refs.push(reference(false));
      if (!take(/^\)$/)) throw Error(unsupported);
    } else refs.push(reference(false));
  }

  if (!take(/^(?:выбрать|select)$/iu)) {
    if (tokens.length !== 1 || !identifier.test(next().text) || reserved.has(next().text.toLowerCase())) throw Error(unsupported);
    invalid(next());
    i++;
  } else {
    take(/^(?:различные|distinct)$/iu);
    if (take(/^(?:первые|top)$/iu) && !take(/^\d+$/)) throw Error(unsupported);
    do {
      if (next() === eof || /^(?:из|from)$/iu.test(next().text)) { invalid(next()); break; }
      if (take(/^\*$/)) continue;
      if (tokens[i + 1]?.text === '.' && tokens[i + 2]?.text === '*') {
        fields.push(reference(true));
        continue;
      }
      value(fields, true);
      while (take(/^[+\-*/]$/)) value(fields, true);
      const as = take(/^(?:как|as)$/iu);
      const fieldAlias = name();
      if (fieldAlias) {
        const key = fieldAlias.text.toLowerCase();
        if (aliases.has(key)) issues.push({ severity: 'error', line: fieldAlias.line, message: 'Повторяющийся псевдоним' });
        aliases.add(key);
      } else if (as) invalid(next());
    } while (take(/^,$/));
  }

  if (take(/^(?:из|from)$/iu)) {
    if (next() === eof) invalid(eof);
    else {
      table = reference(false);
      if (!table.text.includes('.')) throw Error(unsupported);
      const as = take(/^(?:как|as)$/iu);
      alias = name()?.text;
      if (as && !alias) invalid(next());
    }
  }
  if (take(/^(?:где|where)$/iu)) {
    do {
      take(/^(?:не|not)$/iu);
      value(filter, false);
      if (take(/^(?:=|<>|[<>]=?)$/)) value(filter, false);
    } while (take(/^(?:и|and|или|or)$/iu));
  }
  if (take(/^(?:упорядочить|order)$/iu)) {
    if (!take(/^(?:по|by)$/iu)) throw Error(unsupported);
    do {
      order.push(reference(false));
      take(/^(?:возр|убыв|asc|desc)$/iu);
    } while (take(/^,$/));
  }
  const totalsBy = take(/^(?:итоги|totals)$/iu);
  if (totalsBy) {
    if (!take(/^(?:по|by)$/iu)) throw Error(unsupported);
    do { totals.push(reference(false)); } while (take(/^,$/));
  }
  if (next() !== eof) throw Error(unsupported);
  return { fields, table, alias, filter, order, totals, totalsBy, aliases, syntax, issues };
}

async function tableFields(root: string, xmlRoot: string | undefined, table: string, explicit: boolean) {
  const [type, name] = table.split('.');
  const kind = normalize1CKind(type);
  if (!kind || !['Catalogs', 'Documents', 'InformationRegisters', 'AccumulationRegisters'].includes(kind)) throw Error(unsupported);
  const xml = kind + '/' + name + '.xml';
  const mdo = kind + '/' + name + '/' + name + '.mdo';
  const candidates = xmlRoot ? [path.join(xmlRoot, xml)] : [xml, 'src/cf/' + xml, 'src/' + mdo, mdo];
  for (const rel of candidates) {
    const file = await edtPath(root, rel);
    const stat = await fs.lstat(file).catch(e => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (!stat) continue;
    if (!stat.isFile() || stat.nlink !== 1) throw Error('Неверный файл метаданных.');
    const data = parseMetadataXml((await source(file)).text,
      { kind, name, format: file.endsWith('.mdo') ? 'edt' : 'configurator', relativePath: path.relative(root, file) });
    const common = kind === 'Catalogs' ? 'Ссылка Ref Код Code Наименование Description ПометкаУдаления DeletionMark'
      : kind === 'Documents' ? 'Ссылка Ref Дата Date Номер Number Проведен Posted ПометкаУдаления DeletionMark' : 'Период Period';
    const names = new Set(common.toLowerCase().split(' '));
    for (const field of [...data.attributes, ...data.dimensions, ...data.resources]) names.add(field.name.toLowerCase());
    return names;
  }
  if (!xmlRoot) {
    const descriptors = ['src/Configuration/Configuration.mdo', 'Configuration/Configuration.mdo', ...(explicit ? ['.project'] : [])];
    const found = await Promise.all(descriptors.map(async rel => fs.stat(await edtPath(root, rel)).then(s => s.isFile(), () => false)));
    if (!found.some(Boolean)) throw Error('Нет метаданных конфигурации для проверки запроса.');
  }
}

// The original validate-query recipe combines resource diagnostics and
// IResourceValidator issues. Both sources report the same syntax errors.
// Leave unfamiliar constructs unsupported rather than certifying them.
export async function validateQuery(args: Record<string, unknown>, ctx: ToolExecutionContext, project: string) {
  if (typeof args.query !== 'string' || !args.query.trim()) {
    throw Error('ValidateQuery: parameter \x60query\x60 is required and must be non-empty.');
  }
  const root = ctx.workspaceRoot;
  if (!root || args.project_name && args.project_name !== project) throw Error('Нет выбранного проекта 1С.');
  if (args.query.length > 32768) throw Error('Неверный текст запроса.');
  const dcs = args.dcs_mode === true;
  const syntax: Issue[] = [], semantic: Issue[] = [];
  const cache = new Map<string, Set<string> | undefined>();
  const xml = await xmlConfigurationRoot(root);
  let count = 0;
  for (const { tokens, line } of statements(args.query)) {
    ctx.signal?.throwIfAborted();
    if (++count > 32) throw Error(unsupported);
    const query = parseSelect(tokens, line);
    syntax.push(...query.syntax);
    semantic.push(...query.issues);
    const table = query.table?.text;
    if (table && !cache.has(table)) cache.set(table, await tableFields(root, xml, table, args.project_name === project));
    const fields = table ? cache.get(table) : undefined;
    const qualifier = (query.alias ?? table?.split('.')[1])?.toLowerCase();
    function check(ref: Token, allowAlias: boolean) {
      if (allowAlias && query.aliases.has(ref.text.toLowerCase())) return;
      const [first, second] = ref.text.toLowerCase().split('.');
      const field = second ?? first;
      if ((second && first !== qualifier) || (field !== '*' && !fields?.has(field))) {
        semantic.push({ severity: 'error', line: ref.line, message: "Поле '" + ref.text + "' не найдено" });
      }
    }
    if (dcs && query.totalsBy) semantic.push({ severity: 'error', line: query.totalsBy.line,
      message: 'Для компоновки данных нельзя указывать итоги' });
    for (const ref of [...query.totals, ...query.order]) check(ref, true);
    for (const ref of query.filter) check(ref, false);
    if (query.table && !fields) semantic.push({ severity: 'error', line: query.table.line,
      message: "Таблица с именем '" + query.table.text + "' не найдена" });
    for (const ref of query.fields) check(ref, false);
  }
  if (!count) throw Error(unsupported);
  const issues = [...syntax, ...syntax, ...semantic];
  return { ok: true, project, errors: issues.length, warnings: 0, issue_count: issues.length, issues: issues.slice(0, 100),
    environment: { validator: 'Kent local metadata subset', dcs } };
}
