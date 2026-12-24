import { AsyncLocalStorage } from 'node:async_hooks';
import { createConnection, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  MediaScaleSchema,
  VideoMediaSchema,
  fps,
  type BoundFrame,
  type CodeMap,
  type EvidenceEvent,
  type JsonValue,
  type Provenance,
} from '../core/index.ts';
import { expect } from '../expect.ts';
import type { InstalledExtension } from '../vscode/extensions.ts';
import { samplePageBounds } from './dom.ts';
import type { RecordSnapshotOptions, RecordTakeOptions } from './record.ts';

export const PROTOCOL_VERSION = 1;
const MAX_IPC_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_EVIDENCE_BATCH_BYTES = 4 * 1024 * 1024;
const MAX_IN_FLIGHT_FRAMES = 2;

export const FrameKind = {
  Hello: 1,
  Config: 2,
  VideoStart: 3,
  Frame: 4,
  FrameAck: 5,
  Snapshot: 6,
  Evidence: 7,
  Commit: 8,
  Abort: 9,
  Result: 10,
} as const;

export type FrameKindValue = (typeof FrameKind)[keyof typeof FrameKind];

export interface HelloMessage {
  protocolVersion: number;
  sdkVersion?: string;
  cliVersion?: string;
  runtime?: string;
}

export interface StageHandleConfig {
  profile: string;
  cdpUrl: string;
  browserPath: string;
  workspace: string;
  appContentsPath: string;
  vsixSha256: string | null;
  vscodeVersion: string;
  extensions: InstalledExtension[];
  bundledExtensions?: InstalledExtension[];
  buildScope: string;
  settings: Record<string, unknown>;
}

export interface ConfigMessage {
  sceneId: string;
  modulePath: string;
  profile?: string;
  root: string;
  fixturesDir: string;
  fixtureDefault?: string;
  fixtureOverride?: string;
  rehearse: boolean;
  cdp?: string;
  stageHandle?: StageHandleConfig;
}

export interface VideoStartMessage {
  width: number;
  height: number;
  scale: 1 | 2;
  fps: number;
}

export interface FrameAckMessage {
  seq: number;
}

export interface SnapshotHeader {
  file: 'capture.png' | 'capture.svg';
  width: number;
  height: number;
  scale: 1 | 2;
  durationMs: number;
}

export interface EvidenceMessage {
  events?: EvidenceEvent[];
  bounds?: BoundFrame[];
  code?: CodeMap;
  metadata?: Record<string, JsonValue>;
  build?: NonNullable<Provenance['build']>;
}

export type CommitMessage =
  | { kind: 'video'; endMs: number }
  | { kind: 'snapshot' };

export interface AbortMessage {
  message: string;
  code?: string;
}

export type ResultMessage =
  | { ok: true; pin: string }
  | { ok: false; message: string };

interface RawFrame {
  kind: number;
  payload: Buffer;
}

