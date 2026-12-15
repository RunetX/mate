import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createVSIX } from '@vscode/vsce';

const [target, source = process.env.CF_UNWRAPPER_ROOT] = process.argv.slice(2);
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
mkdirSync('builds', { recursive: true });

function bundleUnwrapper() {
  if (target !== 'win32-x64' || !source) {
    throw new Error('npm run package:win32-x64 -- <путь к репозиторию cf-unwrapper>');
  }
  const manifest = resolve(source, 'Cargo.toml');
  const triple = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host: (\S+)/m)?.[1];
  if (!triple?.startsWith('x86_64-pc-windows-')) {
    throw new Error('Для этой сборки нужен Rust для Windows x64.');
  }
  const cargoDir = resolve('builds', 'rust');
  const args = ['--locked', '--manifest-path', manifest];
  execFileSync('cargo', ['build', ...args, '--bin', 'cf-unwrapper', '--release',
    '--target', triple, '--target-dir', cargoDir], { stdio: 'inherit' });
  const exe = join(cargoDir, triple, 'release', 'cf-unwrapper.exe');
  const digest = createHash('sha256').update(readFileSync(exe)).digest('hex');

  // Use the license files from the exact sources selected by Cargo.lock.
  const metadata = JSON.parse(execFileSync('cargo', [
    'metadata', ...args, '--offline', '--format-version', '1', '--filter-platform', triple,
  ], { encoding: 'utf8' }));
  const notices = [
    'Развертка (cf-unwrapper) — https://github.com/RunetX/cf-unwrapper',
    'cf-unwrapper.exe SHA-256 ' + digest,
    readFileSync(join(source, 'LICENSE'), 'utf8'),
    'Infactum/onec_dtools',
    readFileSync(join(source, 'crates/cf-unwrapper/licenses/onec_dtools-MIT.txt'), 'utf8'),
  ];
  for (const pkg of metadata.packages.filter(p => p.source)) {
    const dir = dirname(pkg.manifest_path);
    const file = ['LICENSE-MIT', 'LICENSE-MIT.md', 'LICENSE.md', 'LICENSE']
      .map(name => join(dir, name)).find(name => existsSync(name));
    if (!file) throw new Error('Не найдена лицензия ' + pkg.name);
    notices.push(pkg.name + ' ' + pkg.version, readFileSync(file, 'utf8'));
    if (pkg.name === 'libz-sys') {
      notices.push('zlib', readFileSync(join(dir, 'src/zlib/LICENSE'), 'utf8'));
    }
  }

  const bin = 'dist/bin/' + target;
  mkdirSync(bin, { recursive: true });
  copyFileSync(exe, bin + '/cf-unwrapper.exe');
  writeFileSync(bin + '/NOTICES.txt', notices.join('\n\n'));

  // A subsequent universal build must never inherit the native binary.
  const ignoreFile = 'builds/.vscodeignore-' + target;
  writeFileSync(ignoreFile, readFileSync('.vscodeignore', 'utf8') +
    '\n!' + bin + '/cf-unwrapper.exe\n!' + bin + '/NOTICES.txt\n');
  return ignoreFile;
}

await createVSIX({
  dependencies: false,
  packagePath: 'builds/kent-' + (target ? target + '-' : '') + version + '.vsix',
  target,
  ignoreFile: target ? bundleUnwrapper() : undefined,
});
