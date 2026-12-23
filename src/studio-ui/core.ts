import wasmInit, {
  WasmComposition,
  availableLatencyJson,
  boxAtJson,
  buildOverlaySceneJson,
  chapterOutlineJson,
  codeLinesBoxJson,
  codeRangeBoxesJson,
  describeTargetJson,
  editableTrimLimitsJson,
  formatLineTarget as wasmFormatLineTarget,
  formatTargetJson,
  hitTestCodeCursorJson,
  hitTestCodePanesJson,
  initSync,
  initialClipJson,
  latencyWindowsJson,
  outputToSourceJson,
  overlayLayoutJson,
  overriddenRealtimeReasonsJson,
  parseCutJson,
  parseLineTargetJson,
  parseProjectJson,
  parseTakeJson,
  parseTakeSummariesJson,
  parseTargetJson,
  projectOverlaySvgJson,
  projectRectJson,
  protectedWindowsJson,
  resizeStillClipJson,
  resolvePresentationJson,
  resolveTargetJson,
  sourceToOutputJson,
  stillDurationFloorMsJson,
  takeMarkersJson,
  targetBoxAtJson,
  validateCutJson,
} from '../wasm/cut_studio_wasm.js';
import { expect } from '../expect.ts';
import type {
  BoundFrame,
  CaptionCue,
  ChapterItem,
  Clip,
  CodeCursor,
  CodeMap,
  CodePaneEntry,
  CodePaneHit,
  CodeSurface,
  Composition,
  CompositionDiagnostic,
  CutManifest,
  EvidenceEvent,
  Interval,
  LineRangeTarget,
  OutputSpec,
  ProjectionView,
  ProtectedWindow,
  Rect,
  ResolvedClip,
  ResolvedPresentation,
  ResolvedTarget,
  SourcePosition,
  StudioProject,
  Take,
  TakeMarker,
  TakeSummary,
  Target,
  TargetValue,
  TimelineFrameState,
  TrackKey,
} from '../core/index.ts';

export type {
  BoundFrame,
  CaptionCue,
  ChapterItem,
  Clip,
  CodeCursor,
  CodeMap,
  CodePaneEntry,
  CodePaneHit,
  CodeSurface,
  Composition,
  CompositionDiagnostic,
  CutManifest,
  EvidenceEvent,
  Interval,
  LineRangeTarget,
  OutputSpec,
  ProjectionView,
  ProtectedWindow,
  Rect,
  ResolvedClip,
  ResolvedPresentation,
  ResolvedTarget,
  SourcePosition,
  StudioProject,
  Take,
  TakeMarker,
  TakeSummary,
  Target,
  TargetValue,
  TimelineFrameState,
  TrackKey,
};

export interface TrimLimits {
  readonly min: number;
  readonly max: number;
}

export const fps = 30 as const;
export const canvas = { width: 1280, height: 720 } as const;
export const subtitleLeading = 1.32;
export const textLimits = {
  caption: 86,
  chapterTitle: 60,
  chapterSubtitle: 120,
  boundary: 48,
} as const;

export const palettes = {
  dark: { paper: '#101114', ink: '#fafafa', chip: '#303238', accent: '#9cd6ff' },
  light: { paper: '#f1f2f4', ink: '#151619', chip: '#dfe2e7', accent: '#0059bc' },
  preview: { paper: '#1b142a', ink: '#faf5ff', chip: '#493365', accent: '#e1c2ff' },
} as const;

export interface LabelMetrics {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly width: number;
  readonly anchor: 'start' | 'middle';
  readonly weight: number;
  readonly tracking?: string;
}

export interface LayoutRowMetrics {
  readonly clipIndex: number;
  readonly state: 'done' | 'current' | 'upcoming';
  readonly title: LabelMetrics;
}

