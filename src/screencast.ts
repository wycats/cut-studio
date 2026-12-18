import { execFile } from 'node:child_process';
import { link, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { expect } from './expect.ts';
import type { StageSession } from './stage.ts';
import { TakeProvenanceSchema, type TakeBoundFrame } from './schema.ts';
import { fps } from './timeline.ts';

const run = promisify(execFile);
export type Selectors = Readonly<Record<string, string>>;

export interface CaptureHost {
  now(): number;
  start(frame: (png: Buffer, timestamp: number) => Promise<void>, fail: (error: unknown) => void): Promise<void>;
  stop(): Promise<void>;
  sample(selectors: Selectors): Promise<{
    boxes: TakeBoundFrame['boxes'];
    scale: number;
    width: number;
    height: number;
  }>;
}

export interface Encoder {
  encode(sequence: string, output: string, count: number): Promise<void>;
}

export const ffmpeg: Encoder = {
  async encode(sequence, output, count) {
    await run('ffmpeg', [
      '-nostdin', '-loglevel', 'error', '-xerror', '-framerate', String(fps), '-i', sequence,
      '-frames:v', String(count), '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14',
      '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', output,
    ], { timeout: 30 * 60 * 1000 });

    const { stdout } = await run('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=nb_frames,avg_frame_rate',
      '-of', 'csv=p=0', output,
    ]);
    if (stdout.trim() !== `${fps}/1,${count}`) throw new Error('Incomplete CFR capture');
  },
};

export function workbenchCapture({ page, cdp }: StageSession): CaptureHost {
  let listener: (event: {
    data: string;
    sessionId: number;
    metadata: { timestamp?: number };
  }) => void;
  return {
    now: () => performance.now(),
    async start(frame, fail) {
      listener = ({ data, metadata, sessionId }) => {
        const timestamp = metadata.timestamp === undefined
          ? performance.now() : metadata.timestamp * 1000 - performance.timeOrigin;
        frame(Buffer.from(data, 'base64'), timestamp)
          .then(() => cdp.send('Page.screencastFrameAck', { sessionId }))
          .catch(fail);
      };
      cdp.on('Page.screencastFrame', listener);
      await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
    },
    async stop() {
      cdp.off('Page.screencastFrame', listener);
      await cdp.send('Page.stopScreencast');
    },
    async sample(selectors) {
      return page.evaluate(tracked => {
        const visible = (element: Element) => element.checkVisibility({ checkVisibilityCSS: true });
        const blockers = document.querySelectorAll(
          '.monaco-dialog-box, [role="alertdialog"], [role="dialog"], .notifications-toasts.visible, ' +
          '.chat-welcome-view button, .chat-welcome-view .monaco-button, [aria-label^="Sign in to"]',
        );
        if (Array.from(blockers).some(visible)) throw new Error('Unexpected dialog, notification or sign-in');

        const boxes: TakeBoundFrame['boxes'] = {};
        for (const [name, selector] of Object.entries(tracked)) {
          const item = Array.from(document.querySelectorAll(selector)).filter(visible).at(-1);
          if (!item) continue;

          const rect = item.getBoundingClientRect();
          const x = Math.max(0, rect.left / innerWidth);
          const y = Math.max(0, rect.top / innerHeight);
          const width = Math.min(1, rect.right / innerWidth) - x;
          const height = Math.min(1, rect.bottom / innerHeight) - y;
          if (width > 0 && height > 0) boxes[name] = { x, y, width, height };
        }

        return { boxes, width: innerWidth, height: innerHeight, scale: devicePixelRatio };
      }, selectors);
    },
  };
}

export interface CaptureClock {
  elapsed(): number;
  check(): void;
}

// A compositor only emits changed frames. Hold each PNG up to (but not including)
// the next presentation timestamp. Quantize the timeline once, not each gap.
class Sequence {
  readonly directory: string;
  origin: number | undefined;
  count = 0;
  previous = -1;
  image: Buffer | undefined;
  source: string | undefined;

  constructor(directory: string) {
    this.directory = directory;
  }

