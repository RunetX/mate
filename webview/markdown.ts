import { marked, Renderer, type Token, type Tokens } from 'marked';
import { externalWebUrl } from '../src/chat/links';

export interface RenderedCodeBlock {
  id: string;
  language: string;
  code: string;
}

export interface MarkdownRenderResult {
  html: string;
  codeBlocks: Map<string, RenderedCodeBlock>;
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const FILE_EXT_GROUP =
  '(?:bsl|os|mdo|xml|form|json|ts|tsx|js|jsx|md|css|html|yml|yaml|properties|txt)';
const INLINE_FILE_REF_RE = new RegExp(
  `^([A-Za-zА-Яа-яЁё0-9_./\\\\ -]+\\.${FILE_EXT_GROUP})(?:(?::|#L)(\\d+)(?:(?:-|-#?L)(\\d+))?)?$`,
  'i',
);

export function parseFileReference(
  raw: string,
): { path: string; line?: number; endLine?: number } | null {
  let trimmed: string;
  try {
    trimmed = decodeURIComponent(raw.trim());
  } catch {
    return null;
  }
  if (!trimmed || /^[/\\]/.test(trimmed) || trimmed.includes('..')) {
    return null;
  }
  const m = trimmed.match(INLINE_FILE_REF_RE);
  if (!m) {
    return null;
  }
  const filePath = m[1].replace(/\\/g, '/').replace(/^\/+/, '');
  const line = m[2] ? Number(m[2]) : undefined;
  const endLine = m[3] ? Number(m[3]) : undefined;
  return { path: filePath, line, endLine };
}

function renderFileLinkButton(
  labelHtml: string,
  ref: { path: string; line?: number; endLine?: number },
): string {
  const lineAttr = ref.line ? ` data-file-line="${ref.line}"` : '';
  const endAttr = ref.endLine ? ` data-file-end-line="${ref.endLine}"` : '';
  const title = ref.line ? `Открыть ${ref.path}:${ref.line}` : `Открыть ${ref.path}`;
  return `<button type="button" class="file-link" data-file-path="${escapeHtml(ref.path)}"${lineAttr}${endAttr} title="${escapeHtml(title)}">${labelHtml}</button>`;
}

// Both local and remote history contain untrusted text. Only the renderer may
// emit HTML and only the extension host may open a link or act on code.
class ChatRenderer extends Renderer {
  readonly codeBlocks = new Map<string, RenderedCodeBlock>();
  private inLink = false;

  constructor(private readonly idPrefix: string) {
    super();
  }

  override html({ text }: Tokens.HTML | Tokens.Tag): string {
    if (/^<br\s*\/?>\s*$/i.test(text)) return '<br>';
    return escapeHtml(text).replace(/\n/g, '<br>');
  }

  override image({ text }: Tokens.Image): string {
    return escapeHtml(text);
  }

  override link({ href, raw, tokens }: Tokens.Link): string {
    if (this.inLink) return this.parser.parseInline(tokens);
    const url = externalWebUrl(href);
    if (url) {
      const target = escapeHtml(url);
      return `<button type="button" class="web-link" data-external-url="${target}" title="${target}">${this.linkLabel(tokens)}</button>`;
    }
    const ref = parseFileReference(href);
    return ref ? renderFileLinkButton(this.linkLabel(tokens), ref) : escapeHtml(raw);
  }

  // A code span or a nested link in the label must not create a second button.
  private linkLabel(tokens: Token[]): string {
    this.inLink = true;
    const label = this.parser.parseInline(tokens);
    this.inLink = false;
    return label;
  }

  override codespan({ text }: Tokens.Codespan): string {
    const ref = !this.inLink && parseFileReference(text);
    const label = escapeHtml(text);
    return ref ? renderFileLinkButton(label, ref) : `<code class="inline-code">${label}</code>`;
  }

  override table(token: Tokens.Table): string {
    return `<div class="md-table">${super.table(token)}</div>`;
  }

  override code({ text: code, lang }: Tokens.Code): string {
    const language = lang?.trim().split(/\s+/, 1)[0] || 'bsl';
    const id = `${this.idPrefix}-code-${this.codeBlocks.size}`;
    this.codeBlocks.set(id, { id, language, code });

    return (
      `<div class="code-block">` +
        `<div class="code-block-header">` +
          `<span class="code-lang">${escapeHtml(language)}</span>` +
          `<div class="code-actions">` +
            `<button type="button" class="code-btn" data-code-action="copy" data-code-id="${escapeHtml(id)}" title="Копировать">Копировать</button>` +
            `<button type="button" class="code-btn" data-code-action="insert" data-code-id="${escapeHtml(id)}" title="Вставить в редактор">Вставить</button>` +
            `<button type="button" class="code-btn" data-code-action="diff" data-code-id="${escapeHtml(id)}" title="Сравнить с активным файлом">Diff</button>` +
          `</div>` +
        `</div>` +
        `<pre><code>${escapeHtml(code)}</code></pre>` +
      `</div>`
    );
  }
}

export function renderMarkdown(source: string, idPrefix: string): MarkdownRenderResult {
  const renderer = new ChatRenderer(idPrefix);
  try {
    const html = marked.parse(source, {
      async: false,
      gfm: true,
      breaks: true,
      renderer,
      walkTokens(token) {
        // Marked assumes text inside raw HTML (e.g. <code>) is already safe.
        if (token.type === 'text') token.escaped = false;
      },
    });
    return { html, codeBlocks: renderer.codeBlocks };
  } catch {
    // An excessively nested message must not prevent opening the conversation.
    return { html: escapeHtml(source).replace(/\r?\n/g, '<br>'), codeBlocks: new Map() };
  }
}
