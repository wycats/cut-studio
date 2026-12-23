import { execFile } from 'node:child_process';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

const run = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const outDir = join(root, 'src', 'wasm');

await run(
  'cargo',
  [
    'build',
    '--target',
    'wasm32-unknown-unknown',
    '--profile',
    'wasm-release',
    '-p',
    'cut-studio-wasm',
  ],
  { cwd: root },
);

const { stdout: metaJson } = await run('cargo', ['metadata', '--format-version', '1', '--no-deps'], {
  cwd: root,
});
const { target_directory: targetDirectory } = JSON.parse(metaJson) as { target_directory: string };
const wasmInput = join(
  targetDirectory,
  'wasm32-unknown-unknown',
  'wasm-release',
  'cut_studio_wasm.wasm',
);

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

await run('wasm-bindgen', [wasmInput, '--target', 'web', '--out-dir', outDir], { cwd: root });
// Remove wasm-bindgen's generated .gitignore/package.json so src/wasm/ stays a clean workspace module.
await Promise.all([
  rm(join(outDir, '.gitignore'), { force: true }),
  rm(join(outDir, 'package.json'), { force: true }),
]);

const wasmOut = join(outDir, 'cut_studio_wasm_bg.wasm');
const [{ size: rawBytes }, bytes] = await Promise.all([stat(wasmOut), readFile(wasmOut)]);
const gzBytes = gzipSync(bytes, { level: 9 }).length;

console.log(
  `Built cut-studio-wasm into src/wasm/ (${(rawBytes / 1024).toFixed(1)} KB raw, ${(gzBytes / 1024).toFixed(1)} KB gzipped)`,
);
