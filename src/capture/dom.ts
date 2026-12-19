import type { Locator } from 'playwright-core';
import { expect } from '../expect.ts';
import type { CaptureClock } from './cdp.ts';

export interface PressTarget extends CaptureClock {
  press(x: number, y: number, at: number): void;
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
