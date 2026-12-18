export { canvas, fps, compressionRate, textLimits } from './core/constants.ts';
export { project, computeGeometry, easeInOutCubic, easeOutCubic, envelope } from './core/geometry.ts';
export type { CanvasRect, NormalizedRect, PixelRect, ProjectionView } from './core/geometry.ts';
export {
  boxAt,
  codeLinesBox,
  codeRangeBoxes,
  describeTarget,
  formatLineTarget,
  formatTarget,
  hitTestCodeCursor,
  parseLineTarget,
  parseTarget,
  resolveTarget,
  targetBoxAt,
  targetBoxesAt,
  unionRects,
} from './core/targets.ts';
export type { CodeCursor, CodePosition, LineRangeTarget, ResolvedTarget, Target } from './core/targets.ts';
export {
  availableLatency,
  editableTrimLimits,
  intervalAtPlayhead,
  latencyWindows,
  outputToSource,
  settledOpeningTime,
  sourceToOutput,
  takeMarkers,
} from './core/time.ts';
export type { TakeMarker, TrackKey } from './core/time.ts';
export {
  chapterOutline,
  compose,
  evaluateCutAt,
  layout,
  resolvePresentation,
  takeFor,
  validateCut,
} from './core/composition.ts';
export type {
  CaptionCue,
  ChapterItem,
  Composition,
  CompositionDiagnostic,
  OutputSpec,
  ResolvedClip,
  ResolvedPresentation,
  SourcePosition,
  TimelineFrameState,
} from './core/composition.ts';
export { formatWebVtt, webVtt } from './core/captions.ts';
