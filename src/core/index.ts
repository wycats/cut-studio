/**
 * Pure Cut Studio core facade backed by the Rust `cut-studio-core` WebAssembly
 * module (`cut-studio-wasm`): Evidence v2 & Cut v1 validation, exact integer-tick
 * `Composition` engine, target & code-range codec, Geist-measured `OverlayScene`
 * layout/SVG projection, WebVTT export, and read-only legacy v1 take translation.
 *
 * - **Node.js (`import ... from 'cut-studio'`):** auto-initializes synchronously
 *   via the `"node"` package export condition.
 * - **Browsers:** call `await initCore(wasmUrl?)` once before invoking WASM functions.
 *
 * @packageDocumentation
 * @category Packages
 */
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
  evaluateCutAtJson,
  formatLineTarget as wasmFormatLineTarget,
  formatTargetJson,
  hitTestCodeCursorJson,
  hitTestCodePanesJson,
  initSync,
  initialClipJson,
  latencyWindowsJson,
  layoutJson,
  measureGeistPx as wasmMeasureGeistPx,
  outputToSourceJson,
  overlayLayoutJson,
  overriddenRealtimeReasonsJson,
  parseBoundFrameJson,
  parseClipJson,
  parseCodeMapJson,
  parseCutJson,
  parseEvidenceEventJson,
  parseLineTargetJson,
  parseProjectJson,
  parseTakeFilesJson,
  parseTakeJson,
  parseTakeManifestJson,
  parseTakeSummariesJson,
  parseTargetJson,
  projectOverlaySvgJson,
  projectRectJson,
  protectedWindowsJson,
  renderOverlayWithLayoutJson,
  resizeStillClipJson,
  resolvePresentationJson,
  resolveTargetJson,
  sourceToOutputJson,
  stillDurationFloorMsJson,
  summarizeTakeManifestJson,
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
  CompressionRate,
  CutManifest,
  EvidenceEvent,
  Interval,
  LayoutSummary,
  LineRangeTarget,
  Media,
  OutputSpec,
  OverlayLayoutMetrics,
  OverlayScene,
  ParseTakeFilesInput,
  PresentationPolicy,
  ProjectionView,
  ProtectedWindow,
  Rect,
  RenderedOverlayWithLayout,
  ResolvedClip,
  ResolvedPresentation,
  ResolvedTarget,
  SourcePosition,
  StudioProject,
  Take,
  TakeBadge,
  TakeManifestV2,
  TakeMarker,
  TakeSummary,
  Takes,
  Target,
  TargetValue,
  TimelineFrameState,
  TrackKey,
  TrimLimits,
} from './types.ts';

export * from './types.ts';

export const canvas = {
  width: 1280,
  height: 720,
} as const;

export const fps = 30 as const;
export const compressionRate = 4 as const;
export const compressionRates: readonly CompressionRate[] = [1.5, 2, 3, 4, 6, 8] as const;
export const subtitleLeading = 1.32;

export function formatSpeedRate(rate: number): string {
  return Number.isInteger(rate) ? `${rate}×` : `${rate}×`;
}

/** Exact internal clock: 24 ticks/ms = 24,000 ticks/s = 800 ticks per 30 fps frame. */
export const TICKS_PER_MS = 24;
export const TICKS_PER_FRAME = (1000 * TICKS_PER_MS) / fps; // 800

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

export const previewLabel = 'Internal preview · Not in Marketplace';

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;

export function isValidName(value: string): boolean {
  return NAME_RE.test(value);
}

let wasmReady = false;
let wasmInitPromise: Promise<void> | null = null;

function asError(error: unknown): Error {
  if (error instanceof Error) return error;
  const message = String(error);
  if (message === 'Time outside cut') {
    return new RangeError(message);
  }
  return new Error(message);
}

function callWasm<T>(fn: () => T): T {
  if (!wasmReady) {
    throw new Error(
      'Cut Studio WASM core is not initialized. Call `await initCore()` in browser environments (Node auto-initializes via `cut-studio`).',
    );
  }
  try {
    return fn();
  } catch (error) {
    throw asError(error);
  }
}

