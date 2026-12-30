import { expect } from '../../expect.ts';
import {
  clipSourceDurationMs,
  compressionRate,
  intervalAtPlayhead,
  parseCut,
  resizeStillClip,
  settledOpeningTime,
  sourceToOutput,
  targetBoxAt,
  validateCut,
  type AnchorSpan,
  type Clip,
  type CutManifest,
  type Interval,
  type StudioProject,
  type Take,
} from '../../core/index.ts';
import { fieldMaxLength, isStageFieldEditable, type StageField } from '../policy.ts';
import {
  CompositionCache,
  derive,
  frameFieldFor,
  previewTimeFor,
  selectedItem,
  type DerivedState,
  type DocumentState,
  type SaveConflict,
  type SessionState,
} from './derive.ts';
import {
  HistoryStack,
  type Edge,
  type HistoryEntry,
  type HistoryMeta,
  type HistorySnapshot,
  type IntervalSelection,
  type Selection,
} from './history.ts';
import { idleMode, type DragSource, type Mode, type TargetTrack } from './mode.ts';

export type StoreListener = (derived: DerivedState, store: StudioStore) => void;

const trackActionNoun: Record<IntervalSelection['track'], string> = {
  captions: 'caption',
  spotlights: 'spotlight',
  punches: 'punch-in',
  compression: 'speed',
};

function sortSpotlights(clip: Clip, selected: AnchorSpan): number {
  clip.spotlights.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return clip.spotlights.indexOf(selected);
}

interface ActiveTransaction {
  before: HistorySnapshot;
  kind: 'drag' | 'text';
  meta?: HistoryMeta;
}

export class StudioStore {
  readonly doc: DocumentState;
  readonly session: SessionState;
  private readonly history = new HistoryStack(100);
  private readonly listeners = new Set<StoreListener>();
  private readonly compositionCache = new CompositionCache();
  private transaction: ActiveTransaction | null = null;
  private currentDerived: DerivedState;

  constructor(project: StudioProject, revision: string) {
    validateCut(project.cut, project.takes);
    this.doc = {
      name: project.name,
      cut: project.cut,
      takes: project.takes,
      revision,
      cleanCut: JSON.stringify(project.cut),
      cleanStatus: '',
      conflict: null,
      saveInFlight: false,
    };
    this.session = {
      outputMs: 0,
      selection: null,
      edge: 'startMs',
      mode: idleMode,
      errorStatus: '',
      historyStatus: '',
      trimFeedback: '',
      textDraft: null,
    };
    this.currentDerived = this.compute();
  }

  get derived(): DerivedState {
    return this.currentDerived;
  }

  get inTransaction(): boolean {
    return this.transaction !== null;
  }

  subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.listeners.clear();
    this.compositionCache.dispose();
  }

  private compute(): DerivedState {
    return derive(
      this.doc,
      this.session,
      {
        canUndo: this.history.canUndo,
        canRedo: this.history.canRedo,
        undoLabel: this.history.undoLabel,
        redoLabel: this.history.redoLabel,
        inTransaction: this.transaction !== null,
      },
      this.compositionCache,
    );
  }

  private notify(): void {
    this.currentDerived = this.compute();
    for (const listener of this.listeners) {
      listener(this.currentDerived, this);
    }
  }

  snapshot(): HistorySnapshot {
    return {
      cut: this.doc.cut,
      selection: this.session.selection,
      edge: this.session.edge,
      outputMs: this.currentDerived.frame.outputMs,
    };
  }

  setMode(mode: Mode): void {
    this.session.mode = mode;
    this.notify();
  }

  setTrimFeedback(message: string): void {
    if (this.session.trimFeedback === message) return;

    this.session.trimFeedback = message;
    this.notify();
  }

  setErrorStatus(message: string): void {
    this.session.errorStatus = message;
    this.notify();
  }

  setSaveInFlight(inFlight: boolean): void {
    this.doc.saveInFlight = inFlight;
    this.notify();
  }

  markSaved(savedCutJson: string, revision: string): void {
    this.doc.revision = revision || this.doc.revision;
    this.doc.cleanCut = savedCutJson;
    this.doc.cleanStatus = 'Saved';
    this.doc.conflict = null;
    this.session.errorStatus = '';
    this.session.historyStatus = '';
    this.notify();
  }

  setConflict(conflict: SaveConflict | null): void {
    this.doc.conflict = conflict;
    this.session.errorStatus = '';
    this.session.historyStatus = '';
    this.notify();
  }

  applyExternalProject(project: StudioProject, revision: string, statusLabel = 'Reloaded from disk'): void {
    const before = this.snapshot();
    const takes: Record<string, Take> = { ...this.doc.takes, ...project.takes };
    validateCut(project.cut, takes);

    this.doc.takes = takes;
    this.doc.revision = revision;
    this.doc.cut = project.cut;
    this.doc.cleanCut = JSON.stringify(project.cut);
    this.doc.cleanStatus = statusLabel;
    this.doc.conflict = null;
    this.session.errorStatus = '';
    this.session.historyStatus = '';
    this.session.mode = idleMode;
    this.session.selection = null;
    this.session.textDraft = null;
    this.transaction = null;
    this.history.remember(before, this.doc.cut, { label: statusLabel, scope: 'sequence' });

    const next = this.compute();
    this.session.outputMs = Math.min(this.session.outputMs, next.timeline.durationMs);
    this.notify();
  }

  beginTransaction(source: DragSource, meta?: HistoryMeta): void {
    if (this.session.textDraft) this.finishText(true);
    if (this.transaction) return;

    this.transaction = { before: this.snapshot(), kind: 'drag', ...(meta && { meta }) };
    this.session.mode = { kind: 'dragging', source };
    this.notify();
  }

  endTransaction(): void {
    if (!this.transaction || this.transaction.kind !== 'drag') return;

    const { before, meta } = this.transaction;
    this.transaction = null;
    this.session.mode = idleMode;
    this.session.trimFeedback = '';
    if (this.doc.cut !== before.cut) {
      this.history.remember(before, this.doc.cut, meta);
    }
    this.notify();
  }

  cancelTransaction(): void {
    if (!this.transaction) return;

    const { before } = this.transaction;
    this.transaction = null;
    this.doc.cut = before.cut;
    this.session.selection = before.selection;
    this.session.edge = before.edge;
    this.session.outputMs = before.outputMs;
    this.session.textDraft = null;
    this.session.mode = idleMode;
    this.session.trimFeedback = '';
    this.notify();
  }

  private commitCut(
    change: (draft: CutManifest) => void,
    nextSelection: Selection | null,
    preserveMode = false,
    before = this.snapshot(),
    meta?: HistoryMeta,
  ): boolean {
    if (!preserveMode) {
      this.session.mode = idleMode;
    }

    const draft = structuredClone(this.doc.cut);
    try {
      change(draft);
      const parsed = parseCut(draft);

      validateCut(parsed, this.doc.takes);
      this.doc.cut = parsed;
      this.doc.conflict = null;
      this.session.errorStatus = '';
      this.session.historyStatus = '';
      this.session.selection = nextSelection;
      if (this.transaction) {
        if (meta && !this.transaction.meta) this.transaction.meta = meta;
      } else {
        this.history.remember(before, this.doc.cut, meta);
      }
      return true;
    } catch (error) {
      this.session.errorStatus = error instanceof Error ? error.message : 'Invalid edit';
      this.notify();
      return false;
    }
  }

  seek(outputMs: number, options: { keepPlaying?: boolean } = {}): void {
    if (this.session.mode.kind === 'idle' || this.session.mode.kind === 'retargeting' ||
      (!options.keepPlaying && this.session.mode.kind === 'playing')) {
      this.session.mode = idleMode;
    }

    const previousClipIndex = this.currentDerived.frame.clipIndex;
    const clamped = Math.max(0, Math.min(this.currentDerived.timeline.durationMs, outputMs));
    this.session.outputMs = clamped;
    this.session.historyStatus = '';
    const nextFrame = this.currentDerived.composition.frameAt(clamped);

    if (nextFrame.clipIndex !== previousClipIndex) {
      this.session.selection = null;
    }

    this.notify();
  }

  go(sourceMs: number): void {
    const active = this.currentDerived.activeClip;
    const previewMs = previewTimeFor(active, this.doc.cut.clips.length, sourceMs);
    this.seek(active.offset + sourceToOutput(active.clip, previewMs));
  }

  setEdge(edge: Edge): void {
    if (this.session.edge === edge) return;

    this.session.edge = edge;
    this.notify();
  }

  setOpeningDuration(durationMs: number): boolean {
    const chapter = this.currentDerived.activeClip.clip.chapter;
    if (!chapter || !Number.isFinite(durationMs)) return false;
    const ms = Math.max(34, Math.round(durationMs));
    if (ms === chapter.durationMs) return true;
    return this.editClip(clip => {
      clip.chapter = { ...chapter, durationMs: ms };
    }, { selection: { track: 'opening' }, label: 'Opening length' });
  }

  changeTarget(): void {
    const { selection } = this.session;
    if (this.transaction || !selection || (selection.track !== 'spotlights' && selection.track !== 'punches')) return;
    const { track, index } = selection;
    const { frame, activeClip } = this.currentDerived;
    const item = activeClip.clip[track][index];
    if (!item) return;
    if (frame.chapter || frame.sourceMs < item.startMs || frame.sourceMs >= item.endMs) this.go(item.startMs);
    this.setMode({ kind: 'retargeting', track, index });
  }

  applyTarget(track: TargetTrack, target: string): boolean {
    const { mode } = this.session;
    const { activeClip: { clip, take }, frame, canEditSource } = this.currentDerived;
    if (!canEditSource || (mode.kind !== 'idle' && mode.kind !== 'retargeting')) return false;
    if (mode.kind === 'retargeting' && mode.track !== track) return false;

    const startMs = Math.floor(frame.sourceMs);
    const replace = mode.kind === 'retargeting' ? mode.index
      : track === 'punches' ? intervalAtPlayhead(clip.punches, startMs)?.index : undefined;
    if (replace !== undefined) {
      const existing = clip[track][replace];
      if (!existing || !targetBoxAt(take, target, existing.startMs)) return false;
      if (mode.kind !== 'retargeting' && Array.isArray(existing.target)) return false;
      return this.editClip(draft => {
        const item = draft[track][replace];
        expect(item, 'Missing target interval');
        item.target = target;
      }, { selection: { track, index: replace }, label: `Retarget ${trackActionNoun[track]}` });
    }

    const next = track === 'punches' ? clip.punches.find(item => item.startMs > startMs) : undefined;
    const endMs = Math.min(startMs + 1800, next?.startMs ?? clipSourceDurationMs(clip, take));
    const selection = { track, index: next ? clip.punches.indexOf(next) : clip[track].length };
    return this.editClip(draft => {
      const inserted = { startMs, endMs, target };
      draft[track].splice(selection.index, 0, inserted);
      if (track === 'spotlights') selection.index = sortSpotlights(draft, inserted);
    }, { selection, edge: 'startMs', label: track === 'spotlights' ? 'Spotlight' : 'Punch in' });
  }

  select(next: Selection | null, edge: Edge = 'startMs', seekToEdge = true): void {
    if (this.session.textDraft) this.finishText(true);
    if (this.session.mode.kind === 'retargeting') this.session.mode = idleMode;
    this.session.historyStatus = '';
    if (!next) {
      this.session.selection = null;
      this.notify();
      return;
    }

    const active = this.currentDerived.activeClip;
    if (next.track === 'opening') {
      if (!active.clip.chapter) return;
      this.session.selection = next;
      this.seek(active.offset + settledOpeningTime(active.clip));
      return;
    }
    if (!active.clip[next.track][next.index]) return;

    this.session.selection = next;
    this.session.edge = edge;
    if (seekToEdge) {
      const item = selectedItem(active.clip, next);
      const ms = edge === 'endMs' ? item[edge] - 1 : item[edge];
      this.go(ms);
    } else {
      this.notify();
    }
  }

  editClip(
    change: (clip: Clip) => void,
    options: { selection?: Selection | null; previewMs?: number; edge?: Edge; label?: string } = {},
  ): boolean {
    const clipIndex = this.currentDerived.frame.clipIndex;
    const nextSelection = options.selection !== undefined ? options.selection : this.session.selection;
    const preserveMode = this.transaction !== null;
    if (options.edge) this.session.edge = options.edge;

    const ok = this.commitCut(
      draft => {
        const clip = draft.clips[clipIndex];
        expect(clip, 'Missing edited clip');
        change(clip);
      },
      nextSelection,
      preserveMode,
      this.snapshot(),
      options.label ? { label: options.label, scope: 'clip' } : undefined,
    );
    if (!ok) return false;

    const recomputed = this.compute();
    const part = recomputed.timeline.clips[clipIndex];
    expect(part, 'Missing active clip after edit');
    const previewOpening = this.currentDerived.frame.chapter !== null || options.selection?.track === 'opening';
    const local = previewOpening && options.previewMs === undefined
      ? settledOpeningTime(part.clip)
      : sourceToOutput(part.clip, options.previewMs ?? this.currentDerived.frame.sourceMs);
    this.session.outputMs = Math.max(0, Math.min(recomputed.timeline.durationMs, part.offset + local));
    this.notify();
    return true;
  }

  setInset(percent: number): boolean {
    const ok = this.commitCut(
      draft => {
        draft.inset = percent / 100;
      },
      this.session.selection,
      this.transaction !== null,
      this.snapshot(),
      { label: 'Inset', scope: 'cut' },
    );
    if (!ok) return false;

    this.notify();
    return true;
  }

  setStillDuration(durationMs: number): boolean {
    const active = this.currentDerived.activeClip;
    if (active.take.media.kind !== 'still') return false;

    const clampedPreview = Math.min(this.currentDerived.frame.sourceMs, Math.max(0, durationMs - 1));
    return this.editClip(
      clip => {
        resizeStillClip(clip, durationMs);
      },
      { previewMs: clampedPreview, label: 'Still duration' },
    );
  }

  trim(selection: IntervalSelection, edge: Edge, ms: number): IntervalSelection | null {
    const item = selectedItem(this.currentDerived.activeClip.clip, selection);
    if (item[edge] === ms) return selection;

    const resolved = { ...selection };
    const ok = this.editClip(
      clip => {
        if (selection.track === 'spotlights') {
          const spotlight = clip.spotlights[selection.index];
          expect(spotlight, 'Missing selected spotlight');
          spotlight[edge] = ms;
          resolved.index = sortSpotlights(clip, spotlight);
        } else {
          selectedItem(clip, selection)[edge] = ms;
        }
      },
      {
        selection: resolved,
        edge,
        previewMs: edge === 'endMs' ? ms - 1 : ms,
        label: `Trim ${trackActionNoun[selection.track]}`,
      },
    );
    return ok ? resolved : null;
  }

  move(selection: IntervalSelection, startMs: number): IntervalSelection | null {
    const item = selectedItem(this.currentDerived.activeClip.clip, selection);
    if (item.startMs === startMs) return selection;

    const span = item.endMs - item.startMs;
    const endMs = startMs + span;
    const resolved = { ...selection };
    const ok = this.editClip(
      clip => {
        if (selection.track === 'spotlights') {
          const spotlight = clip.spotlights[selection.index];
          expect(spotlight, 'Missing selected spotlight');
          spotlight.startMs = startMs;
          spotlight.endMs = endMs;
          resolved.index = sortSpotlights(clip, spotlight);
        } else {
          const targetItem = selectedItem(clip, selection);
          targetItem.startMs = startMs;
          targetItem.endMs = endMs;
        }
      },
      {
        selection: resolved,
        edge: 'startMs',
        previewMs: startMs,
        label: `Move ${trackActionNoun[selection.track]}`,
      },
    );
    return ok ? resolved : null;
  }

  accelerate(span: Interval): boolean {
    const items = this.currentDerived.activeClip.clip.compression;
    const index = items.filter(item => item.endMs <= span.startMs).length;
    const next: Selection = { track: 'compression', index };
    const changed = this.editClip(
      clip => {
        clip.compression.splice(index, 0, { ...span, rate: compressionRate });
      },
      { selection: next, edge: 'startMs', label: 'Speed' },
    );
    if (changed) {
      this.select(next, 'startMs', true);
    }
    return changed;
  }

  removeSelection(): boolean {
    const { textDraft, selection } = this.session;
    if (!selection || this.session.mode.kind === 'retargeting') return false;
    if (textDraft) {
      const original = this.doc.cut.clips[textDraft.clipIndex];
      const newCaption = textDraft.field === 'caption' && textDraft.clip.captions.length !== original?.captions.length;
      this.finishText(textDraft.field === 'boundary');
      if (textDraft.previewCut || newCaption) return true;
    }

    if (selection.track === 'opening') {
      return this.editClip(clip => {
        delete clip.chapter;
      }, { selection: null, previewMs: 0, label: 'Delete opening card' });
    }
    const { track, index } = selection;
    return this.editClip(clip => {
      clip[track].splice(index, 1);
    }, { selection: null, label: `Delete ${trackActionNoun[track]}` });
  }

  editSequence(change: (clips: Clip[]) => void, activeIndex: number, localMs = 0, label = 'Sequence'): boolean {
    if (this.session.textDraft) this.finishText(true);

    const ok = this.commitCut(({ clips }) => {
      change(clips);
    }, null, false, this.snapshot(), { label, scope: 'sequence' });
    if (!ok) return false;

    this.session.mode = idleMode;
    const recomputed = this.compute();
    const part = recomputed.timeline.clips[activeIndex];
    expect(part, 'Missing sequence clip');
    this.session.outputMs = Math.max(0, Math.min(recomputed.timeline.durationMs, part.offset + localMs));
    this.notify();
    return true;
  }

  removeClip(index: number): boolean {
    if (this.doc.cut.clips.length <= 1) return false;

    const active = this.currentDerived.frame.clipIndex;
    const next = index < active ? active - 1 : Math.min(active, this.doc.cut.clips.length - 2);
    const localMs = index === active
      ? 0
      : this.currentDerived.frame.outputMs - this.currentDerived.activeClip.offset;
    return this.editSequence(clips => clips.splice(index, 1), next, localMs, 'Remove clip');
  }

  reorderClip(from: number, to: number): boolean {
    if (from === to) return false;

    return this.editSequence(clips => {
      const [moved] = clips.splice(from, 1);
      expect(moved, 'Missing dragged clip');
      clips.splice(to, 0, moved);
    }, to, 0, 'Move clip');
  }

  addTakeClip(pin: string, take: Take, clip: Clip, edge?: number): boolean {
    this.doc.takes[pin] = take;
    const index = Math.min(edge ?? this.doc.cut.clips.length, this.doc.cut.clips.length);
    return this.editSequence(
      clips => clips.splice(index, 0, clip),
      index,
      settledOpeningTime(clip),
      'Add clip',
    );
  }

  captionAtPlayhead(): { next: IntervalSelection; span: Interval | null } {
    const active = this.currentDerived.activeClip;
    const items = active.clip.captions;
    const sourceMs = this.currentDerived.frame.sourceMs;
    const duration = clipSourceDurationMs(active.clip, active.take);
    const activeCaption = intervalAtPlayhead(items, sourceMs);
    if (activeCaption) {
      return { next: { track: 'captions', index: activeCaption.index }, span: null };
    }

    const index = items.filter(item => item.endMs <= sourceMs).length;
    const startMs = Math.floor(sourceMs);
    const following = items.find(entry => entry.startMs > startMs);
    return {
      next: { track: 'captions', index },
      span: { startMs, endMs: Math.min(startMs + 1800, following?.startMs ?? duration) },
    };
  }

  compressionAtPlayhead(): { next: IntervalSelection; span: Interval | null } {
    const active = this.currentDerived.activeClip;
    const items = active.clip.compression;
    const sourceMs = this.currentDerived.frame.sourceMs;
    const duration = clipSourceDurationMs(active.clip, active.take);
    const existing = intervalAtPlayhead(items, sourceMs);
    if (existing) {
      return { next: { track: 'compression', index: existing.index }, span: null };
    }

    const index = items.filter(item => item.endMs <= sourceMs).length;
    const startMs = Math.floor(sourceMs);
    const following = items.find(entry => entry.startMs > startMs);
    const endMs = Math.min(startMs + 2000, following?.startMs ?? duration);
    if (endMs <= startMs) {
      return { next: { track: 'compression', index }, span: null };
    }

    return {
      next: { track: 'compression', index },
      span: { startMs, endMs },
    };
  }

  startText(field: StageField): boolean {
    if (this.session.mode.kind !== 'idle' || this.transaction) return false;

    const active = this.currentDerived.activeClip;
    if (!isStageFieldEditable(active.clip, active.take, field)) return false;

    const before = this.snapshot();
    const clip = structuredClone(active.clip);
    let nextSelection = this.session.selection;
    let previewCut: CutManifest | undefined;

    if (field === 'caption') {
      if (!this.currentDerived.canEditSource) return false;
      const { next, span } = this.captionAtPlayhead();
      if (span) {
        clip.captions.splice(next.index, 0, { ...span, text: '' });
      } else {
        before.selection = next;
        before.edge = 'startMs';
      }
      nextSelection = next;
      this.session.edge = 'startMs';
    } else if (field === 'chapter' || field === 'subtitle') {
      nextSelection = { track: 'opening' };
      if (!clip.chapter) {
        clip.chapter = { title: '', durationMs: 1400 };
        // The timing composition needs a valid title. Keep it separate from both the blank draft and the document.
        const clips = [...this.doc.cut.clips];
        clips[active.clipIndex] = { ...clip, chapter: { ...clip.chapter, title: '…' } };
        previewCut = { ...this.doc.cut, clips };
      }
      this.session.outputMs = active.offset + settledOpeningTime(clip);
    }

    const initialText = field === 'chapter' ? clip.chapter?.title ?? ''
      : field === 'subtitle' ? clip.chapter?.subtitle ?? ''
      : this.currentDerived.frame[frameFieldFor(field)] ?? '';
    this.transaction = { before, kind: 'text' };
    this.session.selection = nextSelection;
    this.session.mode = { kind: 'editingText', field };
    this.session.textDraft = {
      field,
      clipIndex: active.clipIndex,
      clip,
      text: initialText,
      ...(previewCut && { previewCut }),
    };
    this.notify();
    return true;
  }

  previewText(rawValue: string): void {
    const draft = this.session.textDraft;
    if (!draft) return;

    const value = rawValue.replaceAll('\n', '').slice(0, fieldMaxLength[draft.field]);
    draft.text = value;

    if (draft.field === 'caption' && this.session.selection?.track === 'captions') {
      const caption = draft.clip.captions[this.session.selection.index];
      if (caption) caption.text = value;
    } else if ((draft.field === 'chapter' || draft.field === 'subtitle') && draft.clip.chapter) {
      draft.clip.chapter[draft.field === 'chapter' ? 'title' : 'subtitle'] = value;
    } else if (draft.field === 'boundary') {
      draft.clip.boundary = value;
    }

    this.notify();
  }

  finishText(commit: boolean): { field: StageField; committed: boolean } | null {
    const draft = this.session.textDraft;
    const tx = this.transaction;
    if (!draft || !tx || tx.kind !== 'text') return null;

    const nextSelection = this.session.selection;
    const trimmed = draft.text.trim();
    this.session.textDraft = null;
    this.transaction = null;
    this.session.mode = idleMode;
    this.session.selection = tx.before.selection;
    this.session.edge = tx.before.edge;

    let committed = false;
    if (commit && (trimmed || draft.field === 'subtitle')) {
      if (!trimmed && draft.clip.chapter) delete draft.clip.chapter.subtitle;
      const label = draft.field === 'caption' ? 'Caption'
        : draft.field === 'boundary' ? 'Boundary'
          : 'Opening card';
      const ok = this.commitCut(cutDraft => {
        const clip = cutDraft.clips[draft.clipIndex];
        expect(clip, 'Missing edited clip');
        Object.assign(clip, draft.clip);
      }, nextSelection, false, tx.before, { label, scope: 'clip' });
      if (ok) {
        committed = true;
        if (draft.field === 'caption') this.session.edge = 'startMs';
      }
    }

    if (!committed) this.session.outputMs = tx.before.outputMs;
    this.notify();
    return { field: draft.field, committed };
  }

  undo(): boolean {
    if (this.transaction) return false;

    const entry = this.history.undo(this.snapshot());
    if (!entry) return false;

    this.applyHistory(entry, 'Undid');
    return true;
  }

  redo(): boolean {
    if (this.transaction) return false;

    const entry = this.history.redo(this.snapshot());
    if (!entry) return false;

    this.applyHistory(entry, 'Redid');
    return true;
  }

  private applyHistory(entry: HistoryEntry, verb: 'Undid' | 'Redid'): void {
    const previousClipIndex = this.currentDerived.frame.clipIndex;
    const { snapshot, label, scope } = entry;
    this.doc.cut = snapshot.cut;
    this.doc.conflict = null;
    this.session.errorStatus = '';
    this.session.mode = idleMode;
    this.session.textDraft = null;

    if (scope === 'cut') {
      const next = this.compute();
      this.session.outputMs = Math.min(this.session.outputMs, next.timeline.durationMs);
      this.session.historyStatus = `${verb} ${label}`;
    } else {
      this.session.outputMs = snapshot.outputMs;
      this.session.selection = snapshot.selection;
      this.session.edge = snapshot.edge;
      const nextClipIndex = this.compute().frame.clipIndex;
      this.session.historyStatus = nextClipIndex !== previousClipIndex
        ? `${verb} ${label} · Clip ${String(nextClipIndex + 1).padStart(2, '0')}`
        : '';
    }

    this.notify();
  }
}
