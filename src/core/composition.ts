import { expect } from '../expect.ts';
import { canvas, fps } from './constants.ts';
import type { Clip, CutManifest, Interval } from './cut.ts';
import {
  TICKS_PER_FRAME,
  TICKS_PER_MS,
  type PacingPolicy,
  type Take,
  type Takes,
} from './evidence.ts';
import {
  computeGeometry,
  easeInOutCubic,
  easeOutCubic,
  envelope,
  project,
  type CanvasRect,
  type PixelRect,
} from './geometry.ts';
import { resolveTarget } from './targets.ts';
import {
  clipOutputTicks,
  clipSourceDurationMs,
  clipSourceExactDurationMs,
  containsInterval,
  latencyWindows,
  outputToSource,
  overriddenRealtimeReasons,
  protectedWindows,
  sourceToOutput,
  type ProtectedWindow,
} from './time.ts';

export interface ChapterItem {
  readonly clipIndex: number;
  readonly title: string;
  readonly state: 'done' | 'current' | 'upcoming';
}

export interface OutputSpec {
  readonly logicalWidth: number;
  readonly logicalHeight: number;
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor: 1 | 2;
  readonly fps: typeof fps;
  readonly frameCount: number;
}

export interface ResolvedPresentation {
  readonly boundary: string | null;
  readonly tint: Clip['tint'];
  readonly editable: {
    readonly boundary: boolean;
    readonly tint: boolean;
  };
}

export interface MixedBuildDiagnostic {
  readonly code: 'mixed-build';
  readonly scope: string;
  readonly message: string;
  readonly clipIndices: readonly number[];
}

export interface RealtimeOverrideDiagnostic {
  readonly code: 'realtime-override';
  readonly clipIndex: number;
  readonly take: string;
  readonly span: Interval;
  readonly reasons: readonly string[];
  readonly message: string;
}

export type CompositionDiagnostic =
  | MixedBuildDiagnostic
  | RealtimeOverrideDiagnostic;

export interface CaptionCue {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

export interface SourcePosition {
  readonly clipIndex: number;
  readonly take: string;
  readonly sourceMs: number;
  readonly localMs: number;
  readonly inChapter: boolean;
}

export interface ResolvedClip {
  readonly clip: Clip;
  readonly clipIndex: number;
  readonly take: Take;
  readonly offset: number;
  readonly end: number;
  readonly offsetTicks: number;
  readonly endTicks: number;
  readonly durationMs: number;
  readonly latencyWindows: readonly Interval[];
  readonly protectedWindows: readonly ProtectedWindow[];
  readonly pacing: PacingPolicy;
  readonly presentation: ResolvedPresentation;
}

export interface TimelineFrameState {
  clipIndex: number;
  take: string;
  sourceMs: number;
  outputMs: number;
  rate: 1 | 4;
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
  viewport: CanvasRect;
  crop: PixelRect;
  spotlight: CanvasRect | null;
  spotlightRects: readonly CanvasRect[] | null;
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

export interface Composition {
  readonly cut: CutManifest;
  readonly takes: Takes;
  readonly durationMs: number;
  readonly durationTicks: number;
  readonly output: OutputSpec;
  readonly clips: readonly ResolvedClip[];
  readonly diagnostics: readonly CompositionDiagnostic[];

