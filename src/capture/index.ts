/**
 * Playwright web and snapshot capture: 30 fps CDP screencast recording,
 * `[data-cut-region]` bounds sampling, and single/multi-pane Monaco code maps.
 *
 * @packageDocumentation
 * @category Packages
 */
export * from './sequence.ts';
export * from './cdp.ts';
export * from './dom.ts';
export * from './code.ts';
export * from './monaco.ts';
export * from './record.ts';
export * from './fixtures.ts';
export * from './web-scene.ts';
export * from './scene-api.ts';
export { currentIpcRecordSink } from './ipc-client.ts';
