import type { Interval } from '../../../core/index.ts';

export function packSpotlights(spans: readonly Interval[], pinned?: { index: number; row: number }) {
  const rows: number[] = [];
  const ends: number[] = [];
  const reserved = pinned && spans[pinned.index];
  const order = Array.from(spans.entries()).sort(([, a], [, b]) => a.startMs - b.startMs);
  for (const [index, span] of order) {
    if (pinned && index === pinned.index) {
      rows[index] = pinned.row;
      continue;
    }
    // Reserve the dragged span even for siblings that now sort before it.
    const blocked = reserved && span.startMs < reserved.endMs && span.endMs > reserved.startMs
      ? pinned?.row
      : undefined;
    let row = 0;
    while (row === blocked || (ends[row] ?? 0) > span.startMs) row++;
    ends[row] = span.endMs;
    rows[index] = row;
  }
  return { rows, depth: Math.max(ends.length, (pinned?.row ?? 0) + 1) };
}
