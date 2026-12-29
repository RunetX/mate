// Check the two actual archives before handing them to the publishing job.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import JSZip from 'jszip';

const { version } = JSON.parse(await readFile('package.json', 'utf8'));
assert.match(version, /^\d+\.\d+\.\d+$/);
if (process.env.RELEASE_VERSION !== undefined) assert.equal(process.env.RELEASE_VERSION, version);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sums = [];
const bin = 'extension/dist/bin/win32-x64/';

for (const target of ['', 'win32-x64']) {
  const name = target ? `kent-${target}-${version}.vsix` : `kent-${version}.vsix`;
  const bytes = await readFile('builds/' + name);
  const archive = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const file = async path => {
    const entry = archive.file(path);
    assert(entry, `${name} missing ${path}`);
    return entry.async('nodebuffer');
  };
  const manifest = JSON.parse(await file('extension/package.json'));
  assert.equal(manifest.publisher + '.' + manifest.name, 'SemenTian.1c-mate');
  assert.equal(manifest.version, version);
  const xml = (await file('extension.vsixmanifest')).toString();
  const identity = xml.match(/<Identity\b[^>]*>/)?.[0];
  assert(identity?.includes(`Version="${version}"`));
  assert.equal(identity.match(/TargetPlatform="([^"]+)"/)?.[1] ?? '', target);
  for (const path of ['extension.js', 'webview.js', 'webview.css', 'marked-LICENSE.txt']) {
    assert((await file('extension/dist/' + path)).equals(await readFile('dist/' + path)), path);
  }
  const entries = Object.keys(archive.files);
  assert(!entries.some(n => /^extension\/(builds|test|scripts|src|node_modules|\.github|\.git)\//.test(n) ||
    /\.(map|ts|java|jar|jmod|class|env)$/i.test(n)), 'Unexpected development files in ' + name);
  assert.deepEqual(entries.filter(n => n.startsWith('extension/dist/bin/')).sort(),
    target ? [bin + 'NOTICES.txt', bin + 'cf-unwrapper.exe'] : []);
  if (target) {
    const digest = hash(await file(bin + 'cf-unwrapper.exe'));
    assert((await file(bin + 'NOTICES.txt')).includes(digest), 'Incorrect cf-unwrapper checksum');
  }
  sums.push(hash(bytes) + '  ' + name);
}
await writeFile(`builds/kent-${version}-SHA256SUMS.txt`, sums.join('\n') + '\n');
console.log(sums.join('\n'));
