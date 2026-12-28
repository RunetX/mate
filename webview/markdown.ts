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
  label: string,
  ref: { path: string; line?: number; endLine?: number },
): string {
  const lineAttr = ref.line ? ` data-file-line="${ref.line}"` : '';
  const endAttr = ref.endLine ? ` data-file-end-line="${ref.endLine}"` : '';
  const title = ref.line ? `Открыть ${ref.path}:${ref.line}` : `Открыть ${ref.path}`;
  return `<button type="button" class="file-link" data-file-path="${escapeHtml(ref.path)}"${lineAttr}${endAttr} title="${escapeHtml(title)}">${escapeHtml(label)}</button>`;
}

function renderInlineMarkdown(text: string): string {
  // Split by inline code first so code spans aren't altered by bold/italic rules
  const parts = text.split(/(`[^`\n]+`)/g);
  return parts
    .map((part) => {
      if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
        const inner = part.slice(1, -1);
        const fileRef = parseFileReference(inner);
        if (fileRef) {
          return renderFileLinkButton(inner, fileRef);
        }
        return `<code class="inline-code">${escapeHtml(inner)}</code>`;
      }
      // Parse targets before escaping and applying emphasis. Never reparse generated attributes.
      const plain = (value: string) => escapeHtml(value)
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');
      let safe = '';
      let start = 0;
      for (const link of part.matchAll(/\[([^\[\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g)) {
        const [full, label, href] = link;
        const url = externalWebUrl(href);
        const ref = parseFileReference(href);
        safe += plain(part.slice(start, link.index));
        if (url) {
          safe += `<button type="button" class="web-link" data-external-url="${escapeHtml(url)}" title="${escapeHtml(url)}">${plain(label)}</button>`;
        } else {
          safe += ref ? renderFileLinkButton(label, ref) : escapeHtml(full);
        }
        start = link.index! + full.length;
      }
      return safe + plain(part.slice(start));
    })
    .join('');
}

function renderTextBlock(block: string): string {
  const lines = block.split('\n');
  const out: string[] = [];
  let inUl = false;
  let inOl = false;

  const closeLists = () => {
    if (inUl) {
      out.push('</ul>');
      inUl = false;
    }
    if (inOl) {
      out.push('</ol>');
      inOl = false;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) {
      closeLists();
      continue;
    }

    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      closeLists();
      const level = headingMatch[1].length;
      out.push(`<h${level} class="md-h${level}">${renderInlineMarkdown(headingMatch[2])}</h${level}>`);
      continue;
    }

    const ulMatch = line.match(/^\s*[-*]\s+(.+)$/);
    if (ulMatch) {
      if (inOl) {
        out.push('</ol>');
        inOl = false;
      }
      if (!inUl) {
        out.push('<ul>');
        inUl = true;
      }
      out.push(`<li>${renderInlineMarkdown(ulMatch[1])}</li>`);
      continue;
    }

    const olMatch = line.match(/^\s*\d+\.\s+(.+)$/);
    if (olMatch) {
      if (inUl) {
        out.push('</ul>');
        inUl = false;
      }
      if (!inOl) {
        out.push('<ol>');
        inOl = true;
      }
      out.push(`<li>${renderInlineMarkdown(olMatch[1])}</li>`);
      continue;
    }

    closeLists();
    out.push(`<p>${renderInlineMarkdown(line)}</p>`);
  }

  closeLists();
  return out.join('');
}

export function renderMarkdown(source: string, idPrefix: string): MarkdownRenderResult {
  const codeBlocks = new Map<string, RenderedCodeBlock>();
  const normalized = source.replace(/\r\n/g, '\n');

  // Match fenced code blocks (including unclosed block during streaming)
  const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)(?:```|$)/g;
  let lastIndex = 0;
  let blockIndex = 0;
  const htmlParts: string[] = [];

  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      htmlParts.push(renderTextBlock(normalized.slice(lastIndex, match.index)));
    }

    const language = (match[1] || 'bsl').trim();
    const code = match[2].replace(/\n$/, '');
    const id = `${idPrefix}-code-${blockIndex++}`;
    codeBlocks.set(id, { id, language, code });

    htmlParts.push(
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
      `</div>`,
    );

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < normalized.length) {
    htmlParts.push(renderTextBlock(normalized.slice(lastIndex)));
  }

  return {
    html: htmlParts.join(''),
    codeBlocks,
  };
}