export interface OverlayLayoutMetrics {
  readonly gutter: number;
  readonly size: number;
  readonly width: number;
  readonly boundary: LabelMetrics;
  readonly chapter: LabelMetrics;
  readonly subtitle: LabelMetrics;
  readonly second: string;
  readonly rows?: readonly LayoutRowMetrics[];
  readonly scale: number;
  readonly highlight: Rect;
  readonly caption: LabelMetrics;
}

export interface OverlayScene {
  readonly width: number;
  readonly height: number;
  readonly tint: 'dark' | 'light' | 'preview';
  readonly layoutMetrics: OverlayLayoutMetrics;
  readonly [key: string]: unknown;
}

export interface StudioComposition extends Composition {
  free(): void;
}

let wasmReady = false;
let wasmInitPromise: Promise<void> | null = null;

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function callWasm<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    throw asError(error);
  }
}

export function initStudioWasmSync(module: BufferSource | WebAssembly.Module): void {
  if (wasmReady) return;
  initSync({ module });
  wasmReady = true;
}

export async function initStudioWasm(
  input?: string | URL | Response | BufferSource | WebAssembly.Module,
): Promise<void> {
  if (wasmReady) return;
  if (!wasmInitPromise) {
    wasmInitPromise = Promise.resolve(wasmInit(input)).then(() => {
      wasmReady = true;
    }).catch(error => {
      wasmInitPromise = null;
      throw asError(error);
    });
  }
  await wasmInitPromise;
}

export function parseProject(raw: unknown): StudioProject {
  return JSON.parse(callWasm(() => parseProjectJson(JSON.stringify(raw)))) as StudioProject;
}

export function parseCut(raw: unknown): CutManifest {
  return JSON.parse(callWasm(() => parseCutJson(JSON.stringify(raw)))) as CutManifest;
}

export function parseTake(raw: unknown): Take {
  return JSON.parse(callWasm(() => parseTakeJson(JSON.stringify(raw)))) as Take;
}

export function parseTakeSummaries(raw: unknown): TakeSummary[] {
  return JSON.parse(callWasm(() => parseTakeSummariesJson(JSON.stringify(raw)))) as TakeSummary[];
}

export function validateCut(cut: CutManifest, takes: Record<string, Take>): void {
  callWasm(() => validateCutJson(JSON.stringify(cut), JSON.stringify(takes)));
}

export function compose(cut: CutManifest, takes: Record<string, Take>): StudioComposition {
  const handle = callWasm(() => new WasmComposition(JSON.stringify(cut), JSON.stringify(takes)));
  const output = JSON.parse(callWasm(() => handle.outputSpecJson())) as OutputSpec;
  const clips = JSON.parse(callWasm(() => handle.clipsJson())) as readonly ResolvedClip[];
  const diagnostics = JSON.parse(callWasm(() => handle.diagnosticsJson())) as readonly CompositionDiagnostic[];
  const durationTicks = callWasm(() => handle.durationTicks());
  const durationMs = callWasm(() => handle.durationMs());
  let freed = false;

  return {
    cut,
    takes,
    output,
    clips,
    durationTicks,
    durationMs,
    diagnostics,
    frameAt(outputTimeMs: number): TimelineFrameState {
      return JSON.parse(callWasm(() => handle.frameAtJson(outputTimeMs))) as TimelineFrameState;
    },
    frameAtIndex(index: number): TimelineFrameState {
      return JSON.parse(callWasm(() => handle.frameAtIndexJson(index))) as TimelineFrameState;
    },
    outputAt(clipIndex: number, sourceMs: number): number {
      return callWasm(() => handle.outputAt(clipIndex, sourceMs));
    },
    sourceAt(outputTimeMs: number): SourcePosition {
      return JSON.parse(callWasm(() => handle.sourceAtJson(outputTimeMs))) as SourcePosition;
    },
    captions(): CaptionCue[] {
      return JSON.parse(callWasm(() => handle.captionsJson())) as CaptionCue[];
    },
    free(): void {
      if (freed) return;
      freed = true;
      handle.free();
    },
  };
}

export function buildOverlayScene(frame: TimelineFrameState): OverlayScene {
  return JSON.parse(callWasm(() => buildOverlaySceneJson(JSON.stringify(frame)))) as OverlayScene;
}