  async frame(png: Buffer, timestamp: number, width: number, height: number) {
    if (png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height) {
      throw new Error('Capture resolution differs from native viewport');
    }
    // CDP compositor wall-clock timestamps can jitter backwards slightly (e.g. NTP/display-vsync step).
    if (timestamp + 500 < this.previous) throw new Error('Compositor clock moved backwards');
    const monotonic = Math.max(timestamp, this.previous);

    this.origin ??= monotonic;
    this.previous = monotonic;
    await this.flush(monotonic - this.origin);
    this.image = png;
    this.source = undefined;
  }

  async flush(endMs: number) {
    const frames = Math.ceil(endMs * fps / 1000);
    while (this.count < frames) {
      const path = join(this.directory, `${this.count}.png`);
      if (this.source) {
        await link(this.source, path);
      } else {
        expect(this.image, 'Missing screencast frame');
        await writeFile(path, this.image, { flag: 'wx' });
        this.source = path;
      }

      this.count++;
    }
  }
}

export async function capture(
  host: CaptureHost,
  encoder: Encoder,
  directory: string,
  selectors: Selectors,
  perform: (clock: CaptureClock) => Promise<void>,
) {
  const initial = await host.sample(selectors);
  const { width, height, scale } = initial;
  const deviceScaleFactor = TakeProvenanceSchema.shape.deviceScaleFactor.parse(scale);
  const nativeWidth = TakeProvenanceSchema.shape.width.parse(width * scale);
  const nativeHeight = TakeProvenanceSchema.shape.height.parse(height * scale);
  const sequence = new Sequence(join(directory, 'frames'));
  await mkdir(sequence.directory);

  const bounds: TakeBoundFrame[] = [{ schemaVersion: 1, tMs: 0, boxes: initial.boxes }];
  let failure: unknown;
  let writing = Promise.resolve();
  let sampling = Promise.resolve();
  let active = true;
  const fail = (error: unknown) => { failure ??= error; };
  const clock: CaptureClock = {
    elapsed() {
      expect(sequence.origin, 'No compositor frame');
      return Math.max(0, Math.floor(host.now() - sequence.origin));
    },
    check() {
      if (failure) throw failure;
    },
  };

  async function sample() {
    while (active && !failure) {
      const start = host.now();
      const next = await host.sample(selectors);
      if (width !== next.width || height !== next.height || scale !== next.scale) {
        throw new Error('Stage geometry changed during capture');
      }

      const tMs = clock.elapsed();
      if (tMs > (bounds.at(-1)?.tMs ?? 0)) bounds.push({ schemaVersion: 1, tMs, boxes: next.boxes });

      await delay(Math.max(0, 1000 / fps - (host.now() - start)));
    }
  }

  let endMs = 0;
  try {
    await host.start((png, timestamp) => {
      // Check compositor clock sync on arrival, before any disk-write queueing delay.
      const arrived = host.now();
      writing = writing.then(async () => {
        if (failure) return;
        if (Math.abs(arrived - timestamp) > 10_000) throw new Error('Compositor clock out of sync');

        await sequence.frame(png, timestamp, nativeWidth, nativeHeight);
      }).catch(fail);
      return writing;
    }, fail);

    const deadline = performance.now() + 10_000;
    while (sequence.origin === undefined) {
      clock.check();
      if (performance.now() > deadline) throw new Error('Timed out waiting for first PNG');

      await delay(10);
    }

    sampling = sample().catch(fail);
    await perform(clock);
    // Stamp the capture endpoint on the capture clock before draining disk writes.
    endMs = clock.elapsed();
  } finally {
    active = false;
    try {
      await host.stop();
    } finally {
      await Promise.all([writing, sampling]);
    }
  }

  clock.check();
  await sequence.flush(Math.max(endMs, sequence.previous - (sequence.origin ?? 0)) + 1);
  await encoder.encode(join(sequence.directory, '%d.png'), join(directory, 'capture.mp4'), sequence.count);
  await rm(sequence.directory, { recursive: true });

  return {
    bounds,
    media: {
      kind: 'video' as const,
      file: 'capture.mp4' as const,
      width: Math.ceil(nativeWidth / 2) * 2,
      height: Math.ceil(nativeHeight / 2) * 2,
      scale: deviceScaleFactor,
      fps,
      frameCount: sequence.count,
    },
  };
}
