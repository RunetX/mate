import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { edtSvg, edtSvgResult } from '../src/tools/edtSvg';
import type { RegisteredTool } from '../src/tools/registry';

vi.mock('vscode', () => ({ workspace: { textDocuments: [] }, window: {} }));

const ctx = { workspaceRoot: os.tmpdir() };
const file = path.join(ctx.workspaceRoot, 'kent-svg-test.svg');
const neverWrite = vi.fn<RegisteredTool['execute']>(async () => { throw Error('Unexpected write'); });

it.each([
  '<svg><script/></svg>',
  '<svg><foreignObject/></svg>',
  '<svg><path fill="url(https://example.test/x)"/></svg>',
  '<svg><path fill="url(&#x66;ile:///example)"/></svg>',
  '<svg onload="x"/>',
  '<svg><image href="data:text/html,example"/></svg>',
  '<svg><style>@import "example";</style></svg>',
  '<svg><text style="color:red">text</text></svg>',
  '<!DOCTYPE svg><svg/>',
  '<?xml-stylesheet href="example"?><svg/>',
])('keeps the passive SVG allowlist for both check and save (%s)', async content => {
  for (const action of ['check', 'save']) {
    await expect(edtSvg({ action, path: file, content }, ctx, neverWrite)).rejects.toThrow();
  }
  expect(neverWrite).not.toHaveBeenCalled();
});

it('escapes a title, text and quoted attributes and attaches only the accepted source', async () => {
  const input = { path: file, action: 'check', title: '<tag attr="&">', content:
    '<svg viewBox="0 0 1 1"><text id="a&quot;b">&lt;tag&gt; &amp; текст</text></svg>' };
  const { meta, ...output } = await edtSvg(input, ctx, neverWrite);
  const result = edtSvgResult({ ...output, tool_call_id: 'id' }, JSON.stringify(input), 3, true, meta);
  expect(result.content).toContain('MISSING_XMLNS_FIXED');
  const markdown = String(result.details?.response_markdown);
  expect(markdown).toContain('&lt;tag attr=&quot;&amp;&quot;&gt;');
  expect(markdown).not.toContain('<tag');
  const encoded = /base64,([^"]+)"/.exec(markdown)?.[1] ?? '';
  expect(Buffer.from(encoded, 'base64').toString()).toBe('<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><text id="a&quot;b">&lt;tag&gt; &amp; текст</text></svg>\n');
  expect(neverWrite).not.toHaveBeenCalled();
});

it('uses the byte size to omit an oversized inline image', async () => {
  const input = { path: file, action: 'check', content: '<svg><text>' + 'Я'.repeat(33000) + '</text></svg>' };
  const { meta, ...output } = await edtSvg(input, ctx, neverWrite);
  const result = edtSvgResult({ ...output, tool_call_id: 'id' }, JSON.stringify(input), 3, true, meta);
  expect(result.details?.response_markdown).toContain('exceeds the inline limit of 64.0 KB');
  expect(result.details?.response_markdown).not.toContain('base64,');
});

it('keeps user refusal and cancellation, including for repaired input', async () => {
  const reject = vi.fn<RegisteredTool['execute']>(async () => ({ status: 'rejected', content: 'cancelled' }));
  const input = { path: file, content: '<svg/>' };
  const result = await edtSvg(input, ctx, reject);
  expect(result).toEqual({ status: 'rejected', content: 'cancelled' });
  expect(reject.mock.calls[0][0].content).toBe('<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>\n');
  await expect(edtSvg(input, { ...ctx, signal: AbortSignal.abort() }, neverWrite)).rejects.toThrow();
  await expect(edtSvg({ ...input, path: '../outside.svg' }, ctx, neverWrite)).rejects.toThrow();
  expect(neverWrite).not.toHaveBeenCalled();
});

it('refuses to display a preview of a hard link to another folder', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kent-svg-link-'));
  try {
    const workspaceRoot = path.join(dir, 'project');
    await fs.mkdir(workspaceRoot);
    const source = path.join(dir, 'original.svg');
    const link = path.join(workspaceRoot, 'copy.svg');
    await fs.writeFile(source, '<svg><text>private</text></svg>');
    await fs.link(source, link);
    await expect(edtSvg({ action: 'preview', path: link }, { workspaceRoot }, neverWrite))
      .rejects.toThrow('Ожидается файл SVG');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
