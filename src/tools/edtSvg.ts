import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ToolContent } from '../api/types';
import { edtPath } from './edtWorkspace';
import type { RegisteredTool, ToolExecutionContext, ToolExecutionMeta } from './registry';

interface Parser {
  onopentag: (node: { name: string; attributes: Record<string, string> }) => void;
  onclosetag: (name: string) => void;
  onprocessinginstruction: (node: { name: string }) => void;
  ontext: (text: string) => void;
  oncdata: (text: string) => void;
  oncomment: (text: string) => void;
  write(text: string): Parser;
  close(): void;
}
type Svg = NonNullable<ToolExecutionMeta['svg']>;
type Args = Record<string, unknown>;
const sax: { parser(strict: boolean, options: { strictEntities: boolean }): Parser } = require('sax');
const allowed = new Set(('svg title desc defs g path rect circle ellipse line polygon polyline text tspan ' +
  'linearGradient radialGradient stop clipPath mask marker pattern').split(' '));
const namespace = 'http://www.w3.org/2000/svg';
const noViewBox = 'Root <svg> has no viewBox; the picture may not scale cleanly in the chat or in an editor.';
const missingNs = 'The root <svg> had no xmlns; "' + namespace + '" was added.';
const noRoot = 'SVG is not well-formed XML and cannot be saved.\nNo <svg> root element was found.\n' +
  'Nothing was written to disk. Fix the markup and call Svg again.';

function xml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function quoted(value: string) {
  return xml(value).replaceAll('"', '&quot;');
}

