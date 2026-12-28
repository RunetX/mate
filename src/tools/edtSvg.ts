import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { edtPath } from './edtWorkspace';
import type { RegisteredTool, ToolExecutionContext } from './registry';

interface Parser {
  onopentag: (node: { name: string; attributes: Record<string, string> }) => void;
  onclosetag: () => void;
  onprocessinginstruction: (node: { name: string }) => void;
  write(text: string): Parser;
  close(): void;
}
const sax: { parser(strict: boolean, options: { strictEntities: boolean }): Parser } = require('sax');
const allowed = new Set(('svg title desc defs g path rect circle ellipse line polygon polyline text tspan ' +
  'linearGradient radialGradient stop clipPath mask marker pattern').split(' '));

// Accept only passive vector elements. The editor never interprets model markup as HTML.
function inspect(text: string) {
  if (!text.trim() || text.length > 262144 || /<!\s*(?:DOCTYPE|ENTITY)/i.test(text)) throw new Error('Invalid SVG source.');
  const parser = sax.parser(true, { strictEntities: true });
  let depth = 0, count = 0;
  const children = new Map<string, number>();
  let attrs: Record<string, string> = {};
  parser.onprocessinginstruction = node => {
    if (node.name !== 'xml' || count) throw new Error('Unsupported SVG processing instruction.');
  };
  parser.onopentag = ({ name, attributes }) => {
    if (!depth && (count || name !== 'svg')) throw new Error('Expected a single <svg> root element.');
    if (!allowed.has(name) || ++count > 5000 || depth > 64) throw new Error('Unsupported SVG element or size.');
    if (!depth) attrs = attributes;
    if (depth === 1) children.set(name, (children.get(name) ?? 0) + 1);
    for (const [key, value] of Object.entries(attributes)) {
      if (key === 'xmlns' && value === 'http://www.w3.org/2000/svg') continue;
      if (/^(?:on|style$|href$|xmlns)|:/i.test(key) || /[\\<>]|\/\*|(?:https?|file|data|javascript):/i.test(value) ||
          (/url\s*\(/i.test(value) && !/^url\(#[\w.-]+\)$/.test(value))) {
        throw new Error('Unsupported SVG attribute: ' + key);
      }
    }
    depth++;
  };
  parser.onclosetag = () => { depth--; };
  parser.write(text).close();
  if (!count || depth) throw new Error('Invalid SVG source.');
  const box = attrs.viewBox ? 'viewBox "' + attrs.viewBox + '"' : 'no viewBox';
  const size = Buffer.byteLength(text);
  const elements = count + ' element' + (count === 1 ? '' : 's') + ', ' + box;
  const dimensions = attrs.width || attrs.height ? 'width ' + (attrs.width || '-') + ', height ' + (attrs.height || '-') :
    'no fixed width/height';
  const top = [...children].map(([name, n]) => name + ' (' + n + ')').join(', ');
  return {
    summary: (size < 1024 ? size + ' B' : (size / 1024).toFixed(1) + ' KB') + ', ' + elements,
    check: 'SVG is valid. ' + elements + ', ' + dimensions + ', <style>: no.\n' +
      (top ? 'Top-level elements: ' + top + '.\n' : '') + 'Nothing needed fixing. Nothing was written to disk.',
  };
}

function action(args: Record<string, unknown>) {
  return String(args.action ?? '').trim().toLowerCase() || 'save';
}
export function readOnlySvg(args: Record<string, unknown>) {
  return ['check', 'preview'].includes(action(args));
}

export async function edtSvg(args: Record<string, unknown>, ctx: ToolExecutionContext, write: RegisteredTool['execute']) {
  if (!ctx.workspaceRoot) throw new Error('Нет выбранного проекта.');
  const file = await edtPath(ctx.workspaceRoot, args.path);
  if (!file.toLowerCase().endsWith('.svg')) throw new Error('Expected .svg file.');
  const mode = action(args);
  if (!['preview', 'check', 'save'].includes(mode)) throw new Error('Expected save, check or preview.');
  let text = args.content;
  if (mode === 'preview') {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 65536) throw new Error('Ожидается файл SVG до 64 КБ.');
    text = await fs.readFile(file, 'utf8');
  }
  if (typeof text !== 'string') throw new Error('Expected SVG content.');
  const info = inspect(text);
  ctx.signal?.throwIfAborted();
  if (mode === 'check') return { status: 'ok' as const, content: info.check };
  if (mode === 'preview') {
    const panel = vscode.window.createWebviewPanel('mate1c.svgPreview', path.basename(file), vscode.ViewColumn.Beside,
      { enableScripts: false, localResourceRoots: [] });
    panel.webview.html = '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:">' +
      '<img width="100%" alt="SVG" src="data:image/svg+xml;base64,' + Buffer.from(text).toString('base64') + '">';
    return { status: 'ok' as const, content: 'SVG preview displayed: "' + file + '" (' + info.summary + ').' };
  }
  const result = await write({ path: file, content: text, overwrite: args.overwrite }, ctx);
  return result.status !== 'ok' ? result : { ...result, content: 'SVG saved: "' + file + '" (' + info.summary + ').\n' };
}
