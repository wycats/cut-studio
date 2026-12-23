import { access, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect } from '../expect.ts';

export const sampleRoot = fileURLToPath(new URL('../../sample/', import.meta.url));
export const geist = new URL(
  import.meta.resolve('@fontsource-variable/geist/files/geist-latin-wght-normal.woff2'),
);

async function exists(url: URL): Promise<boolean> {
  try {
    await access(url);
    return true;
  } catch {
    return false;
  }
}

export async function loadStudioAssets(): Promise<Map<string, [string, Uint8Array]>> {
  const prebuilt = new URL('../studio/', import.meta.url);
  if (
    await exists(new URL('studio.js', prebuilt)) &&
    await exists(new URL('studio.css', prebuilt)) &&
    await exists(new URL('cut_studio_wasm_bg.wasm', prebuilt))
  ) {
    const [html, css, js, font, wasm] = await Promise.all([
      readFile(new URL('index.html', prebuilt)),
      readFile(new URL('studio.css', prebuilt)),
      readFile(new URL('studio.js', prebuilt)),
      readFile(new URL('geist.woff2', prebuilt)),
      readFile(new URL('cut_studio_wasm_bg.wasm', prebuilt)),
    ]);

    return new Map<string, [string, Uint8Array]>([
      ['/', ['text/html; charset=utf-8', html]],
      ['/studio.css', ['text/css', css]],
      ['/studio.js', ['text/javascript', js]],
      ['/geist.woff2', ['font/woff2', font]],
      ['/cut_studio_wasm_bg.wasm', ['application/wasm', wasm]],
    ]);
  }

  const { build } = await import('esbuild');
  const ui = new URL('../studio-ui/', import.meta.url);
  const wasmFile = new URL('../wasm/cut_studio_wasm_bg.wasm', import.meta.url);
  const [jsBuild, cssBuild, html, font, wasm] = await Promise.all([
    build({
      entryPoints: [fileURLToPath(new URL('main.ts', ui))],
      bundle: true,
      write: false,
      format: 'esm',
      target: 'es2022',
    }),
    build({
      entryPoints: [fileURLToPath(new URL('css/studio.css', ui))],
      bundle: true,
      write: false,
      external: ['/geist.woff2'],
    }),
    readFile(new URL('index.html', ui)),
    readFile(geist),
    readFile(wasmFile),
  ]);

  const jsBundle = jsBuild.outputFiles[0];
  const cssBundle = cssBuild.outputFiles[0];
  expect(jsBundle, 'No studio JS bundle');
  expect(cssBundle, 'No studio CSS bundle');

  return new Map<string, [string, Uint8Array]>([
    ['/', ['text/html; charset=utf-8', html]],
    ['/studio.css', ['text/css', cssBundle.contents]],
    ['/studio.js', ['text/javascript', jsBundle.contents]],
    ['/geist.woff2', ['font/woff2', font]],
    ['/cut_studio_wasm_bg.wasm', ['application/wasm', wasm]],
  ]);
}
