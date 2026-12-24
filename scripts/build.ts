import { execFile } from 'node:child_process';
import { copyFile, cp, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';

const run = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, 'dist');
const studioDist = join(dist, 'studio');
const wasmDist = join(dist, 'wasm');
const uiDir = join(root, 'src', 'studio-ui');
const wasmSrcDir = join(root, 'src', 'wasm');
const wasmBin = join(wasmSrcDir, 'cut_studio_wasm_bg.wasm');
const tsc = join(
  dirname(fileURLToPath(new URL(import.meta.resolve('typescript/package.json')))),
  'bin',
  'tsc',
);
const geist = join(root, 'crates', 'cut-studio-core', 'assets', 'geist-latin-wght-normal.woff2');

await rm(dist, { recursive: true, force: true });

await run(process.execPath, [tsc, '-p', join(root, 'tsconfig.build.json')], { cwd: root });

await Promise.all([
  mkdir(studioDist, { recursive: true }),
  mkdir(wasmDist, { recursive: true }),
]);

await Promise.all([
  cp(wasmSrcDir, wasmDist, { recursive: true }),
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

console.log('Built cut-studio Capture SDK and Studio UI into dist/');
