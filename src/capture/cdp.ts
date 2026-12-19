import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { CDPSession, Page } from 'playwright-core';
import {
  MediaScaleSchema,
  VideoMediaSchema,
  fps,
  type BoundFrame,
  type VideoMedia,
} from '../core/index.ts';
import { expect } from '../expect.ts';
import { Sequence, type Encoder } from './sequence.ts';

export type Selectors = Readonly<Record<string, string>>;

export interface CaptureSample {
  boxes: BoundFrame['boxes'];
  scale: number;
  width: number;
  height: number;
}

export interface CaptureHost {
  now(): number;
  start(frame: (png: Buffer, timestamp: number) => Promise<void>, fail: (error: unknown) => void): Promise<void>;
  stop(): Promise<void>;
  sample(selectors: Selectors): Promise<CaptureSample>;
}

export interface CaptureClock {
  elapsed(): number;
  check(): void;
}

export interface CdpCaptureOptions {
  /** Optional guard run before each DOM sample (for example, rejecting unexpected dialogs). */
  guard?: (page: Page) => Promise<void> | void;
}

export function cdpCapture(page: Page, cdp: CDPSession, options: CdpCaptureOptions = {}): CaptureHost {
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
          ? performance.now()
          : metadata.timestamp * 1000 - performance.timeOrigin;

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
      if (options.guard) {
        await options.guard(page);
      }

      return page.evaluate(tracked => {
        const visible = (element: Element) => element.checkVisibility({ checkVisibilityCSS: true });
        const boxes: BoundFrame['boxes'] = {};

        for (const [name, selector] of Object.entries(tracked)) {
          const item = Array.from(document.querySelectorAll(selector)).filter(visible).at(-1);
          if (!item) continue;

          const rect = item.getBoundingClientRect();
          const x = Math.max(0, rect.left / innerWidth);
          const y = Math.max(0, rect.top / innerHeight);
          const width = Math.min(1, rect.right / innerWidth) - x;
          const height = Math.min(1, rect.bottom / innerHeight) - y;
          if (width > 0 && height > 0) {
            boxes[name] = { x, y, width, height };
          }
        }

        return { boxes, width: innerWidth, height: innerHeight, scale: devicePixelRatio };
      }, selectors);
    },
  };
}

export async function capture(
  host: CaptureHost,
  encoder: Encoder,
  directory: string,
  selectors: Selectors,
  perform: (clock: CaptureClock) => Promise<void>,
): Promise<{ bounds: BoundFrame[]; media: VideoMedia }> {
  const initial = await host.sample(selectors);
  const { width, height, scale } = initial;
  const deviceScaleFactor = MediaScaleSchema.parse(scale);
  const nativeWidth = VideoMediaSchema.shape.width.parse(width * scale);
  const nativeHeight = VideoMediaSchema.shape.height.parse(height * scale);
  const sequence = new Sequence(join(directory, 'frames'));
  await mkdir(sequence.directory);

  const bounds: BoundFrame[] = [{ tMs: 0, boxes: initial.boxes }];
  let failure: unknown;
  let writing = Promise.resolve();
  let sampling = Promise.resolve();
  let active = true;

  const fail = (error: unknown) => {
    failure ??= error;
  };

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
      if (tMs > (bounds.at(-1)?.tMs ?? 0)) {
        bounds.push({ tMs, boxes: next.boxes });
      }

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
        if (Math.abs(arrived - timestamp) > 10_000) {
          throw new Error('Compositor clock out of sync');
        }

        await sequence.frame(png, timestamp, nativeWidth, nativeHeight);
      }).catch(fail);

      return writing;
    }, fail);

    const deadline = performance.now() + 10_000;
    while (sequence.origin === undefined) {
      clock.check();
      if (performance.now() > deadline) {
        throw new Error('Timed out waiting for first PNG');
      }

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
      kind: 'video',
      file: 'capture.mp4',
      width: Math.ceil(nativeWidth / 2) * 2,
      height: Math.ceil(nativeHeight / 2) * 2,
      scale: deviceScaleFactor,
      fps,
      frameCount: sequence.count,
    },
  };
}