export function isCoreInitialized(): boolean {
  return wasmReady;
}

export function initCoreSync(module: BufferSource | WebAssembly.Module): void {
  if (wasmReady) return;
  initSync({ module });
  wasmReady = true;
}

export async function initCore(
  input?: string | URL | Response | BufferSource | WebAssembly.Module,
): Promise<void> {
  if (wasmReady) return;
  if (!wasmInitPromise) {
    wasmInitPromise = Promise.resolve(wasmInit(input))
      .then(() => {
        wasmReady = true;
      })
      .catch(error => {
        wasmInitPromise = null;
        throw asError(error);
      });
  }
  await wasmInitPromise;
}

// ---------------------------------------------------------------------------
// Schema parsing & validation (single source of truth in Rust cut-studio-core)
// ---------------------------------------------------------------------------

export function parseCut(raw: unknown): CutManifest {
  return JSON.parse(callWasm(() => parseCutJson(JSON.stringify(raw)))) as CutManifest;
}

export function parseClip(raw: unknown): Clip {
  return JSON.parse(callWasm(() => parseClipJson(JSON.stringify(raw)))) as Clip;
}

export function parseTake(raw: unknown): Take {
  return JSON.parse(callWasm(() => parseTakeJson(JSON.stringify(raw)))) as Take;
}

export function parseTakeManifest(raw: unknown): TakeManifestV2 {
  return JSON.parse(callWasm(() => parseTakeManifestJson(JSON.stringify(raw)))) as TakeManifestV2;
}

export function parseProject(raw: unknown): StudioProject {
  return JSON.parse(callWasm(() => parseProjectJson(JSON.stringify(raw)))) as StudioProject;
}

export function parseTakeSummaries(raw: unknown): TakeSummary[] {
  return JSON.parse(callWasm(() => parseTakeSummariesJson(JSON.stringify(raw)))) as TakeSummary[];
}

export function parseTakeFiles(input: ParseTakeFilesInput): Take {
  return JSON.parse(callWasm(() => parseTakeFilesJson(JSON.stringify(input)))) as Take;
}

export function summarizeTakeManifest(
  rawManifest: unknown,
  pin: string,
  scene: string,
  fallbackRecordedAt: string,
): TakeSummary {
  return JSON.parse(
    callWasm(() =>
      summarizeTakeManifestJson(JSON.stringify(rawManifest), pin, scene, fallbackRecordedAt),
    ),
  ) as TakeSummary;
}

export function parseBoundFrame(raw: unknown): BoundFrame {
  return JSON.parse(callWasm(() => parseBoundFrameJson(JSON.stringify(raw)))) as BoundFrame;
}

export function parseEvidenceEvent(raw: unknown): EvidenceEvent {
  return JSON.parse(callWasm(() => parseEvidenceEventJson(JSON.stringify(raw)))) as EvidenceEvent;
}

export function parseCodeMap(raw: unknown): CodeMap {
  return JSON.parse(callWasm(() => parseCodeMapJson(JSON.stringify(raw)))) as CodeMap;
}

// ---------------------------------------------------------------------------
// Composition, timeline evaluation, and WebVTT
// ---------------------------------------------------------------------------

export function validateCut(cut: CutManifest, takes: Takes): void {
  callWasm(() => validateCutJson(JSON.stringify(cut), JSON.stringify(takes)));
}

export function compose(cut: CutManifest, takes: Takes): Composition {
  const handle = callWasm(() => new WasmComposition(JSON.stringify(cut), JSON.stringify(takes)));
  const output = JSON.parse(callWasm(() => handle.outputSpecJson())) as OutputSpec;
  const clips = JSON.parse(callWasm(() => handle.clipsJson())) as readonly ResolvedClip[];
  const diagnostics = JSON.parse(
    callWasm(() => handle.diagnosticsJson()),
  ) as readonly CompositionDiagnostic[];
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
    frameAtSettled(outputTimeMs: number): TimelineFrameState {
      return JSON.parse(callWasm(() => handle.frameAtSettledJson(outputTimeMs))) as TimelineFrameState;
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
    webVtt(): string {
      return callWasm(() => handle.webVtt());
    },
    free(): void {
      if (freed) return;
      freed = true;
      handle.free();
    },
  };
}

