import type { Page } from 'playwright-core';
import type {
  BoundFrame,
  CodeMap,
  Provenance,
} from '../core/index.ts';
import type { CaptureClock, CaptureHost, Selectors } from './cdp.ts';
import type { CodeObserver } from './code.ts';
import { currentIpcRecordSink } from './ipc-client.ts';

export interface EvidenceRecorder extends CaptureClock {
  mark(name: string, label?: string): void;
  waitStart(reason: string): void;
  waitEnd(): void;
  protectStart(reason: string): void;
  protectEnd(): void;
  press(x: number, y: number, at: number): void;
}

export interface RecordTakeOptions {
  root: string;
  scene: string;
  host: CaptureHost;
  selectors: Selectors;
  preflight?: () => Promise<void>;
  perform: (recorder: EvidenceRecorder) => Promise<void>;
  provenance: Omit<Provenance, 'recordedAt'> & { recordedAt?: string };
  codeObserver?: CodeObserver | (() => Promise<CodeMap | undefined>);
}

export interface SnapshotCaptureResult {
  readonly image: Buffer;
  readonly file?: 'capture.png' | 'capture.svg' | undefined;
  readonly width: number;
  readonly height: number;
  readonly scale: 1 | 2;
  readonly boxes?: BoundFrame['boxes'] | undefined;
}

export interface RecordSnapshotOptions {
  root: string;
  scene: string;
  page?: Page | undefined;
  capture?: (() => Promise<SnapshotCaptureResult>) | undefined;
  selectors?: Selectors | undefined;
  dataRegions?: boolean | undefined;
  extraBounds?: ((page: Page) => Promise<BoundFrame['boxes']> | BoundFrame['boxes']) | undefined;
  disabledRegions?: ReadonlySet<string> | undefined;
  durationMs?: number | undefined;
  preflight?: (() => Promise<void>) | undefined;
  prepare?: (() => Promise<void>) | undefined;
  provenance: Omit<Provenance, 'recordedAt'> & { recordedAt?: string };
  codeObserver?: CodeObserver | (() => Promise<CodeMap | undefined>) | undefined;
}

export async function recordTake(options: RecordTakeOptions): Promise<string> {
  const ipcSink = currentIpcRecordSink();
  if (!ipcSink) {
    throw new Error(
      'Scenes must be recorded through the native `cut-studio record <scene>` CLI (no active IPC recording supervisor).',
    );
  }

  return ipcSink.recordVideo(options);
}

export async function recordSnapshot(options: RecordSnapshotOptions): Promise<string> {
  const ipcSink = currentIpcRecordSink();
  if (!ipcSink) {
    throw new Error(
      'Snapshot scenes must be recorded through the native `cut-studio record <scene>` CLI (no active IPC recording supervisor).',
    );
  }

  return ipcSink.recordSnapshot(options);
}
