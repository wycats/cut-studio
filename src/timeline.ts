import { expect } from '@workspace/utils/expect';
import {
  previewLabel,
  type Clip,
  type CutManifest,
  type Interval,
  type Rect,
  type Take,
  type TakeCodeMap,
  type Takes,
  type TakeBoundFrame,
  type TakeEvent,
} from './schema.ts';

export const canvas = { width: 1280, height: 720 };
export const fps = 30;

export interface ChapterItem {
  readonly clipIndex: number;
  readonly title: string;
  readonly state: 'done' | 'current' | 'upcoming';
}

export interface TimelineFrameState {
  clipIndex: number;
  take: string;
  sourceMs: number;
  outputMs: number;
  accelerated: boolean;
  inset: number;
  tint: Clip['tint'];
  boundary: string | null;
  chapter: string | null;
  chapterSubtitle: string | null;
  toc: readonly ChapterItem[] | null;
  chapterOpacity: number;
  caption: string | null;
  captionOpacity: number;
  captionOffsetY: number;
  viewport: Rect;
  crop: Rect;
  spotlight: Rect | null;
  spotlightRects: readonly Rect[] | null;
  spotlightOpacity: number;
  ring: {
    x: number;
    y: number;
    progress: number;
    radius: number;
    opacity: number;
    dotOpacity: number;
  } | null;
}

function contains(span: Interval, t: number) {
  return span.startMs <= t && t < span.endMs;
}

export function latencyWindows(events: TakeEvent[]): Interval[] {
  const windows: Interval[] = [];
  let protectedSpan = false;
  let startMs: number | undefined;

  for (const { event, tMs } of events) {
    if (event === 'latency-end' && startMs !== undefined && tMs > startMs) {
      windows.push({ startMs, endMs: tMs });
    }

    // Any intervening transition breaks evidence of uninterrupted waiting.
    startMs = undefined;
    if (event === 'approval-visible' || event === 'approved' || event === 'verification-started') {
      protectedSpan = true;
    } else if (event === 'verified') {
      protectedSpan = false;
    } else if (event === 'latency-start' && !protectedSpan) {
      startMs = tMs;
    }
  }

  return windows;
}

export function takeFor(takes: Takes, pin: string) {
  const take = takes[pin];
  expect(take, `Missing take: ${pin}`);

  return take;
}

export function validateCut(cut: CutManifest, takes: Takes) {
  const scales = new Set<number>();
  for (const clip of cut.clips) {
    const take = takeFor(takes, clip.take);
    const { durationMs, buildTarget, deviceScaleFactor } = take.provenance;
    scales.add(deviceScaleFactor);

    if (buildTarget === 'internal-preview' && (clip.boundary !== previewLabel || clip.tint !== 'preview')) {
      throw new Error('Internal preview requires its disclosure and preview tint');
    }

    const spans = [...clip.captions, ...clip.punches, ...clip.spotlights, ...clip.compression];
    if (spans.some(span => span.endMs > durationMs)) {
      throw new Error('Interval exceeds take duration');
    }

    const windows = latencyWindows(take.events);
    for (const span of clip.compression) {
      if (!windows.some(w => span.startMs >= w.startMs && span.endMs <= w.endMs)) {
        throw new Error('Compress only uninterrupted model or network latency');
      }
    }

    for (const span of [...clip.punches, ...clip.spotlights]) {
      if (!targetBoxAt(take, span.target, span.startMs)) {
        throw new Error(`Missing target at start: ${span.target}`);
      }
    }
  }

  if (scales.size > 1) throw new Error('Use a single device scale per cut');
}

export function sourceToOutput(clip: Clip, sourceMs: number) {
  let output = clip.chapter?.durationMs ?? 0;
  let previous = 0;
  for (const { startMs, endMs, rate } of clip.compression) {
    if (sourceMs < startMs) break;

    const end = Math.min(sourceMs, endMs);
    output += startMs - previous + (end - startMs) / rate;
    previous = end;
  }

  return output + (sourceMs - previous);
}