export function layout(cut: CutManifest, takes: Takes): LayoutSummary {
  return JSON.parse(
    callWasm(() => layoutJson(JSON.stringify(cut), JSON.stringify(takes))),
  ) as LayoutSummary;
}

export function evaluateCutAt(
  cut: CutManifest,
  takes: Takes,
  outputTimeMs: number,
): TimelineFrameState {
  return JSON.parse(
    callWasm(() => evaluateCutAtJson(JSON.stringify(cut), JSON.stringify(takes), outputTimeMs)),
  ) as TimelineFrameState;
}

export function webVtt(composition: Composition): string;
export function webVtt(cut: CutManifest, takes: Takes): string;
export function webVtt(cutOrComp: CutManifest | Composition, takes?: Takes): string {
  if ('webVtt' in cutOrComp && typeof cutOrComp.webVtt === 'function') {
    return cutOrComp.webVtt();
  }
  expect(takes, 'Missing takes for webVtt');
  const comp = compose(cutOrComp as CutManifest, takes);
  try {
    return comp.webVtt();
  } finally {
    comp.free();
  }
}

// ---------------------------------------------------------------------------
// Overlay scene layout & SVG projection (variable Geist metrics in Rust)
// ---------------------------------------------------------------------------

export function buildOverlayScene(frame: TimelineFrameState): OverlayScene {
  return JSON.parse(callWasm(() => buildOverlaySceneJson(JSON.stringify(frame)))) as OverlayScene;
}

export function overlayLayout(frame: TimelineFrameState): OverlayLayoutMetrics {
  return JSON.parse(
    callWasm(() => overlayLayoutJson(JSON.stringify(frame))),
  ) as OverlayLayoutMetrics;
}

export function projectOverlaySvg(
  scene: OverlayScene,
  options?: { washId?: string; clipId?: string },
): string {
  return callWasm(() =>
    projectOverlaySvgJson(JSON.stringify(scene), options?.washId ?? null, options?.clipId ?? null),
  );
}

export function renderOverlayWithLayout(
  frame: TimelineFrameState,
  options?: { washId?: string; clipId?: string },
): RenderedOverlayWithLayout {
  return JSON.parse(
    callWasm(() =>
      renderOverlayWithLayoutJson(
        JSON.stringify(frame),
        options?.washId ?? null,
        options?.clipId ?? null,
      ),
    ),
  ) as RenderedOverlayWithLayout;
}

export function renderOverlay(
  frame: TimelineFrameState,
  washId?: string,
  clipId?: string,
): string {
  return renderOverlayWithLayout(frame, {
    ...(washId !== undefined ? { washId } : {}),
    ...(clipId !== undefined ? { clipId } : {}),
  }).svg;
}

export function measureGeistPx(
  text: string,
  fontSize: number,
  weight: number,
  trackingEm = 0,
): number {
  return callWasm(() => wasmMeasureGeistPx(text, fontSize, weight, trackingEm));
}

// ---------------------------------------------------------------------------
// Presentation, pacing, trim limits, and clip helpers
// ---------------------------------------------------------------------------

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
    callWasm(() =>
      editableTrimLimitsJson(JSON.stringify(clip), JSON.stringify(take), track, index),
    ),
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
  rate: 1 | CompressionRate;
  accelerated: boolean;
  chapter: string | null;
} {
  return JSON.parse(callWasm(() => outputToSourceJson(JSON.stringify(clip), localMs))) as {
    sourceMs: number;
    rate: 1 | CompressionRate;
    accelerated: boolean;
    chapter: string | null;
  };
}

// ---------------------------------------------------------------------------
// Target codec & geometry projection
// ---------------------------------------------------------------------------