  frameAt(outputTimeMs: number): TimelineFrameState;
  frameAtIndex(index: number): TimelineFrameState;
  outputAt(clipIndex: number, sourceMs: number): number;
  sourceAt(outputTimeMs: number): SourcePosition;
  captions(): readonly CaptionCue[];
}

export function takeFor(takes: Takes, pin: string): Take {
  const take = takes[pin];
  expect(take, `Missing take: ${pin}`);

  return take;
}

export function resolvePresentation(clip: Clip, take: Take): ResolvedPresentation {
  const disclosure = take.policy?.disclosure;
  if (disclosure) {
    return {
      boundary: disclosure.text,
      tint: disclosure.tint ?? clip.tint,
      editable: {
        boundary: false,
        tint: disclosure.tint === undefined,
      },
    };
  }

  return {
    boundary: clip.boundary,
    tint: clip.tint,
    editable: { boundary: true, tint: true },
  };
}

export function chapterOutline(cut: CutManifest, current: number, title: string): ChapterItem[] | null {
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

function buildDiagnostics(clips: readonly ResolvedClip[]): CompositionDiagnostic[] {
  const groups = new Map<string, { fingerprints: Set<string>; clipIndices: number[] }>();
  for (const { clipIndex, take } of clips) {
    const build = take.provenance.build;
    if (!build) continue;

    const group = groups.get(build.scope) ?? { fingerprints: new Set<string>(), clipIndices: [] };
    group.fingerprints.add(build.fingerprint);
    group.clipIndices.push(clipIndex);
    groups.set(build.scope, group);
  }

  const diagnostics: CompositionDiagnostic[] = [];
  for (const [scope, group] of groups) {
    if (group.fingerprints.size > 1) {
      diagnostics.push({
        code: 'mixed-build',
        scope,
        clipIndices: group.clipIndices,
        message: `This cut mixes multiple builds within "${scope}"`,
      });
    }
  }

  for (const { clip, clipIndex, protectedWindows: protectedSpans } of clips) {
    for (const span of clip.compression) {
      const reasons = overriddenRealtimeReasons(span, protectedSpans);
      if (!reasons.length) continue;

      const reasonList = reasons.map(reason => `"${reason}"`).join(', ');
      const start = (span.startMs / 1000).toFixed(2);
      const end = (span.endMs / 1000).toFixed(2);
      diagnostics.push({
        code: 'realtime-override',
        clipIndex,
        take: clip.take,
        span: { startMs: span.startMs, endMs: span.endMs },
        reasons,
        message: `4× speed (${start}s–${end}s) overrides realtime beat ${reasonList} in ${clip.take}`,
      });
    }
  }

  return diagnostics;
}

function resolveClips(cut: CutManifest, takes: Takes): {
  clips: ResolvedClip[];
  durationTicks: number;
  durationMs: number;
  deviceScaleFactor: 1 | 2;
} {
  let durationTicks = 0;
  let deviceScaleFactor: 1 | 2 = 1;
  const clips: ResolvedClip[] = cut.clips.map((clip, clipIndex) => {
    const take = takeFor(takes, clip.take);
    if (clipIndex === 0) deviceScaleFactor = take.media.scale;

    const offsetTicks = durationTicks;
    const clipTicks = clipOutputTicks(clip, take);
    durationTicks += clipTicks;

    return {
      clip,
      clipIndex,
      take,
      offset: offsetTicks / TICKS_PER_MS,
      end: durationTicks / TICKS_PER_MS,
      offsetTicks,
      endTicks: durationTicks,
      durationMs: clipTicks / TICKS_PER_MS,
      latencyWindows: latencyWindows(take.events),
      protectedWindows: protectedWindows(take.events, clipSourceDurationMs(clip, take)),
      pacing: take.policy?.pacing ?? 'advisory',
      presentation: resolvePresentation(clip, take),
    };
  });

  return {
    clips,
    durationTicks,
    durationMs: durationTicks / TICKS_PER_MS,
    deviceScaleFactor,
  };
}

export function validateCut(cut: CutManifest, takes: Takes): void {
  const scales = new Set<number>();
  for (const clip of cut.clips) {
    const take = takeFor(takes, clip.take);
    if (clip.durationMs !== undefined && take.media.kind !== 'still') {
      throw new Error('Clip durationMs override is only allowed for still takes');
    }

    const maxMs = Math.ceil(clipSourceExactDurationMs(clip, take));
    scales.add(take.media.scale);

    const presentation = resolvePresentation(clip, take);
    if (
      (!presentation.editable.boundary && clip.boundary !== presentation.boundary) ||
      (!presentation.editable.tint && clip.tint !== presentation.tint)
    ) {
      throw new Error('Take policy requires its mandatory disclosure and tint');
    }

    const spans = [...clip.captions, ...clip.punches, ...clip.spotlights, ...clip.compression];
    if (spans.some(span => span.endMs > maxMs)) {
      throw new Error('Interval exceeds take duration');
    }

    if (take.policy?.pacing === 'strict') {
      const windows = latencyWindows(take.events);
      for (const span of clip.compression) {
        if (!windows.some(w => span.startMs >= w.startMs && span.endMs <= w.endMs)) {
          throw new Error('Compress only uninterrupted eligible latency');
        }
      }
    }

    for (const span of [...clip.punches, ...clip.spotlights]) {
      if (!resolveTarget(take, span.target, span.startMs)) {
        const label = Array.isArray(span.target) ? span.target.join(', ') : span.target;
        throw new Error(`Missing target at start: ${label}`);
      }
    }
  }

  if (scales.size > 1) throw new Error('Use a single device scale per cut');
}

function evaluateResolved(
  cut: CutManifest,
  clips: readonly ResolvedClip[],
  durationMs: number,
  outputTimeMs: number,
): TimelineFrameState {
  if (!Number.isFinite(outputTimeMs) || outputTimeMs < 0 || outputTimeMs > durationMs + 1e-6) {
    throw new RangeError('Time outside cut');
  }

  const clampedTime = Math.min(outputTimeMs, durationMs);
  const active = clips.find(entry => clampedTime < entry.end) ?? clips.at(-1);
  expect(active, 'Empty cut');

  const { clip, clipIndex, take, offset, presentation } = active;
  const localMs = clampedTime - offset;
  const time = outputToSource(clip, localMs);
  const { sourceMs, chapter } = time;
  const current = (span: Interval) => !chapter && containsInterval(span, sourceMs);

  // Measure transitions on the output clock, even across an accelerated edit.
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
  const focus = punch ? resolveTarget(take, punch.target, punch.startMs)?.bounds : undefined;
  const zoom = punch ? motion(punch, 420, 360, easeInOutCubic, easeInOutCubic) : 0;
  const view = computeGeometry(take, cut.inset, focus, zoom);

  const spotlight = clip.spotlights.find(current);
  const resolvedSpotlight = spotlight ? resolveTarget(take, spotlight.target, sourceMs) : undefined;
  const caption = clip.captions.find(current);
  const captionOpacity = caption ? motion(caption, 160, 140) : 0;

  const press = take.events.findLast(e => e.kind === 'press' && e.at <= sourceMs);
  let ring = null;
  if (clip.pressRings && !chapter && press?.kind === 'press') {
    const progress = (localMs - sourceToOutput(clip, press.at)) / 360;
    if (progress >= 0 && progress < 1) {
      const { x, y } = project({ x: press.x, y: press.y, width: 0, height: 0 }, take, view);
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
    outputMs: clampedTime,
    inset: cut.inset,
    tint: presentation.tint,
    boundary: presentation.boundary,
    chapterSubtitle: chapter ? clip.chapter?.subtitle ?? null : null,
    toc: chapter ? chapterOutline(cut, clipIndex, chapter) : null,
    chapterOpacity: chapter && clip.chapter ? envelope(localMs, clip.chapter.durationMs, 200, 180) : 0,
    caption: caption?.text ?? null,
    captionOpacity,
    captionOffsetY: 4 * (1 - captionOpacity),
    spotlight: resolvedSpotlight ? project(resolvedSpotlight.bounds, take, view) : null,
    spotlightRects: resolvedSpotlight ? resolvedSpotlight.regions.map(b => project(b, take, view)) : null,
    spotlightOpacity: spotlight && resolvedSpotlight ? motion(spotlight, 180, 160) : 0,
    ring,
  };
}

export function compose(cut: CutManifest, takes: Takes): Composition {
  validateCut(cut, takes);
  const { clips, durationTicks, durationMs, deviceScaleFactor } = resolveClips(cut, takes);
  const diagnostics = buildDiagnostics(clips);
  const frameCount = Math.ceil(durationTicks / TICKS_PER_FRAME);
  const output: OutputSpec = {
    logicalWidth: canvas.width,
    logicalHeight: canvas.height,
    width: canvas.width * deviceScaleFactor,
    height: canvas.height * deviceScaleFactor,
    deviceScaleFactor,
    fps,
    frameCount,
  };

  const frameAt = (outputTimeMs: number) => evaluateResolved(cut, clips, durationMs, outputTimeMs);

  return {
    cut,
    takes,
    durationMs,
    durationTicks,
    output,
    clips,
    diagnostics,
    frameAt,
    frameAtIndex(index) {
      return frameAt((index * TICKS_PER_FRAME) / TICKS_PER_MS);
    },
    outputAt(clipIndex, sourceMs) {
      const entry = clips[clipIndex];
      expect(entry, `Missing clip at index ${clipIndex}`);
      return entry.offset + sourceToOutput(entry.clip, sourceMs);
    },
    sourceAt(outputTimeMs) {
      if (!Number.isFinite(outputTimeMs) || outputTimeMs < 0 || outputTimeMs > durationMs + 1e-6) {
        throw new RangeError('Time outside cut');
      }

      const clamped = Math.min(outputTimeMs, durationMs);
      const active = clips.find(entry => clamped < entry.end) ?? clips.at(-1);
      expect(active, 'Empty cut');
      const localMs = clamped - active.offset;
      const mapped = outputToSource(active.clip, localMs);

      return {
        clipIndex: active.clipIndex,
        take: active.clip.take,
        sourceMs: mapped.sourceMs,
        localMs,
        inChapter: mapped.chapter !== null,
      };
    },
    captions() {
      return clips.flatMap(({ clip, offset }) =>
        clip.captions.map(({ startMs, endMs, text }) => {
          const start = Math.round(offset + sourceToOutput(clip, startMs));
          const end = Math.max(start + 1, Math.round(offset + sourceToOutput(clip, endMs)));
          return { startMs: start, endMs: end, text };
        }));
    },
  };
}

export function layout(cut: CutManifest, takes: Takes) {
  const { clips, durationMs, durationTicks } = resolveClips(cut, takes);
  return { clips, durationMs, durationTicks };
}

export function evaluateCutAt(cut: CutManifest, takes: Takes, outputTimeMs: number): TimelineFrameState {
  const { clips, durationMs } = resolveClips(cut, takes);
  return evaluateResolved(cut, clips, durationMs, outputTimeMs);
}
