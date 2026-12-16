// Builds the gated portal for Freebuff Sites into site-dist/.
// Usage: npm run build:site
import { build } from 'esbuild';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'site-dist');
const assets = path.join(dist, 'assets');

await rm(dist, { recursive: true, force: true });
await mkdir(assets, { recursive: true });

await build({
  entryPoints: [path.join(root, 'site', 'worker.js')],
  outfile: path.join(dist, 'worker.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  conditions: ['workerd', 'worker', 'browser'],
  logLevel: 'info',
});

await cp(path.join(root, 'site', 'index.html'), path.join(assets, 'index.html'));
await cp(path.join(root, 'public', 'favicon.svg'), path.join(assets, 'favicon.svg'));

const manifest = {
  entrypoint: 'worker.js',
  compatibilityDate: '2026-12-16',
  modules: [{ name: 'worker.js', type: 'esm', path: 'site-dist/worker.js' }],
  assetsDirectory: 'site-dist/assets',
  spa: false,
};
await writeFile(path.join(root, 'site.manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
console.log('Built site-dist/ and site.manifest.json');
