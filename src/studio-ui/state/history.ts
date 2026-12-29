import type { CutManifest, Interval } from '../../core/index.ts';
import type { Track } from '../policy.ts';

export type Edge = keyof Interval;

export interface IntervalSelection {
  track: Track;
  index: number;
}

export type Selection = IntervalSelection | { track: 'opening' };

export interface HistorySnapshot {
  cut: CutManifest;
  selection: Selection | null;
  edge: Edge;
  outputMs: number;
}

export class HistoryStack {
  private readonly past: HistorySnapshot[] = [];
  private readonly future: HistorySnapshot[] = [];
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

  remember(before: HistorySnapshot, currentCut: CutManifest): void {
    if (JSON.stringify(before.cut) === JSON.stringify(currentCut)) return;

    this.past.push(before);
    if (this.past.length > this.limit) this.past.shift();
    this.future.length = 0;
  }

  undo(current: HistorySnapshot): HistorySnapshot | null {
    const next = this.past.pop();
    if (!next) return null;

    this.future.push(current);
    return next;
  }

  redo(current: HistorySnapshot): HistorySnapshot | null {
    const next = this.future.pop();
    if (!next) return null;

    this.past.push(current);
    return next;
  }
}