export function parseTarget(raw: string): Target | undefined {
  return (JSON.parse(callWasm(() => parseTargetJson(raw))) as Target | null) ?? undefined;
}

export function formatTarget(target: Target): string {
  return callWasm(() => formatTargetJson(JSON.stringify(target)));
}

export function parseLineTarget(raw: string): LineRangeTarget | undefined {
  return (
    (JSON.parse(callWasm(() => parseLineTargetJson(raw))) as LineRangeTarget | null) ?? undefined
  );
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

// ---------------------------------------------------------------------------
// Pure JS value micro-helpers (zero schema/timeline/layout duplication)
// ---------------------------------------------------------------------------

export function takeFor(takes: Takes, pin: string): Take {
  const take = takes[pin];
  expect(take, `Missing take: ${pin}`);
  return take;
}

export function mediaDurationTicks(media: Media): number {
  return media.kind === 'video'
    ? media.frameCount * TICKS_PER_FRAME
    : media.durationMs * TICKS_PER_MS;
}

export function mediaExactDurationMs(media: Media): number {
  return mediaDurationTicks(media) / TICKS_PER_MS;
}

export function mediaDurationMs(media: Media): number {
  return media.kind === 'video'
    ? Math.floor((media.frameCount * 1000) / media.fps)
    : media.durationMs;
}

export function mediaFrameCount(media: Media): number {
  return media.kind === 'video'
    ? media.frameCount
    : Math.ceil((media.durationMs * fps) / 1000);
}

export function badgesForTake(manifest: Pick<TakeManifestV2, 'policy'>): TakeBadge[] {
  if (!manifest.policy?.disclosure) return [];
  return [{
    id: 'disclosure',
    label: manifest.policy.disclosure.text,
    tone: manifest.policy.disclosure.tint === 'preview' ? 'accent' : 'neutral',
  }];
}

export function mergePresentationPolicy(
  profilePolicy: PresentationPolicy | undefined,
  scenePolicy: PresentationPolicy | undefined,
  context?: { readonly sceneId: string; readonly profile: string },
): PresentationPolicy | undefined {
  if (!profilePolicy) return scenePolicy;
  if (!scenePolicy) return profilePolicy;

  const sceneLabel = context ? `Scene "${context.sceneId}"` : 'Scene';
  const profileLabel = context ? `stage profile "${context.profile}"` : 'its stage profile';

  if (profilePolicy.disclosure !== undefined && scenePolicy.disclosure !== undefined) {
    throw new Error(
      `${sceneLabel} cannot declare policy.disclosure because ${profileLabel} already defines a mandatory policy.`,
    );
  }

  if (profilePolicy.pacing !== undefined && scenePolicy.pacing !== undefined) {
    throw new Error(
      `${sceneLabel} cannot declare policy.pacing because ${profileLabel} already defines a mandatory policy.`,
    );
  }

  return {
    ...(profilePolicy.disclosure !== undefined
      ? { disclosure: profilePolicy.disclosure }
      : scenePolicy.disclosure !== undefined
        ? { disclosure: scenePolicy.disclosure }
        : {}),
    ...(profilePolicy.pacing !== undefined
      ? { pacing: profilePolicy.pacing }
      : scenePolicy.pacing !== undefined
        ? { pacing: scenePolicy.pacing }
        : {}),
  };
}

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

export function compactTargets(targets: readonly string[]): TargetValue {
  expect(targets[0], 'Expected at least one target');
  return targets.length === 1 ? targets[0] : [...targets];
}

export function addTarget(current: TargetValue, next: string): TargetValue {
  const unique: string[] = [];
  for (const item of [...targetList(current), next]) {
    if (!unique.includes(item)) unique.push(item);
  }
  return compactTargets(unique);
}

export function removeTarget(current: TargetValue, index: number): TargetValue | undefined {
  const list = [...targetList(current)];
  if (index < 0 || index >= list.length) return current;
  list.splice(index, 1);
  if (!list.length) return undefined;
  return compactTargets(list);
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