export function overlayLayout(frame: TimelineFrameState): OverlayLayoutMetrics {
  return JSON.parse(callWasm(() => overlayLayoutJson(JSON.stringify(frame)))) as OverlayLayoutMetrics;
}

export function projectOverlaySvg(
  scene: OverlayScene,
  options?: { washId?: string; clipId?: string },
): string {
  return callWasm(() =>
    projectOverlaySvgJson(JSON.stringify(scene), options?.washId ?? null, options?.clipId ?? null),
  );
}

export function renderOverlay(
  frame: TimelineFrameState,
  washId?: string,
  clipId?: string,
): string {
  return projectOverlaySvg(buildOverlayScene(frame), {
    ...(washId !== undefined ? { washId } : {}),
    ...(clipId !== undefined ? { clipId } : {}),
  });
}

interface CachedPresentation {
  readonly boundary: Clip['boundary'];
  readonly tint: Clip['tint'];
  readonly result: ResolvedPresentation;
}

const presentationCache = new WeakMap<Clip, WeakMap<Take, CachedPresentation>>();
const takeMarkersCache = new WeakMap<Take, TakeMarker[]>();

function takeWithoutBounds(take: Take): Take {
  return { ...take, bounds: [], code: undefined };
}

function takeMetadataOnly(take: Take): Take {
  return { ...take, bounds: [], events: [], code: undefined };
}

export function resolvePresentation(clip: Clip, take: Take): ResolvedPresentation {
  let byTake = presentationCache.get(clip);
  const cached = byTake?.get(take);
  if (cached && cached.boundary === clip.boundary && cached.tint === clip.tint) {
    return cached.result;
  }

  const result = JSON.parse(
    callWasm(() =>
      resolvePresentationJson(JSON.stringify(clip), JSON.stringify(takeMetadataOnly(take))),
    ),
  ) as ResolvedPresentation;

  if (!byTake) {
    byTake = new WeakMap();
    presentationCache.set(clip, byTake);
  }
  byTake.set(take, { boundary: clip.boundary, tint: clip.tint, result });
  return result;
}

export function chapterOutline(
  cut: CutManifest,
  current: number,
  title: string,
): ChapterItem[] | null {
  return JSON.parse(
    callWasm(() => chapterOutlineJson(JSON.stringify(cut), current, title)),
  ) as ChapterItem[] | null;
}

export function editableTrimLimits(
  clip: Clip,
  take: Take,
  track: TrackKey,
  index: number,
): TrimLimits {
  return JSON.parse(
    callWasm(() => editableTrimLimitsJson(JSON.stringify(clip), JSON.stringify(take), track, index)),
  ) as TrimLimits;
}

export function availableLatency(
  windows: readonly Interval[],
  active: readonly Interval[],
): Interval[] {
  return JSON.parse(
    callWasm(() => availableLatencyJson(JSON.stringify(windows), JSON.stringify(active))),
  ) as Interval[];
}

export function latencyWindows(events: readonly EvidenceEvent[]): Interval[] {
  return JSON.parse(callWasm(() => latencyWindowsJson(JSON.stringify(events)))) as Interval[];
}

export function protectedWindows(
  events: readonly EvidenceEvent[],
  takeDurationMs?: number,
): ProtectedWindow[] {
  return JSON.parse(
    callWasm(() => protectedWindowsJson(JSON.stringify(events), takeDurationMs ?? null)),
  ) as ProtectedWindow[];
}

export function overriddenRealtimeReasons(
  span: Interval,
  windows: readonly ProtectedWindow[],
): string[] {
  return JSON.parse(
    callWasm(() => overriddenRealtimeReasonsJson(JSON.stringify(span), JSON.stringify(windows))),
  ) as string[];
}