export class IpcClient {
  private readonly socket: Socket;
  private buffer: Buffer = Buffer.alloc(0);
  private readonly incoming: RawFrame[] = [];
  private readonly messageWaiters: Array<{
    resolve: (frame: RawFrame) => void;
    reject: (err: Error) => void;
  }> = [];
  private readonly ackWaiters = new Map<
    number,
    { resolve: () => void; reject: (err: Error) => void }
  >();
  private readonly receivedAcks = new Set<number>();
  private inFlight = 0;
  private readonly capacityWaiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
  }> = [];
  private abortedError: Error | undefined;
  private closed = false;

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.on('data', chunk => this.onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    socket.on('error', err => this.failAll(err instanceof Error ? err : new Error(String(err))));
    socket.on('close', () => {
      this.closed = true;
      this.failAll(new Error('IPC connection closed unexpectedly'));
    });
  }

  static connect(ipcPath: string): Promise<IpcClient> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(ipcPath);
      const onError = (err: Error) => {
        socket.removeListener('connect', onConnect);
        reject(err);
      };
      const onConnect = () => {
        socket.removeListener('error', onError);
        resolve(new IpcClient(socket));
      };
      socket.once('error', onError);
      socket.once('connect', onConnect);
    });
  }

  checkAbort(): void {
    if (this.abortedError) {
      throw this.abortedError;
    }
  }

  private failAll(error: Error): void {
    this.abortedError ??= error;
    while (this.messageWaiters.length) {
      this.messageWaiters.shift()!.reject(this.abortedError);
    }
    for (const waiter of this.ackWaiters.values()) {
      waiter.reject(this.abortedError);
    }
    this.ackWaiters.clear();
    while (this.capacityWaiters.length) {
      this.capacityWaiters.shift()!.reject(this.abortedError);
    }
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;

    while (this.buffer.length >= 4) {
      const bodyLen = this.buffer.readUInt32BE(0);
      if (bodyLen === 0 || bodyLen > MAX_IPC_FRAME_BYTES) {
        this.failAll(new Error(`Invalid IPC frame length: ${bodyLen}`));
        this.socket.destroy();
        return;
      }
      if (this.buffer.length < 4 + bodyLen) {
        return;
      }

      const kind = this.buffer.readUInt8(4);
      const payload = Buffer.from(this.buffer.subarray(5, 4 + bodyLen));
      this.buffer = this.buffer.subarray(4 + bodyLen);

      if (kind === FrameKind.Abort) {
        let msg = 'Recording aborted by supervisor';
        try {
          const parsed = JSON.parse(payload.toString('utf8')) as AbortMessage;
          if (parsed.message) msg = parsed.message;
        } catch {
          // Use default abort message.
        }
        this.failAll(new Error(msg));
        continue;
      }

      if (kind === FrameKind.FrameAck) {
        const ack = JSON.parse(payload.toString('utf8')) as FrameAckMessage;
        this.inFlight = Math.max(0, this.inFlight - 1);
        const waiter = this.ackWaiters.get(ack.seq);
        if (waiter) {
          this.ackWaiters.delete(ack.seq);
          waiter.resolve();
        } else {
          this.receivedAcks.add(ack.seq);
        }
        if (this.inFlight < MAX_IN_FLIGHT_FRAMES && this.capacityWaiters.length) {
          this.capacityWaiters.shift()!.resolve();
        }
        continue;
      }

      const nextWaiter = this.messageWaiters.shift();
      if (nextWaiter) {
        nextWaiter.resolve({ kind, payload });
      } else {
        this.incoming.push({ kind, payload });
      }
    }
  }

  private writeEnvelope(kind: FrameKindValue, payload: Buffer): Promise<void> {
    this.checkAbort();
    if (this.closed) {
      return Promise.reject(new Error('IPC connection is closed'));
    }
    const header = Buffer.allocUnsafe(5);
    header.writeUInt32BE(1 + payload.length, 0);
    header.writeUInt8(kind, 4);
    const framed = Buffer.concat([header, payload]);

    return new Promise((resolve, reject) => {
      this.socket.write(framed, err => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  private writeJson(kind: FrameKindValue, data: unknown): Promise<void> {
    return this.writeEnvelope(kind, Buffer.from(JSON.stringify(data), 'utf8'));
  }

  private nextFrame(): Promise<RawFrame> {
    if (this.incoming.length) {
      return Promise.resolve(this.incoming.shift()!);
    }
    if (this.abortedError) {
      return Promise.reject(this.abortedError);
    }
    return new Promise((resolve, reject) => {
      this.messageWaiters.push({ resolve, reject });
    });
  }

  async sendHello(msg: HelloMessage): Promise<void> {
    await this.writeJson(FrameKind.Hello, msg);
  }

  async readHello(): Promise<HelloMessage> {
    const frame = await this.nextFrame();
    if (frame.kind !== FrameKind.Hello) {
      throw new Error(`Expected Hello frame, got kind ${frame.kind}`);
    }
    return JSON.parse(frame.payload.toString('utf8')) as HelloMessage;
  }

  async readConfig(): Promise<ConfigMessage> {
    const frame = await this.nextFrame();
    if (frame.kind !== FrameKind.Config) {
      throw new Error(`Expected Config frame, got kind ${frame.kind}`);
    }
    return JSON.parse(frame.payload.toString('utf8')) as ConfigMessage;
  }

  async sendVideoStart(msg: VideoStartMessage): Promise<void> {
    await this.writeJson(FrameKind.VideoStart, msg);
  }

  async sendFrame(seq: number, elapsedMs: number, pngBytes: Buffer): Promise<void> {
    this.checkAbort();
    while (this.inFlight >= MAX_IN_FLIGHT_FRAMES) {
      await new Promise<void>((resolve, reject) => {
        this.capacityWaiters.push({ resolve, reject });
      });
      this.checkAbort();
    }

    const header = Buffer.allocUnsafe(20);
    header.writeBigUInt64BE(BigInt(seq), 0);
    header.writeDoubleBE(elapsedMs, 8);
    header.writeUInt32BE(pngBytes.length, 16);
    const payload = Buffer.concat([header, pngBytes]);

    this.inFlight += 1;
    const ackPromise = this.receivedAcks.delete(seq)
      ? Promise.resolve()
      : new Promise<void>((resolve, reject) => {
          this.ackWaiters.set(seq, { resolve, reject });
        });

    await this.writeEnvelope(FrameKind.Frame, payload);
    await ackPromise;
  }

  async sendSnapshot(header: SnapshotHeader, bytes: Buffer): Promise<void> {
    const headerJson = Buffer.from(JSON.stringify(header), 'utf8');
    const lenBuf = Buffer.allocUnsafe(4);
    lenBuf.writeUInt32BE(headerJson.length, 0);
    await this.writeEnvelope(FrameKind.Snapshot, Buffer.concat([lenBuf, headerJson, bytes]));
  }

  async sendEvidence(msg: EvidenceMessage, maxBatchBytes = MAX_EVIDENCE_BATCH_BYTES): Promise<void> {
    const events = msg.events ?? [];
    const bounds = msg.bounds ?? [];
    const hasExtras = msg.code !== undefined || msg.metadata !== undefined || msg.build !== undefined;

    // Fast path for ordinary small evidence payloads.
    if (events.length <= 64 && bounds.length <= 64) {
      const encoded = Buffer.from(JSON.stringify(msg), 'utf8');
      if (encoded.length <= maxBatchBytes) {
        await this.writeEnvelope(FrameKind.Evidence, encoded);
        return;
      }
    }

    if (hasExtras) {
      await this.writeJson(FrameKind.Evidence, {
        ...(msg.code !== undefined ? { code: msg.code } : {}),
        ...(msg.metadata !== undefined ? { metadata: msg.metadata } : {}),
        ...(msg.build !== undefined ? { build: msg.build } : {}),
      });
    }

    await this.sendEvidenceArray('events', events, maxBatchBytes);
    await this.sendEvidenceArray('bounds', bounds, maxBatchBytes);
  }

  private async sendEvidenceArray<K extends 'events' | 'bounds'>(
    key: K,
    items: NonNullable<EvidenceMessage[K]>,
    maxBatchBytes: number,
  ): Promise<void> {
    if (items.length === 0) return;

    const prefix = Buffer.from(`{"${key}":[`, 'utf8');
    const suffix = Buffer.from(']}', 'utf8');
    const comma = Buffer.from(',', 'utf8');
    const overhead = prefix.length + suffix.length;

    let chunks: Buffer[] = [prefix];
    let byteLen = overhead;
    let count = 0;

    const flush = async () => {
      if (count === 0) return;
      chunks.push(suffix);
      await this.writeEnvelope(FrameKind.Evidence, Buffer.concat(chunks));
      chunks = [prefix];
      byteLen = overhead;
      count = 0;
    };

    for (const item of items) {
      const serialized = Buffer.from(JSON.stringify(item), 'utf8');
      const added = serialized.length + (count > 0 ? 1 : 0);
      if (count > 0 && byteLen + added > maxBatchBytes) {
        await flush();
      }
      if (count > 0) {
        chunks.push(comma);
        byteLen += 1;
      }
      chunks.push(serialized);
      byteLen += serialized.length;
      count += 1;
    }

    await flush();
  }

  async sendCommit(msg: CommitMessage): Promise<void> {
    await this.writeJson(FrameKind.Commit, msg);
  }

  async sendAbort(message: string, code?: string): Promise<void> {
    if (this.closed) return;
    try {
      await this.writeJson(FrameKind.Abort, {
        message,
        ...(code !== undefined ? { code } : {}),
      });
    } catch {
      // Ignore write failures when tearing down an aborted connection.
    }
  }

  async waitResult(): Promise<ResultMessage> {
    const frame = await this.nextFrame();
    if (frame.kind !== FrameKind.Result) {
      throw new Error(`Expected Result frame, got kind ${frame.kind}`);
    }
    return JSON.parse(frame.payload.toString('utf8')) as ResultMessage;
  }

  close(): void {
    this.closed = true;
    this.socket.end();
  }
}

export interface IpcRecordSink {
  recordVideo(options: RecordTakeOptions): Promise<string>;
  recordSnapshot(options: RecordSnapshotOptions): Promise<string>;
}

const IPC_RECORD_STORAGE_KEY = Symbol.for('cut-studio.ipcRecordSink');
const globalRecordStorage = globalThis as {
  [IPC_RECORD_STORAGE_KEY]?: AsyncLocalStorage<IpcRecordSink>;
};
const ipcRecordStorage = (
  globalRecordStorage[IPC_RECORD_STORAGE_KEY] ??= new AsyncLocalStorage<IpcRecordSink>()
);

export function currentIpcRecordSink(): IpcRecordSink | undefined {
  return ipcRecordStorage.getStore();
}

export function withIpcRecordSink<T>(sink: IpcRecordSink, fn: () => Promise<T>): Promise<T> {
  return ipcRecordStorage.run(sink, fn);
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

export function createIpcRecordSink(client: IpcClient, rehearse: boolean): IpcRecordSink {
  return {
    async recordVideo(options: RecordTakeOptions): Promise<string> {
      await options.preflight?.();

      const initial = await options.host.sample(options.selectors);
      const { width, height, scale } = initial;
      const deviceScaleFactor = MediaScaleSchema.parse(scale);
      const nativeWidth = VideoMediaSchema.shape.width.parse(width * scale);
      const nativeHeight = VideoMediaSchema.shape.height.parse(height * scale);

      await client.sendVideoStart({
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
          client.checkAbort();
        },
      };

      async function sample() {
        while (active && !failure) {
          client.checkAbort();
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
            await client.sendFrame(frameSeq, elapsedMs, png);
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
      const metadata = sanitizeWorkerMetadata(options.provenance.metadata, rehearse);

      await client.sendEvidence({
        events,
        bounds,
        ...(code ? { code } : {}),
        ...(metadata ? { metadata } : {}),
        ...(options.provenance.build ? { build: options.provenance.build } : {}),
      });

      const finalEndMs = Math.max(endMs, previous - (origin ?? 0));
      await client.sendCommit({ kind: 'video', endMs: finalEndMs });

      const result = await client.waitResult();
      if (!result.ok) {
        throw new Error(result.message);
      }
      return result.pin;
    },

    async recordSnapshot(options: RecordSnapshotOptions): Promise<string> {
      if (!options.page && !options.capture) {
        throw new Error('recordSnapshot requires either a Playwright page or a custom capture callback.');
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

      const code = await resolveCodeMap(options.codeObserver);
      const metadata = sanitizeWorkerMetadata(options.provenance.metadata, rehearse);

      await client.sendSnapshot(
        {
          file,
          width,
          height,
          scale,
          durationMs: options.durationMs ?? 5000,
        },
        image,
      );

      await client.sendEvidence({
        events: [],
        bounds: [{ tMs: 0, boxes }],
        ...(code ? { code } : {}),
        ...(metadata ? { metadata } : {}),
        ...(options.provenance.build ? { build: options.provenance.build } : {}),
      });

      await client.sendCommit({ kind: 'snapshot' });
      const result = await client.waitResult();
      if (!result.ok) {
        throw new Error(result.message);
      }
      return result.pin;
    },
  };
}
