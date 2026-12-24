import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import {
  MediaScaleSchema,
  NameSchema,
  StillMediaSchema,
  TakeManifestV2Schema,
  TakeSchema,
  type BoundFrame,
  type CodeMap,
  type EvidenceEvent,
  type PresentationPolicy,
  type Provenance,
} from '../core/index.ts';
import { capture, type CaptureClock, type CaptureHost, type Selectors } from './cdp.ts';
import type { CodeObserver } from './code.ts';
import { samplePageBounds } from './dom.ts';
import { currentIpcRecordSink } from './ipc-client.ts';
import { ffmpeg, type Encoder } from './sequence.ts';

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
  encoder?: Encoder;
  selectors: Selectors;
  preflight?: () => Promise<void>;
  perform: (recorder: EvidenceRecorder) => Promise<void>;
  provenance: Omit<Provenance, 'recordedAt'> & { recordedAt?: string };
  policy?: PresentationPolicy;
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
  policy?: PresentationPolicy | undefined;
  codeObserver?: CodeObserver | (() => Promise<CodeMap | undefined>) | undefined;
}

function rows(data: readonly unknown[]) {
  return data.map(row => JSON.stringify(row) + '\n').join('');
}

async function resolveCodeMap(
  observer: RecordTakeOptions['codeObserver'],
): Promise<CodeMap | undefined> {
  if (!observer) return undefined;
  return typeof observer === 'function' ? observer() : observer.observe();
}

function readPngDimensions(png: Buffer): { width: number; height: number } | undefined {
  if (png.length < 24) return undefined;
  if (png[0] !== 0x89 || png[1] !== 0x50 || png[2] !== 0x4e || png[3] !== 0x47) return undefined;
  return {
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
  };
}