export function takeMarkers(take: Take): TakeMarker[] {
  const cached = takeMarkersCache.get(take);
  if (cached) return cached;

  const markers = JSON.parse(
    callWasm(() => takeMarkersJson(JSON.stringify(takeWithoutBounds(take)))),
  ) as TakeMarker[];
  takeMarkersCache.set(take, markers);
  return markers;
}

export function initialClip(pin: string, take: Take, title?: string): Clip {
  return JSON.parse(
    callWasm(() => initialClipJson(pin, JSON.stringify(take), title ?? null)),
  ) as Clip;
}

export function stillDurationFloorMs(clip: Clip): number {
  return callWasm(() => stillDurationFloorMsJson(JSON.stringify(clip)));
}

export function resizeStillClip(clip: Clip, durationMs: number): void {
  const updated = JSON.parse(
    callWasm(() => resizeStillClipJson(JSON.stringify(clip), durationMs)),
  ) as Clip;
  Object.assign(clip, updated);
}

export function sourceToOutput(clip: Clip, sourceMs: number): number {
  return callWasm(() => sourceToOutputJson(JSON.stringify(clip), sourceMs));
}

export function outputToSource(clip: Clip, localMs: number): {
  sourceMs: number;
  rate: 1 | 4;
  accelerated: boolean;
  chapter: string | null;
} {
  return JSON.parse(callWasm(() => outputToSourceJson(JSON.stringify(clip), localMs))) as {
    sourceMs: number;
    rate: 1 | 4;
    accelerated: boolean;
    chapter: string | null;
  };
}

export function parseTarget(raw: string): Target | undefined {
  return (JSON.parse(callWasm(() => parseTargetJson(raw))) as Target | null) ?? undefined;
}

export function formatTarget(target: Target): string {
  return callWasm(() => formatTargetJson(JSON.stringify(target)));
}

export function parseLineTarget(raw: string): LineRangeTarget | undefined {
  return (JSON.parse(callWasm(() => parseLineTargetJson(raw))) as LineRangeTarget | null) ?? undefined;
}

export function formatLineTarget(
  startLine: number,
  endLine: number,
  startCol?: number,
  endCol?: number,
  pane?: string,
): string {
  return callWasm(() =>
    wasmFormatLineTarget(startLine, endLine, startCol ?? null, endCol ?? null, pane ?? null),
  );
}

export function describeTarget(target: Target | TargetValue, code?: CodeMap): string {
  const targetValue: TargetValue =
    typeof target === 'string' || Array.isArray(target) ? target : formatTarget(target);
  return callWasm(() =>
    describeTargetJson(JSON.stringify(targetValue), code ? JSON.stringify(code) : null),
  );
}

export function resolveTarget(
  take: Take,
  target: TargetValue,
  t: number,
): ResolvedTarget | undefined {
  return (
    (JSON.parse(
      callWasm(() => resolveTargetJson(JSON.stringify(take), JSON.stringify(target), t)),
    ) as ResolvedTarget | null) ?? undefined
  );
}

export function boxAt(frames: readonly BoundFrame[], target: string, t: number): Rect | undefined {
  return (
    (JSON.parse(callWasm(() => boxAtJson(JSON.stringify(frames), target, t))) as Rect | null) ??
    undefined
  );
}

export function targetBoxAt(take: Take, target: TargetValue, t: number): Rect | undefined {
  return (
    (JSON.parse(
      callWasm(() => targetBoxAtJson(JSON.stringify(take), JSON.stringify(target), t)),
    ) as Rect | null) ?? undefined
  );
}

export function codeLinesBox(
  surface: CodeSurface,
  startLine: number,
  endLine: number,
): Rect | undefined {
  return (
    (JSON.parse(
      callWasm(() => codeLinesBoxJson(JSON.stringify(surface), startLine, endLine)),
    ) as Rect | null) ?? undefined
  );
}

export function codeRangeBoxes(surface: CodeSurface, range: LineRangeTarget): Rect[] | undefined {
  return (
    (JSON.parse(
      callWasm(() => codeRangeBoxesJson(JSON.stringify(surface), JSON.stringify(range))),
    ) as Rect[] | null) ?? undefined
  );
}

