import type { CDPSession, Page } from 'playwright-core';
import type { BoundFrame } from '../core/index.ts';
import { samplePageBounds } from './dom.ts';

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
  /** When true, also auto-discovers visible `[data-cut-region="<id>"]` elements into `bounds.jsonl`. */
  dataRegions?: boolean | undefined;
  /** Optional host/capability semantic region sampler resolved before discovery and explicit selectors. */
  extraBounds?: ((page: Page) => Promise<BoundFrame['boxes']> | BoundFrame['boxes']) | undefined;
  /** Region IDs explicitly disabled for this scene. */
  disabledRegions?: ReadonlySet<string> | undefined;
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
    sample(selectors) {
      return samplePageBounds(page, {
        selectors,
        dataRegions: options.dataRegions,
        guard: options.guard,
        extraBounds: options.extraBounds,
        disabledRegions: options.disabledRegions,
      });
    },
  };
}