export async function recordTake(options: RecordTakeOptions): Promise<string> {
  const ipcSink = currentIpcRecordSink();
  if (ipcSink) {
    return ipcSink.recordVideo(options);
  }

  const sceneId = NameSchema.parse(options.scene);
  await options.preflight?.();

  const id = randomUUID();
  const parent = join(options.root, 'takes', sceneId);
  await mkdir(parent, { recursive: true, mode: 0o700 });

  const directory = await mkdtemp(join(parent, '.recording-'));
  try {
    const events: EvidenceEvent[] = [];
    const encoder = options.encoder ?? ffmpeg;
    let activeProtectReason: string | undefined;
    let lastClosedProtectReason: string | undefined;

    const { media, bounds } = await capture(
      options.host,
      encoder,
      directory,
      options.selectors,
      clock => options.perform({
        ...clock,
        mark(name, label) {
          clock.check();
          lastClosedProtectReason = undefined;
          events.push({
            kind: 'marker',
            at: clock.elapsed(),
            name,
            ...(label !== undefined ? { label } : {}),
          });
        },
        waitStart(reason) {
          clock.check();
          lastClosedProtectReason = undefined;
          events.push({ kind: 'wait-start', at: clock.elapsed(), reason });
        },
        waitEnd() {
          clock.check();
          lastClosedProtectReason = undefined;
          events.push({ kind: 'wait-end', at: clock.elapsed() });
        },
        protectStart(reason) {
          clock.check();
          const at = clock.elapsed();
          const previous = events.at(-1);
          if (
            previous?.kind === 'protect-end'
            && lastClosedProtectReason === reason
            && at - previous.at <= 25
          ) {
            events.pop();
            activeProtectReason = reason;
            lastClosedProtectReason = undefined;
            return;
          }
          activeProtectReason = reason;
          lastClosedProtectReason = undefined;
          events.push({ kind: 'protect-start', at, reason });
        },
        protectEnd() {
          clock.check();
          lastClosedProtectReason = activeProtectReason;
          activeProtectReason = undefined;
          events.push({ kind: 'protect-end', at: clock.elapsed() });
        },
        press(x, y, at) {
          lastClosedProtectReason = undefined;
          const clamped = Math.max(events.at(-1)?.at ?? 0, Math.min(at, clock.elapsed()));
          events.push({ kind: 'press', at: clamped, x, y });
        },
      }),
    );

    const code = await resolveCodeMap(options.codeObserver);
    const manifest = TakeManifestV2Schema.parse({
      schemaVersion: 2,
      media,
      provenance: {
        ...options.provenance,
        recordedAt: options.provenance.recordedAt ?? new Date().toISOString(),
      },
      ...(options.policy ? { policy: options.policy } : {}),
    });

    const take = TakeSchema.parse({
      ...manifest,
      events,
      bounds,
      ...(code ? { code } : {}),
    });

    const encodedFile = await stat(join(directory, take.media.file));
    if (!encodedFile.isFile() || !encodedFile.size) {
      throw new Error('Missing encoded capture');
    }

    await writeFile(join(directory, 'events.jsonl'), rows(take.events));
    await writeFile(join(directory, 'bounds.jsonl'), rows(take.bounds));
    await writeFile(join(directory, 'take.json'), JSON.stringify(manifest, null, 2) + '\n');
    if (take.code) {
      await writeFile(join(directory, 'code.json'), JSON.stringify(take.code, null, 2) + '\n');
    }

    await rename(directory, join(parent, id));
    return `${sceneId}@${id}`;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * Capture a single high-DPI still take (`capture.png` or `capture.svg`) along with
 * `bounds.jsonl` (`tMs: 0`) and optional `code.json`, without running FFmpeg or a screencast.
 */
export async function recordSnapshot(options: RecordSnapshotOptions): Promise<string> {
  const ipcSink = currentIpcRecordSink();
  if (ipcSink) {
    return ipcSink.recordSnapshot(options);
  }

  const sceneId = NameSchema.parse(options.scene);
  if (!options.page && !options.capture) {
    throw new Error('recordSnapshot requires either a Playwright page or a custom capture callback.');
  }

  await options.preflight?.();
  await options.prepare?.();

  const id = randomUUID();
  const parent = join(options.root, 'takes', sceneId);
  await mkdir(parent, { recursive: true, mode: 0o700 });

  const directory = await mkdtemp(join(parent, '.recording-'));
  try {
    let image: Buffer;
    let file: 'capture.png' | 'capture.svg';
    let width: number;
    let height: number;
    let scale: 1 | 2;
    let boxes: BoundFrame['boxes'];

    if (options.capture) {
      const captured = await options.capture();
      image = captured.image;
      file = captured.file ?? 'capture.png';
      width = captured.width;
      height = captured.height;
      scale = MediaScaleSchema.parse(captured.scale);
      boxes = captured.boxes ?? {};
    } else {
      const page = options.page!;
      const sampled = await samplePageBounds(page, {
        selectors: options.selectors,
        dataRegions: options.dataRegions,
        extraBounds: options.extraBounds,
        disabledRegions: options.disabledRegions,
      });
      image = await page.screenshot({ type: 'png' });
      file = 'capture.png';
      scale = MediaScaleSchema.parse(sampled.scale);
      const dims = readPngDimensions(image);
      width = dims?.width ?? Math.round(sampled.width * scale);
      height = dims?.height ?? Math.round(sampled.height * scale);
      boxes = sampled.boxes;
    }

    const media = StillMediaSchema.parse({
      kind: 'still',
      file,
      width,
      height,
      scale,
      durationMs: options.durationMs ?? 5000,
    });

    const code = await resolveCodeMap(options.codeObserver);
    const manifest = TakeManifestV2Schema.parse({
      schemaVersion: 2,
      media,
      provenance: {
        ...options.provenance,
        recordedAt: options.provenance.recordedAt ?? new Date().toISOString(),
      },
      ...(options.policy ? { policy: options.policy } : {}),
    });

    const bounds: BoundFrame[] = [{ tMs: 0, boxes }];
    const take = TakeSchema.parse({
      ...manifest,
      events: [],
      bounds,
      ...(code ? { code } : {}),
    });

    await writeFile(join(directory, take.media.file), image);
    const written = await stat(join(directory, take.media.file));
    if (!written.isFile() || !written.size) {
      throw new Error('Missing snapshot capture');
    }

    await writeFile(join(directory, 'events.jsonl'), '');
    await writeFile(join(directory, 'bounds.jsonl'), rows(take.bounds));
    await writeFile(join(directory, 'take.json'), JSON.stringify(manifest, null, 2) + '\n');
    if (take.code) {
      await writeFile(join(directory, 'code.json'), JSON.stringify(take.code, null, 2) + '\n');
    }

    await rename(directory, join(parent, id));
    return `${sceneId}@${id}`;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
