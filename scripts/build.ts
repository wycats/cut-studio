import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';

const run = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, 'dist');
const studioDist = join(dist, 'studio');
const uiDir = join(root, 'src', 'studio-ui');
const wasmBin = join(root, 'src', 'wasm', 'cut_studio_wasm_bg.wasm');
const tsc = join(root, 'node_modules', '.bin', 'tsc');
const geist = fileURLToPath(
  new URL(import.meta.resolve('@fontsource-variable/geist/files/geist-latin-wght-normal.woff2')),
);

await rm(dist, { recursive: true, force: true });

await run(tsc, ['-p', join(root, 'tsconfig.build.json')], { cwd: root });
await chmod(join(dist, 'cli.js'), 0o755);

await mkdir(studioDist, { recursive: true });
await Promise.all([
  build({
    entryPoints: [join(uiDir, 'main.ts')],
    outfile: join(studioDist, 'studio.js'),
    bundle: true,
    format: 'esm',
    target: 'es2022',
  }),
  build({
    entryPoints: [join(uiDir, 'css', 'studio.css')],
    outfile: join(studioDist, 'studio.css'),
    bundle: true,
    external: ['/geist.woff2'],
  }),
  copyFile(join(uiDir, 'index.html'), join(studioDist, 'index.html')),
  copyFile(geist, join(studioDist, 'geist.woff2')),
  copyFile(wasmBin, join(studioDist, 'cut_studio_wasm_bg.wasm')),
]);

console.log('Built cut-studio into dist/');
