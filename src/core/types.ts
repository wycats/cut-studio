export type TargetValue = string | string[];

export type PaletteId = 'light' | 'dark' | 'preview';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export type MediaScale = 1 | 2;

export interface VideoMedia {
  kind: 'video';
  file: 'capture.mp4';
  width: number;
  height: number;
  scale: MediaScale;
  fps: 30;
  frameCount: number;
}

export interface StillMedia {
  kind: 'still';
  file: 'capture.png' | 'capture.svg';
  width: number;
  height: number;
  scale: MediaScale;
  durationMs: number;
}

export type Media = VideoMedia | StillMedia;

export interface Provenance {
  recordedAt?: string | undefined;
  producer?: {
    name: string;
    version?: string | undefined;
  } | undefined;
  build?: {
    scope: string;
    fingerprint: string;
  } | undefined;
  metadata?: Record<string, JsonValue> | undefined;
}

export interface DisclosurePolicy {
  text: string;
  tint?: PaletteId | undefined;
}

export type PacingPolicy = 'advisory' | 'strict';

export interface PresentationPolicy {
  disclosure?: DisclosurePolicy | undefined;
  pacing?: PacingPolicy | undefined;
}

export type EvidenceEvent =
  | {
      kind: 'marker';
      at: number;
      name: string;
      label?: string | undefined;
    }
  | {
      kind: 'press';
      at: number;
      x: number;
      y: number;
    }
  | {
      kind: 'wait-start';
      at: number;
      reason: string;
    }
  | {
      kind: 'wait-end';
      at: number;
    }
  | {
      kind: 'protect-start';
      at: number;
      reason: string;
    }
  | {
      kind: 'protect-end';
      at: number;
    };

export interface BoundFrame {
  tMs: number;
  boxes: Record<string, Rect>;
}

export interface CodeLine {
  line: number;
  y: number;
  height: number;
  text?: string | undefined;
}

export interface CodeSymbol {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
}

export interface CodeSurface {
  file: string;
  x: number;
  width: number;
  /** Normalized left edge of column 1 in the monospace editor (defaults to `x`). */
  textX?: number | undefined;
  /** Normalized width of one monospace character cell (enables column-accurate text selection). */
  charWidth?: number | undefined;
  lines: CodeLine[];
  symbols: CodeSymbol[];
}

export interface SingleCodeMap extends CodeSurface {
  mode: 'static';
}

export interface MultiCodeMap {
  mode: 'multi';
  panes: Record<string, CodeSurface>;
}

export type CodeMap = MultiCodeMap | SingleCodeMap;

export interface TakeManifestV2 {
  schemaVersion: 2;
  media: Media;
  provenance: Provenance;
  policy?: PresentationPolicy | undefined;
}

export interface Take {
  schemaVersion: 2;
  media: Media;
  provenance: Provenance;
  policy?: PresentationPolicy | undefined;
  events: EvidenceEvent[];
  bounds: BoundFrame[];
  code?: CodeMap | undefined;
}

export type Takes = Readonly<Record<string, Take>>;

export interface TakeBadge {
  id: string;
  label: string;
  tone: 'neutral' | 'accent' | 'warning';
}

export interface TakeSummary {
  pin: string;
  scene: string;
  media: 'capture.mp4' | 'capture.png' | 'capture.svg';
  durationMs: number;
  recordedAt: string;
  disclosure?: DisclosurePolicy | undefined;
  badges: TakeBadge[];
  build?: Provenance['build'];
}

export interface Interval {
  startMs: number;
  endMs: number;
}

export interface AnchorSpan extends Interval {
  target: TargetValue;
}

export interface CaptionSpan extends Interval {
  text: string;
}

export type CompressionRate = 1.5 | 2 | 3 | 4 | 6 | 8;

export interface CompressionSpan extends Interval {
  rate: CompressionRate;
}

export interface ChapterCard {
  title: string;
  subtitle?: string | undefined;
  durationMs: number;
}

export interface Clip {
  take: string;
  durationMs?: number | undefined;
  chapter?: ChapterCard | undefined;
  boundary: string | null;
  tint: PaletteId;
  spotlights: AnchorSpan[];
  punches: AnchorSpan[];
  captions: CaptionSpan[];
  compression: CompressionSpan[];
  pressRings: boolean;
}

export interface CutManifest {
  schemaVersion: 1;
  inset: number;
  clips: Clip[];
}

export interface StudioProject {
  name: string;
  cut: CutManifest;
  takes: Record<string, Take>;
}

export type TrackKey = 'captions' | 'spotlights' | 'punches' | 'compression';

export interface ProtectedWindow extends Interval {
  readonly reason: string;
}

export interface TakeMarker {
  readonly at: number;
  readonly name: string;
  readonly label: string;
}

export interface TrimLimits {
  readonly min: number;
  readonly max: number;
}

