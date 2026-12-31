import { expect } from '../../expect.ts';
import {
  chapterOutline,
  clipSourceDurationMs,
  compose,
  type Clip,
  type Composition,
  type CutManifest,
  type ResolvedClip,
  type ResolvedPresentation,
  type Take,
  type TimelineFrameState,
} from '../../core/index.ts';
import { compositionWarnings, presentationFor, type StageField } from '../policy.ts';
import type { Edge, IntervalSelection, Selection } from './history.ts';
import { isPlaying, type Mode } from './mode.ts';

export interface SaveConflict {
  message: string;
  cut: CutManifest;
  revision: string;
}

export interface DocumentState {
  name: string;
  cut: CutManifest;
  takes: Record<string, Take>;
  revision: string;
  cleanCut: string;
  cleanStatus: string;
  conflict: SaveConflict | null;
  saveInFlight: boolean;
}

export interface TextDraftState {
  field: StageField;
  clipIndex: number;
  clip: Clip;
  text: string;
  previewCut?: CutManifest;
}

export interface SessionState {
  outputMs: number;
  selection: Selection | null;
  edge: Edge;
  mode: Mode;
  errorStatus: string;
  historyStatus: string;
  trimFeedback: string;
  textDraft: TextDraftState | null;
}

export interface DerivedState {
  composition: Composition;
  timeline: { readonly clips: readonly ResolvedClip[]; readonly durationMs: number };
  frame: TimelineFrameState;
  activeClip: ResolvedClip;
  canEditSource: boolean;
  presentation: ResolvedPresentation;
  stageView: TimelineFrameState;
  dirty: boolean;
  statusText: string;
  buildWarning: string;
  activeSelection: Selection | null;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
}

/**
 * Per-store cache owning the live `WasmComposition` handle so multiple mounted
 * `StudioStore` instances stay isolated and release WASM memory cleanly on `dispose()`.
 */
export class CompositionCache {
  private cachedCut: CutManifest | undefined;
  private cachedTakes: Record<string, Take> | undefined;
  private cachedTakesCount = -1;
  private cachedComposition: Composition | undefined;

  get(cut: CutManifest, takes: Record<string, Take>): Composition {
    const takesCount = Object.keys(takes).length;
    if (
      this.cachedComposition
      && this.cachedCut === cut
      && this.cachedTakes === takes
      && this.cachedTakesCount === takesCount
    ) {
      return this.cachedComposition;
    }

    const next = compose(cut, takes);
    this.cachedComposition?.free();
    this.cachedCut = cut;
    this.cachedTakes = takes;
    this.cachedTakesCount = takesCount;
    this.cachedComposition = next;
    return this.cachedComposition;
  }

  dispose(): void {
    this.cachedComposition?.free();
    this.cachedComposition = undefined;
    this.cachedCut = undefined;
    this.cachedTakes = undefined;
    this.cachedTakesCount = -1;
  }
}

export function frameFieldFor(field: StageField): 'caption' | 'chapter' | 'chapterSubtitle' | 'boundary' {
  return field === 'subtitle' ? 'chapterSubtitle' : field;
}

export function selectedItem(clip: Clip, { track, index }: IntervalSelection) {
  const item = clip[track][index];
  expect(item, 'Missing selected interval');

  return item;
}

function previewFrameAt(composition: Composition, outputMs: number, settled: boolean): TimelineFrameState {
  const evaluate = (ms: number) => (settled ? composition.frameAtSettled(ms) : composition.frameAt(ms));
  const frame = evaluate(outputMs);
  const sourceMs = Math.round(frame.sourceMs);
  const delta = sourceMs - frame.sourceMs;
  // Fractional rates can round-trip an integer seek just below a half-open interval.
  // Re-evaluate on the inclusive side so the core resolves the right caption and rate.
  const epsilon = 1e-7;
  if (Math.abs(delta) >= epsilon) return frame;
  const part = composition.clips[frame.clipIndex];
  if (part && outputMs + epsilon < part.end && (delta > 0 ||
    (frame.chapter && part.offset + (part.clip.chapter?.durationMs ?? 0) <= outputMs + epsilon))) {
    return { ...evaluate(outputMs + epsilon), outputMs, sourceMs };
  }
  return delta === 0 ? frame : { ...frame, sourceMs };
}

export function derive(
  doc: DocumentState,
  session: SessionState,
  history: {
    canUndo: boolean;
    canRedo: boolean;
    undoLabel: string | null;
    redoLabel: string | null;
    inTransaction: boolean;
  },
  cache: CompositionCache,
): DerivedState {
  const composition = cache.get(session.textDraft?.previewCut ?? doc.cut, doc.takes);
  const timeline = { clips: composition.clips, durationMs: composition.durationMs };
  const clampedMs = Math.max(0, Math.min(timeline.durationMs, session.outputMs));
  const frame = previewFrameAt(composition, clampedMs, !isPlaying(session.mode));
  const baseClip = timeline.clips[frame.clipIndex];
  expect(baseClip, 'Missing active clip');

  const activeClip = session.textDraft && session.textDraft.clipIndex === frame.clipIndex
    ? { ...baseClip, clip: session.textDraft.clip }
    : baseClip;
  const presentation = presentationFor(activeClip.clip, activeClip.take);

  const { mode } = session;
  let stageView = frame;
  if ((mode.kind === 'idle' || mode.kind === 'retargeting') && mode.fullTake) {
    const { width, height } = activeClip.take.media;
    stageView = {
      ...frame,
      crop: { x: 0, y: 0, width, height },
      spotlight: null,
      spotlightRects: null,
      activeSpotlights: null,
      ring: null,
    };
  } else if (session.textDraft && session.textDraft.clipIndex === frame.clipIndex) {
    stageView = {
      ...frame,
      ...(session.textDraft.field === 'chapter' && {
        toc: chapterOutline(doc.cut, frame.clipIndex, session.textDraft.text),
      }),
      [frameFieldFor(session.textDraft.field)]: session.textDraft.text || ' ',
    };
  }

  const dirty = JSON.stringify(doc.cut) !== doc.cleanCut;
  const statusText = session.errorStatus
    || (doc.conflict ? doc.conflict.message : session.historyStatus || (dirty ? 'Unsaved' : doc.cleanStatus));

  return {
    composition,
    timeline,
    frame,
    activeClip,
    canEditSource: !frame.chapter && frame.outputMs < activeClip.end &&
      frame.sourceMs < clipSourceDurationMs(activeClip.clip, activeClip.take),
    presentation,
    stageView,
    dirty,
    statusText,
    buildWarning: compositionWarnings(composition.diagnostics),
    activeSelection: session.selection,
    canUndo: history.canUndo && !history.inTransaction,
    canRedo: history.canRedo && !history.inTransaction,
    undoLabel: history.inTransaction ? null : history.undoLabel,
    redoLabel: history.inTransaction ? null : history.redoLabel,
  };
}

export function previewTimeFor(clip: ResolvedClip, clipCount: number, ms: number): number {
  const last = clipSourceDurationMs(clip.clip, clip.take);
  return ms === last && clip.clipIndex < clipCount - 1 ? ms - 1 : ms;
}
