import type { Rect, Take } from '../schema.ts';
import { canvas } from './constants.ts';

/** Normalized 0..1 coordinates relative to the captured surface. */
export type NormalizedRect = Rect;

/** Native capture pixel coordinates (even-aligned for video crops). */
export type PixelRect = Rect;

/** Logical presentation canvas coordinates (1280×720). */
export type CanvasRect = Rect;

export interface ProjectionView {
  readonly crop: PixelRect;
  readonly viewport: CanvasRect;
}

export function easeOutCubic(t: number): number {
  return 1 - (1 - t) ** 3;
}

export function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t ** 3 : 1 - 4 * (1 - t) ** 3;
}

export function envelope(
  elapsed: number,
  duration: number,
  enterMs: number,
  exitMs: number,
  enterEase = easeOutCubic,
  exitEase = easeOutCubic,
): number {
  if (elapsed <= 0 || elapsed >= duration) return 0;

  const enter = Math.min(enterMs, duration / 2);
  const exit = Math.min(exitMs, duration / 2);
  if (elapsed < enter) return enterEase(elapsed / enter);
  if (elapsed > duration - exit) return 1 - exitEase((elapsed - duration + exit) / exit);

  return 1;
}

export function computeGeometry(
  take: Take,
  inset: number,
  focus: NormalizedRect | undefined,
  zoom: number,
): ProjectionView {
  const { width, height, deviceScaleFactor: d } = take.provenance;
  const fit = Math.min(1, canvas.width * d * inset / width, canvas.height * d * inset / height);
  const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);
  const w = even(width * fit);
  const h = even(height * fit);
  const viewport: CanvasRect = {
    x: (canvas.width - w / d) / 2,
    y: (canvas.height - h / d) / 2,
    width: w / d,
    height: h / d,
  };

  const full: PixelRect = { x: 0, y: 0, width: even(width), height: even(height) };
  if (!focus || !zoom) return { viewport, crop: full };

  // Pin the crop at attachment time: subsequent scrolling must not pan editor text.
  const ratio = Math.min(1, Math.max(fit, 1 / 1.35, focus.width, focus.height));
  const mix = (from: number, to: number) => 2 * Math.round((from + (to - from) * zoom) / 2);

  function axis(size: number, center: number) {
    const source = even(size);
    const target = even(size * ratio);
    const origin = Math.max(0, Math.min(source - target, center * size - target / 2));
    const length = mix(source, target);
    const start = Math.min(source - length, mix(0, origin));

    return { start, length };
  }

  const horizontal = axis(width, focus.x + focus.width / 2);
  const vertical = axis(height, focus.y + focus.height / 2);
  const crop: PixelRect = {
    x: horizontal.start,
    y: vertical.start,
    width: horizontal.length,
    height: vertical.length,
  };

  return { viewport, crop };
}

export function project(box: NormalizedRect, take: Take, { crop, viewport }: ProjectionView): CanvasRect {
  const { width, height } = take.provenance;
  const sx = viewport.width / crop.width;
  const sy = viewport.height / crop.height;

  return {
    x: viewport.x + (box.x * width - crop.x) * sx,
    y: viewport.y + (box.y * height - crop.y) * sy,
    width: box.width * width * sx,
    height: box.height * height * sy,
  };
}
