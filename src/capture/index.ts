/**
 * Playwright web and snapshot scene authoring SDK: declarative `web.scene` and
 * `web.snapshot` factories, `[data-cut-region]` bounds sampling, trusted clicks,
 * fixture schemas, and single/multi-pane Monaco code maps.
 *
 * @packageDocumentation
 * @category Packages
 */
export * from './scene-types.ts';
export type {
  CommitMessage,
  EvidenceMessage,
  RecordTransport,
  ResultMessage,
  SnapshotHeader,
  VideoStartMessage,
} from './ipc-client.ts';
export * from './cdp.ts';
export * from './dom.ts';
export * from './code.ts';
export * from './monaco.ts';
export type {
  EvidenceRecorder,
  RecordSnapshotOptions,
  RecordTakeOptions,
  SnapshotCaptureResult,
} from './record.ts';
export * from './fixtures.ts';
export type {
  PageCodeObserver,
  WebSceneContext,
  WebSceneDefinition,
  WebSceneRunOverrides,
  WebSceneSetupResult,
  WebSnapshotDefinition,
  WebSnapshotRunOverrides,
} from './web-scene.ts';
export * from './scene-api.ts';
