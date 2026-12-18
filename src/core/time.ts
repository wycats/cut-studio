import { expect } from '../expect.ts';
import type { Clip, Interval, Take, TakeEvent } from '../schema.ts';

export type TrackKey = 'captions' | 'spotlights' | 'punches' | 'compression';

export interface TakeMarker {
  readonly at: number;
  readonly name: string;
  readonly label: string;
}

const legacyMarkerLabels: Readonly<Record<string, string>> = {
  'prompt-submitted': 'Prompt',
  'approval-visible': 'Approval',
  verified: 'Verified',
};

export function containsInterval(span: Interval, t: number): boolean {
  return span.startMs <= t && t < span.endMs;
}

export function latencyWindows(events: readonly TakeEvent[]): Interval[] {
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
  let max = items[index + 1]?.startMs ?? take.provenance.durationMs;

  if (track === 'compression') {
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
    const label = legacyMarkerLabels[event.event];
    if (label) {
      markers.push({ at: event.tMs, name: event.event, label });
    }
  }

  return markers;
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
