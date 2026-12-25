/**
 * Node.js entry point for `cut-studio`: synchronously initializes the embedded
 * `cut-studio-wasm` binary on import so Node consumers can call every core
 * function synchronously without an explicit `await initCore()`.
 */
import { readFileSync } from 'node:fs';
import { initCoreSync } from './index.ts';

initCoreSync(readFileSync(new URL('../wasm/cut_studio_wasm_bg.wasm', import.meta.url)));

export * from './index.ts';