// Rebuild the passive document from accepted SAX events. Unchecked input never
// goes to a preview, the disk or the inline image returned in response_markdown.
function inspect(text: string) {
  if (!text.trim() || text.length > 262144 || /<!\s*(?:DOCTYPE|ENTITY)/i.test(text)) throw Error('Invalid SVG source.');
  if (!/<svg[\s/>]/.test(text)) return;
  const parser = sax.parser(true, { strictEntities: true });
  let depth = 0, count = 0, open = false;
  const children = new Map<string, number>();
  const warnings: string[] = [];
  const diagnostics: string[] = [];
  let attrs: Record<string, string> = {};
  let source = '<?xml version="1.0" encoding="UTF-8"?>\n';
  function append(value: string) {
    if (open) source += '>';
    open = false;
    source += value;
  }
  parser.onprocessinginstruction = node => {
    if (node.name !== 'xml' || count) throw Error('Unsupported SVG processing instruction.');
  };
  parser.onopentag = ({ name, attributes }) => {
    if (!depth && (count || name !== 'svg')) throw Error('Expected a single <svg> root element.');
    if (!allowed.has(name) || ++count > 5000 || depth > 64) throw Error('Unsupported SVG element or size.');
    if (!depth) {
      attrs = attributes;
      if (!Object.hasOwn(attrs, 'xmlns')) {
        const line = text.slice(0, text.indexOf('<svg')).split('\n').length;
        warnings.push(missingNs);
        diagnostics.push('- MISSING_XMLNS_FIXED line ' + line + ': ' + missingNs);
      }
    }
    if (depth === 1) children.set(name, (children.get(name) ?? 0) + 1);
    append('<' + name + (!depth ? ' xmlns="' + namespace + '"' : ''));
    for (const key of Object.keys(attributes).sort()) {
      const value = attributes[key];
      if (key === 'xmlns' && value === namespace) continue;
      if (/^(?:on|style$|href$|xmlns)|:/i.test(key) || /[\\<>]|\/\*|(?:https?|file|data|javascript):/i.test(value) ||
          (/url\s*\(/i.test(value) && !/^url\(#[\w.-]+\)$/.test(value))) {
        throw Error('Unsupported SVG attribute: ' + key);
      }
      source += ' ' + key + '="' + quoted(value).replaceAll('\n', '&#10;').replaceAll('\t', '&#9;') + '"';
    }
    open = true;
    depth++;
  };
  parser.ontext = value => { if (depth) append(xml(value)); };
  parser.oncdata = value => append(xml(value));
  parser.oncomment = value => append('<!--' + value + '-->');
  parser.onclosetag = name => {
    source += open ? '/>' : '</' + name + '>';
    open = false;
    depth--;
  };
  parser.write(text.replace(/\r\n?/g, '\n')).close();
  if (!count || depth) throw Error('Invalid SVG source.');
  if (attrs.viewBox === undefined) {
    warnings.push(noViewBox);
    diagnostics.push('- NO_VIEWBOX: ' + noViewBox);
  }
  const svg: Svg = { source: source + '\n', count, warnings, viewBox: attrs.viewBox };
  const dimensions = attrs.width !== undefined || attrs.height !== undefined
    ? 'width ' + (attrs.width ?? '-') + ', height ' + (attrs.height ?? '-') : 'no fixed width/height';
  const top = [...children].map(([name, n]) => name + ' (' + n + ')').join(', ');
  return { svg, dimensions, top, diagnostics: diagnostics.join('\n') };
}

function describe(svg: Svg) {
  const bytes = Buffer.byteLength(svg.source);
  const size = bytes < 1024 ? bytes + ' B' : (bytes / 1024).toFixed(1) + ' KB';
  const elements = svg.count + ' element' + (svg.count === 1 ? '' : 's');
  const box = svg.viewBox !== undefined ? 'viewBox "' + svg.viewBox + '"' : 'no viewBox';
  return { bytes, size, elements, box, summary: [size, elements, box].join(', ') };
}

function action(args: Args) {
  return String(args.action ?? '').trim().toLowerCase() || 'save';
}

export function readOnlySvg(args: Args) {
  return ['check', 'preview'].includes(action(args));
}

export async function edtSvg(args: Args, ctx: ToolExecutionContext, write: RegisteredTool['execute']) {
  if (typeof args.path !== 'string' || !args.path.trim()) throw Error('`path` is required.');
  if (!args.path.toLowerCase().endsWith('.svg')) throw Error('`path` must end with ".svg".');
  const mode = action(args);
  if (!['preview', 'check', 'save'].includes(mode)) throw Error('`action` must be one of "save", "check", "preview".');
  if (!ctx.workspaceRoot) throw Error('Нет выбранного проекта.');
  const file = await edtPath(ctx.workspaceRoot, args.path);
  let text = args.content;
  if (mode === 'preview') {
    const stat = await fs.stat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw Error('The file "' + args.path + '" does not exist.');
      throw error;
    });
    if (!stat.isFile() || stat.nlink > 1 || stat.size > 65536) throw Error('Ожидается файл SVG до 64 КБ.');
    text = await fs.readFile(file, 'utf8');
  }
  if (typeof text !== 'string' || !text.trim()) throw Error('`content` is required for action "' + mode + '".');
  const info = inspect(text);
  ctx.signal?.throwIfAborted();
  if (!info) {
    if (mode === 'save') throw Error(noRoot);
    return { status: 'ok' as const, content: mode === 'check' ? noRoot :
      'The file "' + args.path + '" does not contain valid SVG and cannot be previewed.\nNo <svg> root element was found.\n' };
  }
  const { svg, dimensions, top, diagnostics } = info;
  const { elements, box, summary } = describe(svg);
  const n = svg.warnings.length;
  if (mode === 'check') {
    return { status: 'ok' as const, meta: { svg },
      content: 'SVG is valid. ' + [elements, box, dimensions, '<style>: no'].join(', ') + '.\n' +
        (top ? 'Top-level elements: ' + top + '.\n' : '') +
        (n ? n + ' issue(s) would be fixed automatically:\n' + diagnostics + '\nApply these fixes to your markup, then call Svg with action "save".'
          : 'Nothing needed fixing. Nothing was written to disk.') };
  }
  if (mode === 'preview') {
    const panel = vscode.window.createWebviewPanel('mate1c.svgPreview', path.basename(file), vscode.ViewColumn.Beside,
      { enableScripts: false, localResourceRoots: [] });
    panel.webview.html = '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:">' +
      '<img width="100%" alt="SVG" src="data:image/svg+xml;base64,' + Buffer.from(svg.source).toString('base64') + '">';
    return { status: 'ok' as const, meta: { svg }, content: 'SVG preview displayed: "' + args.path + '" (' + summary + ').' +
      (n ? '\nThe file on disk contains ' + n + ' construct(s) that were not rendered:\n' + diagnostics +
        '\nNote: `preview` does not modify the file on disk.' : '') };
  }
  const result = await write({ path: file, content: svg.source, overwrite: args.overwrite }, ctx);
  if (result.status !== 'ok') return result;
  return { ...result, meta: { ...result.meta, svg }, content: 'SVG saved: "' + args.path + '" (' + summary + ').\n' +
    (n ? n + ' issue(s) were fixed automatically before saving:\n' + diagnostics +
      '\nThe saved file contains the corrected markup. Use it as the basis for any further edit.\n' : '') + 'Preview is displayed in the chat.' };
}

function markdown(raw: string, ru: boolean, svg?: Svg) {
  const args = JSON.parse(raw);
  const mode = action(args);
  const target = String(args.path);
  const href = quoted(target.replace(/\\/g, '/').replace(/:/g, '%3A'));
  let result = mode === 'check' ? '<span style="color: gray; font-weight: bold">' + (ru ? 'Проверить SVG' : 'Check SVG') + '</span>'
    : '<a href="edt-file://' + href + '" title="' + quoted(target) + '">' + quoted(path.basename(target)) + '</a>';
  if (!svg) return result;
  const { size, bytes, elements, box } = describe(svg);
  if (mode === 'save') result += (ru ? ' сохранён ' : ' saved ') + '<span style="color: green; font-weight: bold">' + size + '</span>';
  result += '\n\n';
  if (typeof args.title === 'string' && args.title.trim()) {
    result += '<div style="font-weight:600;margin-bottom:4px;">' + quoted(args.title) + '</div>\n';
  }
  result += bytes > 65536 ? '<i>Preview omitted: ' + size + ' exceeds the inline limit of 64.0 KB.</i>' :
    '<img alt="SVG preview" style="max-width:100%;max-height:480px;height:auto;background:#ffffff;border:1px solid rgba(128,128,128,0.35);border-radius:4px;padding:4px;" src="data:image/svg+xml;base64,' +
    Buffer.from(svg.source).toString('base64') + '" />';
  result += '\n\n<span style="color:gray;opacity:0.7;font-size:0.85em;">' + quoted(box) + ' &middot; ' + elements + ' &middot; ' + size + '</span>';
  if (svg.warnings.length) result += '\n\n<div style="color:#b06000;font-weight:600;">Fixed automatically</div>\n<ul>' +
    svg.warnings.map(w => '<li>' + quoted(w) + '</li>').join('') + '</ul>';
  return result;
}

export function edtSvgResult(result: ToolContent, raw: string, durationMs: number, ru: boolean, meta?: ToolExecutionMeta): ToolContent {
  const details: Record<string, unknown> = { auto_call: result.status === 'error', duration_ms: durationMs };
  if (result.status === 'ok') details.response_markdown = markdown(raw, ru, meta?.svg);
  if (result.status === 'error') {
    if (result.content?.startsWith('The file "') && result.content.endsWith(' does not exist.')) details.response_markdown = result.content;
    else {
      details.hide_after = true;
      details.response_markdown = ru ? 'Попробуем другой способ ...' : "Let's try another way ...";
    }
  }
  return { ...result, role: 'tool', details, durationMs };
}
