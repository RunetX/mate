import { describe, expect, it } from 'vitest';
import type { UiMessage } from '../src/chat/protocol';
import { renderMarkdown } from '../webview/markdown';
import { MessageMarkdown } from '../webview/messageMarkdown';

describe('Markdown в сообщениях чата', () => {
  it('сохраняет структуру списков, цитат и абзацев с переносами строк', () => {
    const { html } = renderMarkdown([
      '##### Проверка',
      '',
      '5. Модуль',
      '   - [x] Прочитан',
      '   - [ ] Проверен',
      '',
      '> **Важно**',
      '> _Вторая строка_',
      '',
      '---',
      '',
      'Начало',
      'Конец',
    ].join('\r\n'), 'm');

    expect(html).toContain('<h5>Проверка</h5>');
    expect(html).toMatch(/<ol start="5">\s*<li>Модуль\s*<ul>/);
    expect(html.match(/<input [^>]*disabled[^>]*>/g)).toHaveLength(2);
    expect(html.match(/<input [^>]*checked[^>]*>/g)).toHaveLength(1);
    expect(html).toMatch(/<blockquote>\s*<p><strong>Важно<\/strong><br><em>Вторая строка<\/em><\/p>/);
    expect(html).toMatch(/<hr>\s*<p>Начало<br>Конец<\/p>/);
  });

  it('разбирает таблицы, выравнивание, экранированные разделители и разметку в ячейках', () => {
    const { html } = renderMarkdown([
      '| Поле | Значение |',
      '| :--- | ---: |',
      '| **Имя** | ~~А~~<br/>Б \\| В |',
      '| Модуль | `src/Модуль.bsl:12` |',
    ].join('\n'), 'm');
    expect(html).toContain('<div class="md-table"><table>');
    expect(html).toContain('<th align="left">Поле</th>');
    expect(html).toContain('<td align="left"><strong>Имя</strong></td>');
    expect(html).toContain('<td align="right"><del>А</del><br>Б | В</td>');
    expect(html).toContain('data-file-path="src/Модуль.bsl" data-file-line="12"');
  });

  it('оставляет код без форматирования и без действий внутри его текста', () => {
    const code = 'Если А < Б Тогда\n    Сообщить("**Тест** ```");\nКонецЕсли;';
    const { html, codeBlocks } = renderMarkdown([
      '``x ` *y*`` и \\*текст\\*',
      '',
      '````bsl title="Модуль"',
      code,
      '````',
      '',
      '- Пример',
      '  ~~~js',
      '  1 + 2',
      '  ~~~',
    ].join('\n'), 'm');
    expect(html).toContain('<code class="inline-code">x ` *y*</code> и *текст*');
    expect(html).toContain('<pre><code>Если А &lt; Б Тогда');
    expect(html).not.toMatch(/<strong>|<em>/);
    expect([...codeBlocks.values()]).toEqual([
      { id: 'm-code-0', language: 'bsl', code },
      { id: 'm-code-1', language: 'js', code: '1 + 2' },
    ]);
    for (const action of ['copy', 'insert', 'diff']) {
      for (const id of codeBlocks.keys()) expect(html).toContain(`data-code-action="${action}" data-code-id="${id}"`);
    }
  });

  it('оставляет один переход в ссылке с форматированной подписью', () => {
    const { html } = renderMarkdown([
      '[**Модуль** `src/A.bsl`](src/Б.bsl#L3-L8)',
      '[`src/A.bsl`](https://example.org/doc)',
      'https://example.org/faq',
    ].join('\n'), 'm');
    expect(html.match(/<button /g)).toHaveLength(3);
    expect(html).toContain('data-file-path="src/Б.bsl" data-file-line="3" data-file-end-line="8"');
    expect(html).not.toContain('data-file-path="src/A.bsl"');
    expect(html).toContain('<strong>Модуль</strong> <code class="inline-code">src/A.bsl</code>');
    expect(html).toContain('data-external-url="https://example.org/faq"');
  });

  it('не вставляет HTML сообщений, не загружает картинки и не создаёт поддельные кнопки', () => {
    const { html } = renderMarkdown([
      '<script>alert(1)</script>',
      '',
      'Текст <code><img src=x onerror=bad()> & <bad</code>',
      '',
      '<button data-code-action="insert">Вставить</button>',
      '',
      '![Схема](https://example.org/x.png)',
      '',
      '[`A.bsl`](command:bad) [файл](../secret.bsl)',
      '',
      '<tool_calls>Текст</tool_calls>',
    ].join('\n'), 'm');
    expect(html).not.toMatch(/<(?:script|img|button|a|tool_calls)\b/);
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&lt;img src=x onerror=bad()&gt; &amp; &lt;bad');
    expect(html).toContain('&lt;tool_calls&gt;');
    expect(html).toContain('Схема');
    expect(html).not.toContain('example.org');
  });

  it('экранирует идентификатор сообщения и язык блока, сохраняя исходный код для копирования', () => {
    const code = '\t</code><button>Текст</button>\n';
    const { html, codeBlocks } = renderMarkdown(`~~~<img>\n${code}\n~~~`, 'm" onclick="bad()');
    expect(html).not.toMatch(/<img|<button>|" onclick=/);
    expect(html).toContain('&lt;img&gt;');
    expect(html).toContain('&lt;/code&gt;&lt;button&gt;Текст&lt;/button&gt;');
    expect([...codeBlocks.values()].map((b) => b.code)).toEqual([code]);
  });
});

describe('Отображение диалога', () => {
  it('применяет Markdown к вопросу без блока кода, ответу и размышлениям в потоке и истории', () => {
    const view = new MessageMarkdown();
    const user: UiMessage = { id: 'u', role: 'user', content: '## Вопрос\n\n**Что** в `NPL-754`?' };
    const chunk = '| Файл | Строки |\n| --- | --- |\n| А | 42 |\n\n```bsl\nКо';
    const reply: UiMessage = {
      id: 'a', role: 'assistant', reasoningContent: '> _Сверю_',
      content: chunk + 'д\n```',
    };
    const [question, partial] = view.render([user, { ...reply, streaming: true, content: chunk }]);
    expect(question.body).toContain('<h2>Вопрос</h2>');
    expect(question.body).toContain('<strong>Что</strong> в <code class="inline-code">NPL-754</code>');
    expect(partial.body).toContain('<table>');
    expect(partial.reasoning).toContain('<em>Сверю</em>');
    expect([...view.codeBlocks.values()].map((b) => b.code)).toEqual(['Ко']);

    const complete = view.render([user, reply]);
    expect([...view.codeBlocks.values()].map((b) => b.code)).toEqual(['Код']);
    expect(complete[1].msg.content).toBe(reply.content);
    view.render([]);
    expect(view.codeBlocks.size).toBe(0);
    expect(view.render([user, reply])).toEqual(complete);
    expect([...view.codeBlocks.values()].map((b) => b.code)).toEqual(['Код']);
  });

  it('не смешивает действия с кодом из вопроса, размышлений и ответа', () => {
    const view = new MessageMarkdown();
    const messages: UiMessage[] = [
      { id: 'u', role: 'user', content: '~~~\nПример\n~~~' },
      { id: 'a', role: 'assistant', reasoningContent: '```\nЧерновик\n```', content: '```\nИтог\n```' },
    ];
    view.render(messages);
    const [user, answer] = view.render(messages);
    const codeFor = (html: string) => view.codeBlocks.get(/data-code-id="([^"]+)"/.exec(html)![1])?.code;
    expect(codeFor(user.body)).toBe('Пример');
    expect(codeFor(answer.reasoning)).toBe('Черновик');
    expect(codeFor(answer.body)).toBe('Итог');
    view.render([{ ...messages[1], content: 'Другой ответ', reasoningContent: '' }]);
    expect(view.codeBlocks.size).toBe(0);
  });
});
