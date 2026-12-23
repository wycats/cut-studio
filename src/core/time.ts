import { expect } from '../expect.ts';
import type { Clip, Interval } from './cut.ts';
import {
  TICKS_PER_MS,
  mediaDurationMs,
  mediaDurationTicks,
  type EvidenceEvent,
  type Take,
} from './evidence.ts';

export type TrackKey = 'captions' | 'spotlights' | 'punches' | 'compression';

export interface TakeMarker {
  readonly at: number;
  readonly name: string;
  readonly label: string;
}

export interface ProtectedWindow extends Interval {
  readonly reason: string;
}

export function containsInterval(span: Interval, t: number): boolean {
  return span.startMs <= t && t < span.endMs;
}

export function protectedWindows(
  events: readonly EvidenceEvent[],
  takeDurationMs?: number,
): ProtectedWindow[] {
  const windows: ProtectedWindow[] = [];
  let open: { startMs: number; reason: string } | undefined;

  for (const event of events) {
    if (event.kind === 'protect-start') {
      if (open && event.at > open.startMs) {
        windows.push({ startMs: open.startMs, endMs: event.at, reason: open.reason });
      }
      open = { startMs: event.at, reason: event.reason };
    } else if (event.kind === 'protect-end') {
      if (open && event.at > open.startMs) {
        windows.push({ startMs: open.startMs, endMs: event.at, reason: open.reason });
      }
      open = undefined;
    }
  }

  if (open && takeDurationMs !== undefined && takeDurationMs > open.startMs) {
    windows.push({ startMs: open.startMs, endMs: takeDurationMs, reason: open.reason });
  }

  return windows;
}

export function overriddenRealtimeReasons(
  span: Interval,
  windows: readonly ProtectedWindow[],
): string[] {
  const reasons: string[] = [];
  const seen = new Set<string>();

  for (const window of windows) {
    if (span.startMs < window.endMs && window.startMs < span.endMs && !seen.has(window.reason)) {
      seen.add(window.reason);
      reasons.push(window.reason);
    }
  }

  return reasons;
}

export function latencyWindows(events: readonly EvidenceEvent[]): Interval[] {
  const windows: Interval[] = [];
  let protectedSpan = false;
  let startMs: number | undefined;

  for (const event of events) {
    if (event.kind === 'wait-end' && startMs !== undefined && event.at > startMs) {
      windows.push({ startMs, endMs: event.at });
    }

    // Any intervening event breaks evidence of uninterrupted waiting.
    startMs = undefined;
    if (event.kind === 'protect-start') {
      protectedSpan = true;
    } else if (event.kind === 'protect-end') {
      protectedSpan = false;
    } else if (event.kind === 'wait-start' && !protectedSpan) {
      startMs = event.at;
    }
  }

  return windows;
}

export function availableLatency(windows: readonly Interval[], active: readonly Interval[]): Interval[] {
  const gaps: Interval[] = [];
  for (const window of windows) {
    let startMs = window.startMs;
    for (const span of active) {
      if (span.endMs <= startMs) continue;
      if (span.startMs >= window.endMs) break;

      if (startMs < span.startMs) gaps.push({ startMs, endMs: span.startMs });
      startMs = span.endMs;
    }

    if (startMs < window.endMs) gaps.push({ startMs, endMs: window.endMs });
  }

  return gaps;
}

export function clipSourceDurationTicks(
  clip: Pick<Clip, 'durationMs'>,
  take: Pick<Take, 'media'>,
): number {
  if (take.media.kind === 'still' && clip.durationMs !== undefined) {
    return clip.durationMs * TICKS_PER_MS;
  }

  return mediaDurationTicks(take.media);
}

export function clipSourceExactDurationMs(
  clip: Pick<Clip, 'durationMs'>,
  take: Pick<Take, 'media'>,
): number {
  return clipSourceDurationTicks(clip, take) / TICKS_PER_MS;
}

export function clipSourceDurationMs(
  clip: Pick<Clip, 'durationMs'>,
  take: Pick<Take, 'media'>,
): number {
  if (take.media.kind === 'still' && clip.durationMs !== undefined) {
    return clip.durationMs;
  }

  return mediaDurationMs(take.media);
}

