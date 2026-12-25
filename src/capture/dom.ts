import type { Locator, Page } from 'playwright-core';
import type { BoundFrame } from '../core/index.ts';
import { expect } from '../expect.ts';
import type { CaptureClock, CaptureSample, Selectors } from './cdp.ts';
import { NameSchema } from './fixtures.ts';

export interface PressTarget extends CaptureClock {
  press(x: number, y: number, at: number): void;
}

export interface SamplePageBoundsOptions {
  readonly selectors?: Selectors | undefined;
  readonly dataRegions?: boolean | undefined;
  readonly guard?: ((page: Page) => Promise<void> | void) | undefined;
  /** Optional host/capability-supplied semantic region boxes resolved before `[data-cut-region]` and explicit selectors. */
  readonly extraBounds?: ((page: Page) => Promise<BoundFrame['boxes']> | BoundFrame['boxes']) | undefined;
  /** Region IDs explicitly disabled via `regions: { name: false }`. */
  readonly disabledRegions?: ReadonlySet<string> | undefined;
}

/**
 * Sample normalized bounding boxes for all visible `[data-cut-region="<id>"]`
 * HTML and SVG elements currently rendered in `page`.
 */
export async function dataRegionBounds(page: Page): Promise<BoundFrame['boxes']> {
  const sample = await samplePageBounds(page, { dataRegions: true });
  return sample.boxes;
}

/**
 * Sample normalized bounding boxes from `[data-cut-region]` elements and/or
 * explicit CSS selectors along with the page's logical viewport and DPR.
 */
export async function samplePageBounds(
  page: Page,
  options: SamplePageBoundsOptions = {},
): Promise<CaptureSample> {
  if (options.guard) {
    await options.guard(page);
  }

  const raw = await page.evaluate(({ selectors, dataRegions }) => {
    const visible = (element: Element) => {
      if (typeof element.checkVisibility === 'function') {
        if (!element.checkVisibility({ checkVisibilityCSS: true })) return false;
      }

      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const normalize = (element: Element) => {
      const rect = element.getBoundingClientRect();
      const x = Math.max(0, rect.left / innerWidth);
      const y = Math.max(0, rect.top / innerHeight);
      const width = Math.min(1, rect.right / innerWidth) - x;
      const height = Math.min(1, rect.bottom / innerHeight) - y;
      return width > 0 && height > 0 ? { x, y, width, height } : undefined;
    };

    const boxes: BoundFrame['boxes'] = {};
    const invalidRegions: string[] = [];

    if (dataRegions) {
      for (const element of Array.from(document.querySelectorAll('[data-cut-region]'))) {
        if (!visible(element)) continue;

        const id = element.getAttribute('data-cut-region')?.trim() ?? '';
        if (!id) continue;

        const box = normalize(element);
        if (!box) continue;

        if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(id)) {
          invalidRegions.push(id);
          continue;
        }

        boxes[id] = box;
      }
    }

    for (const [name, selector] of Object.entries(selectors)) {
      const item = Array.from(document.querySelectorAll(selector)).filter(visible).at(-1);
      if (!item) continue;

      const box = normalize(item);
      if (box) {
        boxes[name] = box;
      }
    }

    return {
      boxes,
      invalidRegions,
      width: innerWidth,
      height: innerHeight,
      scale: devicePixelRatio,
    };
  }, {
    selectors: options.selectors ?? {},
    dataRegions: options.dataRegions ?? false,
  });

  if (raw.invalidRegions.length) {
    throw new Error(`Invalid data-cut-region identifier(s): ${raw.invalidRegions.join(', ')}`);
  }

  const extraBoxes = options.extraBounds ? await options.extraBounds(page) : undefined;
  const merged: BoundFrame['boxes'] = {
    ...(extraBoxes ?? {}),
    ...raw.boxes,
  };

  if (options.disabledRegions?.size) {
    for (const key of options.disabledRegions) {
      delete merged[key];
    }
  }

  for (const key of Object.keys(merged)) {
    NameSchema.parse(key);
  }

  return {
    boxes: merged,
    width: raw.width,
    height: raw.height,
    scale: raw.scale,
  };
}

/**
 * Click a Playwright locator while recording the exact normalized coordinates
 * and compositor-aligned timestamp of the trusted browser `pointerdown` event.
 */
export async function trustedClick(target: Locator, recorder: PressTarget): Promise<void> {
  recorder.check();
  const pointer = await target.page().evaluateHandle(() => {
    const state = { point: null as { x: number; y: number; time: number } | null };
    const onPress = (event: Event) => {
      if (event instanceof PointerEvent && event.isTrusted) {
        state.point = {
          x: event.clientX / innerWidth,
          y: event.clientY / innerHeight,
          time: performance.timeOrigin + event.timeStamp,
        };
      }
    };

    window.addEventListener('pointerdown', onPress, true);
    return { state, remove: () => window.removeEventListener('pointerdown', onPress, true) };
  });

  try {
    recorder.check();
    await target.click();

    const point = await pointer.evaluate(handle => handle.state.point);
    expect(point, 'Missing trusted pointer press');

    const lag = performance.timeOrigin + performance.now() - point.time;
    recorder.press(point.x, point.y, Math.round(recorder.elapsed() - lag));
  } finally {
    await pointer.evaluate(handle => handle.remove());
    await pointer.dispose();
  }
}