export interface OutputSpec {
  readonly logicalWidth: number;
  readonly logicalHeight: number;
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor: MediaScale;
  readonly fps: 30;
  readonly frameCount: number;
}

export interface ResolvedClip {
  readonly clipIndex: number;
  readonly clip: Clip;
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

export interface ResolvedPresentation {
  readonly boundary: string | null;
  readonly tint: PaletteId;
  readonly editable: {
    readonly boundary: boolean;
    readonly tint: boolean;
  };
}

export interface ChapterItem {
  readonly clipIndex: number;
  readonly title: string;
  readonly state: 'done' | 'current' | 'upcoming';
}

export interface PressRingState {
  readonly x: number;
  readonly y: number;
  readonly progress: number;
  readonly radius: number;
  readonly opacity: number;
  readonly dotOpacity: number;
}

export interface ActiveSpotlight {
  readonly rects: readonly Rect[];
  readonly opacity: number;
}

export interface TimelineFrameState {
  readonly outputMs: number;
  readonly clipIndex: number;
  readonly take: string;
  readonly sourceMs: number;
  readonly rate: 1 | CompressionRate;
  readonly accelerated: boolean;
  readonly inset: number;
  readonly tint: PaletteId;
  readonly boundary: string | null;
  readonly chapter: string | null;
  readonly chapterSubtitle: string | null;
  readonly chapterOpacity: number;
  readonly toc: readonly ChapterItem[] | null;
  readonly caption: string | null;
  readonly captionOpacity: number;
  readonly crop: Rect;
  readonly viewport: Rect;
  readonly spotlight: Rect | null;
  readonly spotlightRects: readonly Rect[] | null;
  readonly spotlightOpacity: number;
  readonly activeSpotlights?: readonly ActiveSpotlight[] | null;
  readonly ring: PressRingState | null;
}

export interface CaptionCue {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

export interface SourcePosition {
  readonly clipIndex: number;
  readonly take: string;
  readonly sourceMs: number;
  readonly inChapter: boolean;
}

export type CompositionDiagnostic =
  | {
      readonly code: 'mixed-build';
      readonly scope: string;
      readonly clipIndices: readonly number[];
      readonly message: string;
    }
  | {
      readonly code: 'realtime-override';
      readonly clipIndex: number;
      readonly span: Interval;
      readonly reasons: readonly string[];
      readonly message: string;
    };

export interface Composition {
  readonly cut: CutManifest;
  readonly takes: Takes;
  readonly durationMs: number;
  readonly durationTicks: number;
  readonly output: OutputSpec;
  readonly clips: readonly ResolvedClip[];
  readonly diagnostics: readonly CompositionDiagnostic[];
  frameAt(outputTimeMs: number): TimelineFrameState;
  frameAtSettled(outputTimeMs: number): TimelineFrameState;
  frameAtIndex(index: number): TimelineFrameState;
  outputAt(clipIndex: number, sourceMs: number): number;
  sourceAt(outputTimeMs: number): SourcePosition;
  captions(): CaptionCue[];
  webVtt(): string;
  free(): void;
}

export interface LayoutSummary {
  readonly clips: readonly ResolvedClip[];
  readonly durationMs: number;
  readonly durationTicks: number;
}

export interface CodePosition {
  readonly line: number;
  readonly column?: number | undefined;
}

export type Target =
  | { readonly kind: 'region'; readonly id: string }
  | {
      readonly kind: 'code';
      readonly pane?: string | undefined;
      readonly start: CodePosition;
      readonly end: CodePosition;
    };

export interface LineRangeTarget {
  readonly pane?: string | undefined;
  readonly startLine: number;
  readonly endLine: number;
  readonly startCol?: number | undefined;
  readonly endCol?: number | undefined;
}

export interface ResolvedTarget {
  readonly bounds: Rect;
  readonly regions: readonly Rect[];
}

export interface ProjectionView {
  readonly crop: Rect;
  readonly viewport: Rect;
}

export interface CodeCursor {
  readonly line: number;
  readonly col?: number | undefined;
  readonly inText: boolean;
}

export interface CodePaneEntry {
  readonly id: string | undefined;
  readonly surface: CodeSurface;
}

export interface CodePaneHit {
  readonly pane: string | undefined;
  readonly surface: CodeSurface;
  readonly cursor: CodeCursor;
}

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
  readonly tint: PaletteId;
  readonly layoutMetrics: OverlayLayoutMetrics;
  readonly [key: string]: unknown;
}

export interface RenderedOverlayWithLayout {
  readonly svg: string;
  readonly layout: OverlayLayoutMetrics;
}

export interface ParseTakeFilesInput {
  readonly manifest: unknown;
  readonly events: readonly unknown[];
  readonly bounds: readonly unknown[];
  readonly code?: unknown;
  readonly recordedAt?: string | undefined;
}
