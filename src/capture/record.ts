import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright-core';
import {
  fps,
  type BoundFrame,
  type CodeMap,
  type EvidenceEvent,
  type JsonValue,
  type MediaScale,
  type Provenance,
} from '../core/index.ts';
import { expect } from '../expect.ts';
import type { CaptureClock, CaptureHost, Selectors } from './cdp.ts';
import type { CodeObserver } from './code.ts';
import { samplePageBounds } from './dom.ts';
import type { RecordTransport } from './ipc-client.ts';
import type { SceneRuntimeContext } from './scene-types.ts';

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

function requireRecordTransport(
  runtime: Pick<SceneRuntimeContext, 'transport'>,
  kind: 'video' | 'snapshot',
): RecordTransport {
  if (!runtime.transport) {
    const prefix = kind === 'snapshot' ? 'Snapshot scenes' : 'Scenes';
    throw new Error(
      `${prefix} must be recorded through the native \`cut-studio record <scene>\` CLI (no active IPC recording supervisor).`,
    );
  }
  return runtime.transport;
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

function sanitizeWorkerMetadata(
  metadata: Record<string, JsonValue> | undefined,
  rehearse: boolean,
): Record<string, JsonValue> | undefined {
  if (!metadata) return undefined;
  const cleaned: Record<string, JsonValue> = {};
  for (const [k, v] of Object.entries(metadata)) {
    // Rust owns `metadata.rehearse = true` when `--rehearse` is active.
    if (k === 'rehearse' && rehearse && v === true) {
      continue;
    }
    cleaned[k] = v;
  }
  return Object.keys(cleaned).length ? cleaned : undefined;
}

function parseMediaScale(scale: number): MediaScale {
  if (scale !== 1 && scale !== 2) {
    throw new Error(`Invalid capture scale ${scale} (expected 1 or 2)`);
  }
  return scale;
}

function parseMediaDimension(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 2 || value > 16384) {
    throw new Error(`Invalid capture ${label}: ${value} (expected integer in 2..=16384)`);
  }
  return value;
}

/**
 * Execute a video capture session over an active supervisor {@link RecordTransport}:
 * manages `CaptureClock`, arrival-time sync and 500 ms jitter guards, 30 Hz DOM region
 * sampling, `EvidenceRecorder` protect-window coalescing, and final evidence commit.
 */