export function chapterOutline(cut: CutManifest, current: number, title: string) {
  const items: ChapterItem[] = [];
  for (const [index, clip] of cut.clips.entries()) {
    if (index === current) {
      items.push({ clipIndex: index, title, state: 'current' });
    } else if (clip.chapter) {
      items.push({
        clipIndex: index,
        title: clip.chapter.title,
        state: index < current ? 'done' : 'upcoming',
      });
    }
  }

  return items.length >= 2 ? items : null;
}

function outputToSource(clip: Clip, localMs: number) {
  let sourceMs = localMs - (clip.chapter?.durationMs ?? 0);
  if (sourceMs < 0) return { sourceMs: 0, accelerated: false, chapter: clip.chapter?.title ?? null };

  for (const { startMs, endMs, rate } of clip.compression) {
    if (sourceMs < startMs) break;

    const duration = (endMs - startMs) / rate;
    if (sourceMs < startMs + duration) {
      return { sourceMs: startMs + (sourceMs - startMs) * rate, accelerated: true, chapter: null };
    }

    sourceMs += endMs - startMs - duration;
  }

  return { sourceMs, accelerated: false, chapter: null };
}

export function layout(cut: CutManifest, takes: Takes) {
  let durationMs = 0;
  const clips = cut.clips.map((clip, clipIndex) => {
    const take = takeFor(takes, clip.take);
    const offset = durationMs;
    durationMs += sourceToOutput(clip, take.provenance.durationMs);

    return { clip, clipIndex, take, offset, end: durationMs };
  });

  return { clips, durationMs };
}

function preceding(rows: { tMs: number }[], t: number) {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const row = rows[mid];
    expect(row, 'Missing timeline row');

    if (row.tMs <= t) lo = mid + 1;
    else hi = mid;
  }

  return lo - 1;
}

export interface LineRangeTarget {
  startLine: number;
  startCol?: number;
  endLine: number;
  endCol?: number;
}

export function parseLineTarget(target: string): LineRangeTarget | undefined {
  const match = /^lines:([1-9]\d{0,5})(?::([1-9]\d{0,4}))?(?:-([1-9]\d{0,5})(?::([1-9]\d{0,4}))?)?$/.exec(target);
  if (!match) return;

  const startLine = Number(match[1]);
  const startCol = match[2] ? Number(match[2]) : undefined;
  const endLine = match[3] ? Number(match[3]) : startLine;
  const endCol = match[4] ? Number(match[4]) : (match[3] ? undefined : startCol);
  if (endLine < startLine) return;
  if (endLine === startLine && startCol !== undefined && endCol !== undefined && endCol < startCol) return;

  return {
    startLine,
    endLine,
    ...(startCol !== undefined ? { startCol } : {}),
    ...(endCol !== undefined ? { endCol } : {}),
  };
}

export function codeLinesBox(code: TakeCodeMap, startLine: number, endLine: number): Rect | undefined {
  const matched = code.lines.filter(entry => entry.line >= startLine && entry.line <= endLine);
  if (!matched.length) return;

  const top = Math.min(...matched.map(entry => entry.y));
  const bottom = Math.max(...matched.map(entry => entry.y + entry.height));
  if (bottom <= top) return;

  return { x: code.x, y: top, width: code.width, height: bottom - top };
}

export function codeRangeBoxes(code: TakeCodeMap, range: LineRangeTarget): Rect[] | undefined {
  const matched = code.lines.filter(entry => entry.line >= range.startLine && entry.line <= range.endLine);
  if (!matched.length) return;

  const hasCols = (range.startCol !== undefined || range.endCol !== undefined) && code.charWidth !== undefined;
  if (!hasCols) {
    const whole = codeLinesBox(code, range.startLine, range.endLine);
    return whole ? [whole] : undefined;
  }

  const originX = code.textX ?? code.x;
  const cw = code.charWidth!;
  const maxX = code.x + code.width;
  const boxes: Rect[] = [];

  for (const entry of matched) {
    const text = entry.text ?? '';
    const lineLen = Math.max(1, text.length);
    const leadingSpaces = text.length - text.trimStart().length;
    const isStart = entry.line === range.startLine;
    const isEnd = entry.line === range.endLine;

    const fromCol = isStart && range.startCol !== undefined
      ? range.startCol
      : Math.min(lineLen, leadingSpaces + 1);
    const toCol = isEnd && range.endCol !== undefined
      ? range.endCol
      : lineLen;

    const clampedFrom = Math.max(1, fromCol);
    const clampedTo = Math.max(clampedFrom, toCol);
    const x = Math.max(code.x, Math.min(maxX - cw, originX + (clampedFrom - 1) * cw));
    const right = Math.min(maxX, originX + clampedTo * cw);
    const width = Math.max(cw, right - x);
    boxes.push({ x, y: entry.y, width, height: entry.height });
  }

  return boxes.length ? boxes : undefined;
}

