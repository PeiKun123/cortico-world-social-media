import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tsImport } from 'tsx/esm/api';
import { build } from 'esbuild';
// Cortico caches each version/filename for a year, including local rebuilds.
const root = new URL('../', import.meta.url);
const manifest = new URL('package.json', root);
const original = await readFile(manifest, 'utf8');
const pkg = JSON.parse(original);
await mkdir(new URL('dist/', root), { recursive: true });
const { outputFiles } = await build({
  entryPoints: ['src/webui/client.ts'],
  outfile: 'dist/surf.js',
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  legalComments: 'none',
  write: false,
});
for (const [key, ext] of [['webUiClient', 'js'], ['webUiStyle', 'css']]) {
  const bytes = outputFiles.find(output => output.path.endsWith('.' + ext)).contents;
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  const file = 'dist/surf-' + hash + '.' + ext;
  const index = pkg.files.indexOf(pkg.cortico[key]);
  if (index < 0) throw Error('Missing package files entry for ' + key);
  await writeFile(new URL(file, root), bytes);
  pkg.files[index] = pkg.cortico[key] = file;
}
const updated = JSON.stringify(pkg, null, 2) + '\n';
if (updated !== original) await writeFile(manifest, updated);

// Use the same dry export as Cortico so the catalog includes the environment prompt.
const { SOCIALMEDIA } = await tsImport('../src/definition.ts', import.meta.url);
const { exportDescribe } = await tsImport('cortico/extensions/describe-export.ts', import.meta.url);
const scratchDir = await mkdtemp(join(tmpdir(), 'socialmedia-describe-'));
try {
  const packageDir = fileURLToPath(new URL('..', import.meta.url));
  const describe = await exportDescribe('world', SOCIALMEDIA, { packageDir, scratchDir });
  if (!describe) throw Error('SocialMediaWorld has no catalog description.');
  await writeFile(new URL('../describe.json', import.meta.url), JSON.stringify(describe, null, 2) + '\n');
} finally {
  await rm(scratchDir, { recursive: true, force: true });
}