export async function runVideoRecording(
  runtime: Pick<SceneRuntimeContext, 'transport' | 'rehearse'>,
  options: RecordTakeOptions,
): Promise<string> {
  const transport = requireRecordTransport(runtime, 'video');
  await options.preflight?.();

  const initial = await options.host.sample(options.selectors);
  const { width, height, scale } = initial;
  const deviceScaleFactor = parseMediaScale(scale);
  const nativeWidth = parseMediaDimension(width * scale, 'width');
  const nativeHeight = parseMediaDimension(height * scale, 'height');

  await transport.sendVideoStart({
    width: nativeWidth,
    height: nativeHeight,
    scale: deviceScaleFactor,
    fps,
  });

  const events: EvidenceEvent[] = [];
  const bounds: BoundFrame[] = [{ tMs: 0, boxes: initial.boxes }];
  let origin: number | undefined;
  let previous = -1;
  let seq = 0;
  let failure: unknown;
  let writing = Promise.resolve();
  let sampling = Promise.resolve();
  let active = true;
  let activeProtectReason: string | undefined;
  let lastClosedProtectReason: string | undefined;

  const fail = (error: unknown) => {
    failure ??= error;
  };

  const clock = {
    elapsed(): number {
      expect(origin, 'No compositor frame');
      return Math.max(0, Math.floor(options.host.now() - origin));
    },
    check(): void {
      if (failure) throw failure;
      transport.checkAbort();
    },
  };

  async function sample() {
    while (active && !failure) {
      transport.checkAbort();
      const start = options.host.now();
      const next = await options.host.sample(options.selectors);
      if (width !== next.width || height !== next.height || scale !== next.scale) {
        throw new Error('Stage geometry changed during capture');
      }

      const tMs = clock.elapsed();
      if (tMs > (bounds.at(-1)?.tMs ?? 0)) {
        bounds.push({ tMs, boxes: next.boxes });
      }

      await delay(Math.max(0, 1000 / fps - (options.host.now() - start)));
    }
  }

  let endMs = 0;
  try {
    await options.host.start((png, timestamp) => {
      const arrived = options.host.now();
      if (Math.abs(arrived - timestamp) > 10_000) {
        fail(new Error('Compositor clock out of sync'));
        return Promise.reject(failure);
      }
      if (previous >= 0 && timestamp + 500 < previous) {
        fail(new Error('Compositor clock moved backwards'));
        return Promise.reject(failure);
      }

      const monotonic = previous >= 0 ? Math.max(previous, timestamp) : timestamp;
      origin ??= monotonic;
      previous = monotonic;
      const elapsedMs = monotonic - origin;
      const frameSeq = ++seq;

      writing = writing.then(async () => {
        if (failure) return;
        await transport.sendFrame(frameSeq, elapsedMs, png);
      }).catch(fail);

      return writing;
    }, fail);

    const deadline = performance.now() + 10_000;
    while (origin === undefined) {
      clock.check();
      if (performance.now() > deadline) {
        throw new Error('Timed out waiting for first PNG');
      }
      await delay(10);
    }

    sampling = sample().catch(fail);
    await options.perform({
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
        const prevEvent = events.at(-1);
        if (
          prevEvent?.kind === 'protect-end'
          && lastClosedProtectReason === reason
          && at - prevEvent.at <= 25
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
    });

    endMs = clock.elapsed();
  } finally {
    active = false;
    try {
      await options.host.stop();
    } finally {
      await Promise.all([writing, sampling]);
    }
  }

  clock.check();
  const code = await resolveCodeMap(options.codeObserver);
  const metadata = sanitizeWorkerMetadata(options.provenance.metadata, runtime.rehearse);

  await transport.sendEvidence({
    events,
    bounds,
    ...(code ? { code } : {}),
    ...(metadata ? { metadata } : {}),
    ...(options.provenance.build ? { build: options.provenance.build } : {}),
  });

  const finalEndMs = Math.max(endMs, previous - (origin ?? 0));
  await transport.sendCommit({ kind: 'video', endMs: finalEndMs });

  const result = await transport.waitResult();
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.pin;
}

/**
 * Execute a high-DPI still snapshot capture session over an active supervisor
 * {@link RecordTransport}.
 */
export async function runSnapshotRecording(
  runtime: Pick<SceneRuntimeContext, 'transport' | 'rehearse'>,
  options: RecordSnapshotOptions,
): Promise<string> {
  const transport = requireRecordTransport(runtime, 'snapshot');
  if (!options.page && !options.capture) {
    throw new Error('Snapshot capture requires either a Playwright page or a custom capture callback.');
  }

  await options.preflight?.();
  await options.prepare?.();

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
    scale = parseMediaScale(captured.scale);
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
    scale = parseMediaScale(sampled.scale);
    const dims = readPngDimensions(image);
    width = dims?.width ?? Math.round(sampled.width * scale);
    height = dims?.height ?? Math.round(sampled.height * scale);
    boxes = sampled.boxes;
  }

  const code = await resolveCodeMap(options.codeObserver);
  const metadata = sanitizeWorkerMetadata(options.provenance.metadata, runtime.rehearse);

  await transport.sendSnapshot(
    {
      file,
      width,
      height,
      scale,
      durationMs: options.durationMs ?? 5000,
    },
    image,
  );

  await transport.sendEvidence({
    events: [],
    bounds: [{ tMs: 0, boxes }],
    ...(code ? { code } : {}),
    ...(metadata ? { metadata } : {}),
    ...(options.provenance.build ? { build: options.provenance.build } : {}),
  });

  await transport.sendCommit({ kind: 'snapshot' });
  const result = await transport.waitResult();
  if (!result.ok) {
    throw new Error(result.message);
  }
  return result.pin;
}