export function unionRects(rects: readonly Rect[]): Rect | undefined {
  if (!rects.length) return;

  const left = Math.min(...rects.map(r => r.x));
  const top = Math.min(...rects.map(r => r.y));
  const right = Math.max(...rects.map(r => r.x + r.width));
  const bottom = Math.max(...rects.map(r => r.y + r.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function targetBoxesAt(take: Take, target: string, t: number): Rect[] | undefined {
  const range = parseLineTarget(target);
  if (range) {
    return take.code ? codeRangeBoxes(take.code, range) : undefined;
  }

  const single = boxAt(take.bounds, target, t);
  return single ? [single] : undefined;
}

export function targetBoxAt(take: Take, target: string, t: number): Rect | undefined {
  const boxes = targetBoxesAt(take, target, t);
  return boxes ? unionRects(boxes) : undefined;
}

export function boxAt(frames: TakeBoundFrame[], target: string, t: number): Rect | undefined {
  const index = preceding(frames, t);
  const before = frames[index];
  if (!before || !Object.hasOwn(before.boxes, target)) return;

  const a = before.boxes[target];
  const after = frames[index + 1];
  if (!a || !after || !Object.hasOwn(after.boxes, target)) return a;

  const b = after.boxes[target];
  expect(b, 'Missing interpolation target');

  const ratio = (t - before.tMs) / (after.tMs - before.tMs);
  const mix = (key: keyof Rect) => a[key] + ratio * (b[key] - a[key]);

  return { x: mix('x'), y: mix('y'), width: mix('width'), height: mix('height') };
}

export function project(
  box: Rect,
  take: Take,
  { crop, viewport }: Pick<TimelineFrameState, 'crop' | 'viewport'>,
): Rect {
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

function easeOutCubic(t: number) {
  return 1 - (1 - t) ** 3;
}

function easeInOutCubic(t: number) {
  return t < 0.5 ? 4 * t ** 3 : 1 - 4 * (1 - t) ** 3;
}

function envelope(
  elapsed: number,
  duration: number,
  enterMs: number,
  exitMs: number,
  enterEase = easeOutCubic,
  exitEase = easeOutCubic,
) {
  if (elapsed <= 0 || elapsed >= duration) return 0;

  const enter = Math.min(enterMs, duration / 2);
  const exit = Math.min(exitMs, duration / 2);
  if (elapsed < enter) return enterEase(elapsed / enter);
  if (elapsed > duration - exit) return 1 - exitEase((elapsed - duration + exit) / exit);

  return 1;
}

function geometry(take: Take, inset: number, focus: Rect | undefined, zoom: number) {
  const { width, height, deviceScaleFactor: d } = take.provenance;
  const fit = Math.min(1, canvas.width * d * inset / width, canvas.height * d * inset / height);
  const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);
  const w = even(width * fit);
  const h = even(height * fit);
  const viewport = {
    x: (canvas.width - w / d) / 2,
    y: (canvas.height - h / d) / 2,
    width: w / d,
    height: h / d,
  };

  const full = { x: 0, y: 0, width: even(width), height: even(height) };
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
  const crop = {
    x: horizontal.start,
    y: vertical.start,
    width: horizontal.length,
    height: vertical.length,
  };

  return { viewport, crop };
}

export function evaluateCutAt(cut: CutManifest, takes: Takes, outputTimeMs: number): TimelineFrameState {
  const { clips, durationMs } = layout(cut, takes);
  if (!Number.isFinite(outputTimeMs) || outputTimeMs < 0 || outputTimeMs > durationMs) {
    throw new RangeError('Time outside cut');
  }

  const active = clips.find(entry => outputTimeMs < entry.end) ?? clips.at(-1);
  expect(active, 'Empty cut');

  const { clip, clipIndex, take, offset } = active;
  const localMs = outputTimeMs - offset;
  const time = outputToSource(clip, localMs);
  const { sourceMs, chapter } = time;
  const current = (span: Interval) => !chapter && contains(span, sourceMs);

  // Measure transitions on the output clock, even across a 4× edit.
  function motion(
    span: Interval,
    enterMs: number,
    exitMs: number,
    enterEase = easeOutCubic,
    exitEase = easeOutCubic,
  ) {
    const start = sourceToOutput(clip, span.startMs);
    const end = sourceToOutput(clip, span.endMs);

    return envelope(localMs - start, end - start, enterMs, exitMs, enterEase, exitEase);
  }

  const punch = clip.punches.find(current);
  const focus = punch && targetBoxAt(take, punch.target, punch.startMs);
  const zoom = punch ? motion(punch, 420, 360, easeInOutCubic, easeInOutCubic) : 0;
  const view = geometry(take, cut.inset, focus, zoom);

  const spotlight = clip.spotlights.find(current);
  const spotlightBoxes = spotlight ? targetBoxesAt(take, spotlight.target, sourceMs) : undefined;
  const box = spotlightBoxes ? unionRects(spotlightBoxes) : undefined;
  const caption = clip.captions.find(current);
  const captionOpacity = caption ? motion(caption, 160, 140) : 0;

  const click = take.events.findLast(e => e.event === 'cdp-click' && e.tMs <= sourceMs);
  let ring = null;
  if (clip.pressRings && !chapter && click?.event === 'cdp-click') {
    const progress = (localMs - sourceToOutput(clip, click.tMs)) / 360;
    if (progress >= 0 && progress < 1) {
      const { x, y } = project({ ...click.meta, width: 0, height: 0 }, take, view);
      ring = {
        x,
        y,
        progress,
        radius: 9 + 20 * easeOutCubic(progress),
        opacity: 1 - progress,
        dotOpacity: 0.75 * (1 - progress) ** 3,
      };
    }
  }

  return {
    ...time,
    ...view,
    clipIndex,
    take: clip.take,
    outputMs: outputTimeMs,
    inset: cut.inset,
    tint: clip.tint,
    boundary: clip.boundary,
    chapterSubtitle: chapter ? clip.chapter?.subtitle ?? null : null,
    toc: chapter ? chapterOutline(cut, clipIndex, chapter) : null,
    chapterOpacity: chapter && clip.chapter ? envelope(localMs, clip.chapter.durationMs, 200, 180) : 0,
    caption: caption?.text ?? null,
    captionOpacity,
    captionOffsetY: 4 * (1 - captionOpacity),
    spotlight: box ? project(box, take, view) : null,
    spotlightRects: spotlightBoxes ? spotlightBoxes.map(b => project(b, take, view)) : null,
    spotlightOpacity: spotlight && box ? motion(spotlight, 180, 160) : 0,
    ring,
  };
}

function clock(ms: number) {
  const t = Math.round(ms);
  const digits = (v: number, size = 2) => String(Math.floor(v)).padStart(size, '0');

  return `${digits(t / 3600000)}:${digits(t / 60000 % 60)}:${digits(t / 1000 % 60)}.${digits(t % 1000, 3)}`;
}

export function webVtt(cut: CutManifest, takes: Takes) {
  const cues = layout(cut, takes).clips.flatMap(({ clip, offset }) =>
    clip.captions.map(({ startMs, endMs, text }) => {
      const start = Math.round(offset + sourceToOutput(clip, startMs));
      const end = Math.max(start + 1, Math.round(offset + sourceToOutput(clip, endMs)));
      const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

      return `${clock(start)} --> ${clock(end)}\n${escaped}\n\n`;
    }));

  return `WEBVTT\n\n${cues.join('')}`;
}
