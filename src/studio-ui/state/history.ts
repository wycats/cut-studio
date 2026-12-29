import type { CutManifest, Interval } from '../../core/index.ts';
import type { Track } from '../policy.ts';

export type Edge = keyof Interval;

export interface IntervalSelection {
  track: Track;
  index: number;
}

export type Selection = IntervalSelection | { track: 'opening' };

export type HistoryScope = 'cut' | 'clip' | 'sequence';

export interface HistoryMeta {
  label: string;
  scope?: HistoryScope;
}

export interface HistorySnapshot {
  cut: CutManifest;
  selection: Selection | null;
  edge: Edge;
  outputMs: number;
}

export interface HistoryEntry {
  snapshot: HistorySnapshot;
  label: string;
  scope: HistoryScope;
}

export class HistoryStack {
  private readonly past: HistoryEntry[] = [];
  private readonly future: HistoryEntry[] = [];
  private readonly limit: number;

  constructor(limit = 100) {
    this.limit = limit;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  get undoLabel(): string | null {
    return this.past.at(-1)?.label ?? null;
  }

  get redoLabel(): string | null {
    return this.future.at(-1)?.label ?? null;
  }

  remember(before: HistorySnapshot, currentCut: CutManifest, meta: HistoryMeta = { label: 'Edit' }): void {
    if (JSON.stringify(before.cut) === JSON.stringify(currentCut)) return;

    this.past.push({
      snapshot: before,
      label: meta.label,
      scope: meta.scope ?? 'clip',
    });
    if (this.past.length > this.limit) this.past.shift();
    this.future.length = 0;
  }

  undo(current: HistorySnapshot): HistoryEntry | null {
    const entry = this.past.pop();
    if (!entry) return null;

    this.future.push({
      snapshot: current,
      label: entry.label,
      scope: entry.scope,
    });
    return entry;
  }

  redo(current: HistorySnapshot): HistoryEntry | null {
    const entry = this.future.pop();
    if (!entry) return null;

    this.past.push({
      snapshot: current,
      label: entry.label,
      scope: entry.scope,
    });
    return entry;
  }
}