export function stillDurationFloorMs(clip: Clip): number {
  const spans = [...clip.captions, ...clip.spotlights, ...clip.punches, ...clip.compression];
  let floor = 100;
  for (const span of spans) {
    if (span.startMs + 1 > floor) floor = span.startMs + 1;
  }

  return floor;
}

export function resizeStillClip(clip: Clip, durationMs: number): void {
  const floor = stillDurationFloorMs(clip);
  if (durationMs < floor) {
    throw new Error(
      `Move or delete intervals starting at or after ${(durationMs / 1000).toFixed(1)}s to shorten further`,
    );
  }

  clip.durationMs = durationMs;
  for (const track of ['captions', 'spotlights', 'punches', 'compression'] as const) {
    for (const span of clip[track]) {
      if (span.endMs > durationMs) {
        span.endMs = durationMs;
      }
    }
  }
}

export function editableTrimLimits(
  clip: Clip,
  take: Take,
  track: TrackKey,
  index: number,
): { min: number; max: number } {
  const items = clip[track];
  const item = items[index];
  expect(item, 'Missing selected interval');

  let min = items[index - 1]?.endMs ?? 0;
  let max = items[index + 1]?.startMs ?? clipSourceDurationMs(clip, take);

  if (track === 'compression' && take.policy?.pacing === 'strict') {
    const eligible = latencyWindows(take.events).find(window =>
      window.startMs <= item.startMs && item.endMs <= window.endMs);
    expect(eligible, 'Missing latency window');

    min = Math.max(min, eligible.startMs);
    max = Math.min(max, eligible.endMs);
  }

  return { min, max };
}

export function intervalAtPlayhead<T extends Interval>(
  items: readonly T[],
  sourceMs: number,
): { index: number; item: T } | undefined {
  const index = items.findIndex(item => containsInterval(item, sourceMs));
  const item = index >= 0 ? items[index] : undefined;
  return item ? { index, item } : undefined;
}

export function settledOpeningTime(clip: Pick<Clip, 'chapter'>): number {
  return clip.chapter ? Math.min(250, Math.floor(clip.chapter.durationMs / 2)) : 0;
}

export function takeMarkers(take: Take): TakeMarker[] {
  const markers: TakeMarker[] = [];
  for (const event of take.events) {
    if (event.kind === 'marker' && event.label) {
      markers.push({ at: event.at, name: event.name, label: event.label });
    }
  }

  return markers;
}

export function clipOutputTicks(clip: Clip, take: Take): number {
  const chapterTicks = (clip.chapter?.durationMs ?? 0) * TICKS_PER_MS;
  const sourceTicks = clipSourceDurationTicks(clip, take);
  let savedTicks = 0;
  for (const { startMs, endMs, rate } of clip.compression) {
    const spanTicks = (endMs - startMs) * TICKS_PER_MS;
    savedTicks += spanTicks - spanTicks / rate;
  }

  return chapterTicks + sourceTicks - savedTicks;
}

export function sourceToOutput(clip: Clip, sourceMs: number): number {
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

export function outputToSource(clip: Clip, localMs: number): {
  sourceMs: number;
  rate: 1 | 4;
  accelerated: boolean;
  chapter: string | null;
} {
  let sourceMs = localMs - (clip.chapter?.durationMs ?? 0);
  if (sourceMs < 0) {
    return { sourceMs: 0, rate: 1, accelerated: false, chapter: clip.chapter?.title ?? null };
  }

  for (const { startMs, endMs, rate } of clip.compression) {
    if (sourceMs < startMs) break;

    const duration = (endMs - startMs) / rate;
    if (sourceMs < startMs + duration) {
      return {
        sourceMs: startMs + (sourceMs - startMs) * rate,
        rate,
        accelerated: true,
        chapter: null,
      };
    }

    sourceMs += endMs - startMs - duration;
  }

  return { sourceMs, rate: 1, accelerated: false, chapter: null };
}