export function project(rect: Rect, take: Take, view: ProjectionView): Rect {
  return JSON.parse(
    callWasm(() =>
      projectRectJson(
        JSON.stringify(rect),
        JSON.stringify(takeMetadataOnly(take)),
        JSON.stringify(view),
      ),
    ),
  ) as Rect;
}

export function hitTestCodeCursor(
  surface: CodeSurface,
  take: Take,
  view: ProjectionView,
  canvasX: number,
  canvasY: number,
): CodeCursor | undefined {
  return (
    (JSON.parse(
      callWasm(() =>
        hitTestCodeCursorJson(
          JSON.stringify(surface),
          JSON.stringify(takeMetadataOnly(take)),
          JSON.stringify(view),
          canvasX,
          canvasY,
        ),
      ),
    ) as CodeCursor | null) ?? undefined
  );
}

export function hitTestCodePanes(
  code: CodeMap,
  take: Take,
  view: ProjectionView,
  canvasX: number,
  canvasY: number,
): CodePaneHit | undefined {
  return (
    (JSON.parse(
      callWasm(() =>
        hitTestCodePanesJson(
          JSON.stringify(code),
          JSON.stringify(takeMetadataOnly(take)),
          JSON.stringify(view),
          canvasX,
          canvasY,
        ),
      ),
    ) as CodePaneHit | null) ?? undefined
  );
}

// Pure UI value micro-helpers (zero schema/timeline/math duplication).
export function sceneTitle(pin: string): string {
  const scene = pin.split('@')[0] ?? pin;
  return scene
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, char => char.toUpperCase())
    .slice(0, 60)
    .trim();
}

export function settledOpeningTime(clip: Pick<Clip, 'chapter'>): number {
  return clip.chapter ? Math.min(250, Math.floor(clip.chapter.durationMs / 2)) : 0;
}

export function clipSourceDurationMs(
  clip: Pick<Clip, 'durationMs'>,
  take: Pick<Take, 'media'>,
): number {
  if (take.media.kind === 'still') {
    return clip.durationMs ?? take.media.durationMs;
  }
  return Math.round((take.media.frameCount / take.media.fps) * 1000);
}

export function intervalAtPlayhead<T extends Interval>(
  items: readonly T[],
  sourceMs: number,
): { index: number; item: T } | undefined {
  const index = items.findIndex(item => sourceMs >= item.startMs && sourceMs < item.endMs);
  const item = index >= 0 ? items[index] : undefined;
  return item ? { index, item } : undefined;
}

export function targetList(value: TargetValue): readonly string[] {
  return typeof value === 'string' ? [value] : value;
}

export function addTarget(current: TargetValue, next: string): TargetValue {
  const unique: string[] = [];
  for (const item of [...targetList(current), next]) {
    if (!unique.includes(item)) unique.push(item);
  }
  expect(unique[0], 'Expected at least one target');
  return unique.length === 1 ? unique[0] : unique;
}

export function removeTarget(current: TargetValue, index: number): TargetValue | undefined {
  const list = [...targetList(current)];
  if (index < 0 || index >= list.length) return current;
  list.splice(index, 1);
  if (!list.length) return undefined;
  expect(list[0], 'Expected at least one target');
  return list.length === 1 ? list[0] : list;
}

export function codePanes(code: CodeMap): readonly CodePaneEntry[] {
  if (code.mode === 'multi') {
    return Object.entries(code.panes).map(([id, surface]) => ({ id, surface }));
  }
  return [{ id: undefined, surface: code }];
}

export function codeSurfaceFor(code: CodeMap | undefined, pane?: string): CodeSurface | undefined {
  if (!code) return undefined;
  if (code.mode === 'multi') {
    if (pane !== undefined) {
      return Object.hasOwn(code.panes, pane) ? code.panes[pane] : undefined;
    }
    const entries = Object.values(code.panes);
    return entries.length === 1 ? entries[0] : undefined;
  }
  return pane === undefined ? code : undefined;
}
