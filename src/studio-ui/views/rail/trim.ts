import {
  clipSourceDurationMs,
  describeTarget,
  editableTrimLimits,
  overriddenRealtimeReasons,
  takeMarkers,
  targetBoxAt,
  type Clip,
  type Interval,
  type ProtectedWindow,
  type Take,
  type TakeMarker,
  type TrimLimits,
} from '../../../core/index.ts';
import { selectedItem } from '../../state/derive.ts';
import type { Edge, IntervalSelection } from '../../state/history.ts';
import type { StudioStore } from '../../state/store.ts';

export interface SnapStop extends TakeMarker {
  edge?: Edge;
  disabled?: boolean;
}

function trimRange(item: Interval, edge: Edge, { min, max }: TrimLimits) {
  return edge === 'startMs'
    ? { lower: min, upper: item.endMs - 1 }
    : { lower: item.startMs + 1, upper: max };
}

function collectSnapStops(
  clip: Clip,
  take: Take,
  selection: IntervalSelection,
  lower: number,
  upper: number,
  targetStartAt?: (stopAt: number) => number,
): SnapStop[] {
  const item = selectedItem(clip, selection);
  const stops: SnapStop[] = [...takeMarkers(take)];
  if (selection.track === 'spotlights') {
    for (const [index, sibling] of clip.spotlights.entries()) {
      if (index === selection.index) continue;
      const name = describeTarget(sibling.target, take.code);
      stops.push(
        { at: sibling.startMs, name, label: `${name} · Start`, edge: 'startMs' },
        { at: sibling.endMs, name, label: `${name} · End`, edge: 'endMs' },
      );
    }
  }
  return stops.flatMap(stop => {
    const valid = stop.at >= lower && stop.at <= upper &&
      (!targetStartAt || !('target' in item) || Boolean(targetBoxAt(take, item.target, targetStartAt(stop.at))));
    if (valid) return [stop];
    return stop.edge ? [] : [{ ...stop, disabled: true }];
  });
}

export function snapCells(
  clip: Clip,
  take: Take,
  selection: IntervalSelection,
  edge: Edge,
  limits = editableTrimLimits(clip, take, selection.track, selection.index),
): SnapStop[] {
  const item = selectedItem(clip, selection);
  const { lower, upper } = trimRange(item, edge, limits);
  return collectSnapStops(clip, take, selection, lower, upper, edge === 'startMs' ? at => at : undefined);
}

export function moveSnapCells(
  clip: Clip,
  take: Take,
  selection: IntervalSelection,
  edge: Edge,
  limits = editableTrimLimits(clip, take, selection.track, selection.index),
): SnapStop[] {
  const item = selectedItem(clip, selection);
  const span = item.endMs - item.startMs;
  const minStart = limits.min;
  const maxStart = Math.max(minStart, limits.max - span);
  return edge === 'startMs'
    ? collectSnapStops(clip, take, selection, minStart, maxStart, at => at)
    : collectSnapStops(clip, take, selection, minStart + span, maxStart + span, at => at - span);
}

export function nearestSnapStop(stops: readonly SnapStop[], edge: Edge, proposed: number, threshold: number): SnapStop | undefined {
  const priority = (stop: SnapStop) => stop.edge === edge ? 2 : stop.edge ? 1 : 0;
  let nearest: SnapStop | undefined;
  let distance = threshold;
  for (const stop of stops) {
    if (stop.disabled) continue;
    const delta = Math.abs(stop.at - proposed);
    if (delta > distance) continue;
    if (nearest && delta === distance && priority(stop) <= priority(nearest)) continue;
    nearest = stop;
    distance = delta;
  }
  return nearest;
}

function boundaryLabel(clip: Clip, take: Take, { track, index }: IntervalSelection, edge: Edge, limit: number): string {
  const start = edge === 'startMs';
  if (track !== 'spotlights') {
    const neighbor = start ? clip[track][index - 1]?.endMs : clip[track][index + 1]?.startMs;
    if (neighbor === limit) return 'Adjacent bar';
  }
  if (track === 'compression' && take.policy?.pacing === 'strict') return 'Speed limited to eligible latency';

  return start ? 'Start of take' : 'End of take';
}

export function attachTrimHandle(
  rail: HTMLElement,
  bar: HTMLElement,
  selection: IntervalSelection,
  edge: Edge,
  store: StudioStore,
): HTMLSpanElement {
  const grip = document.createElement('span');
  grip.dataset.edge = edge;
  grip.title = edge === 'startMs' ? 'Trim start' : 'Trim end';
  bar.append(grip);

  grip.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;

    event.preventDefault();
    rail.focus({ preventScroll: true });

    // Focusing the rail blurs any active stage-text editor, which can discard
    // a blank draft bar (detaching this grip) or replace `clip`. Bail out
    // cleanly before starting a transaction if the target bar is no longer live.
    const active = store.derived.activeClip;
    if (!bar.isConnected || !active.clip[selection.track][selection.index]) return;

    rail.setPointerCapture(event.pointerId);
    store.beginTransaction('trim');

    const { clip, take } = store.derived.activeClip;
    const opening = clip.chapter?.durationMs ?? 0;
    const total = opening + clipSourceDurationMs(clip, take);
    let item: ReturnType<typeof selectedItem>;
    let limits: TrimLimits;
    let stops: SnapStop[];
    try {
      store.select(selection, edge, true);
      item = selectedItem(clip, selection);
      limits = editableTrimLimits(clip, take, selection.track, selection.index);
      stops = snapCells(clip, take, selection, edge, limits);
    } catch (error) {
      if (rail.hasPointerCapture(event.pointerId)) {
        rail.releasePointerCapture(event.pointerId);
      }
      store.endTransaction();
      throw error;
    }

    const start = edge === 'startMs';
    const { lower, upper } = trimRange(item, edge, limits);
    const boundary = boundaryLabel(clip, take, selection, edge, start ? lower : upper);
    const protectedSpans = store.derived.activeClip.protectedWindows;
    const unit = total / rail.getBoundingClientRect().width;
    let currentSelection = selection;
    if (selection.track === 'spotlights') bar.focus({ preventScroll: true });
    rail.classList.add('trimming');

    function trimTo(clientX: number, bypass: boolean) {
      const proposed = item[edge] + (clientX - event.clientX) * unit;
      const snap = !bypass && proposed >= lower && proposed <= upper
        ? nearestSnapStop(stops, edge, proposed, 8 * unit)
        : undefined;
      const ms = snap?.at ?? Math.min(upper, Math.max(lower, Math.round(proposed)));
      const missing = !snap && start && 'target' in item && !targetBoxAt(take, item.target, ms);
      const nextSpan = start
        ? { startMs: ms, endMs: item.endMs }
        : { startMs: item.startMs, endMs: ms };
      const overridden = currentSelection.track === 'compression'
        ? overriddenRealtimeReasons(nextSpan, protectedSpans)
        : [];

      let message = '';
      rail.classList.toggle('aligned', Boolean(snap?.edge));
      if (snap?.edge) {
        rail.style.setProperty('--alignment', `${100 * (opening + ms) / total}%`);
        message = `Aligned with ${snap.name} · ${(ms / 1000).toFixed(3)}s`;
      } else if (missing) {
        message = 'Region not tracked here';
      } else if (start ? proposed <= lower : proposed >= upper) {
        message = boundary;
      } else if (start ? proposed >= upper : proposed <= lower) {
        message = 'Minimum length reached';
      } else if (overridden.length) {
        message = `Overrides realtime beat: ${overridden.join(', ')}`;
      }

      store.setTrimFeedback(message);
      if (!missing) {
        const updated = store.trim(currentSelection, edge, ms);
        if (updated) currentSelection = updated;
      }
    }

    let lastX: number | undefined;
    rail.onpointermove = move => {
      if (event.pointerId !== move.pointerId) return;
      lastX = move.clientX;
      trimTo(lastX, move.altKey);
    };
    rail.onkeydown = rail.onkeyup = key => {
      if (key.key === 'Alt' && !key.repeat && lastX !== undefined) trimTo(lastX, key.altKey);
    };
    rail.onlostpointercapture = () => {
      rail.onkeydown = rail.onkeyup = null;
      rail.classList.remove('trimming', 'aligned');
      rail.style.removeProperty('--alignment');
      rail.onpointermove = null;
      rail.onlostpointercapture = null;
      store.endTransaction();
    };
  };

  return grip;
}

export function attachMoveDrag(
  rail: HTMLElement,
  bar: HTMLButtonElement,
  selection: IntervalSelection,
  store: StudioStore,
): void {
  let suppressClick = false;
  bar.addEventListener('click', event => {
    if (!suppressClick) return;
    suppressClick = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);

  bar.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest('[data-edge]')) return;

    const startClientX = event.clientX;
    const pointerId = event.pointerId;
    let dragging = false;
    let currentSelection = selection;
    let itemStart = 0;
    let span = 0;
    let lower = 0;
    let upper = 0;
    let opening = 0;
    let total = 1;
    let unit = 1;
    let startStops: SnapStop[] = [];
    let endStops: SnapStop[] = [];
    let protectedSpans: readonly ProtectedWindow[] = [];
    let take: Take;
    let clip: Clip;
    let item: ReturnType<typeof selectedItem>;
    let lastX: number | undefined;

    function beginDrag() {
      if (!bar.isConnected) return false;
      const active = store.derived.activeClip;
      if (!active.clip[selection.track][selection.index]) return false;

      rail.focus({ preventScroll: true });
      rail.setPointerCapture(pointerId);
      store.beginTransaction('trim');
      ({ clip, take } = store.derived.activeClip);
      opening = clip.chapter?.durationMs ?? 0;
      total = opening + clipSourceDurationMs(clip, take);
      unit = total / rail.getBoundingClientRect().width;
      protectedSpans = store.derived.activeClip.protectedWindows;

      try {
        store.select(selection, 'startMs', false);
        item = selectedItem(clip, selection);
        itemStart = item.startMs;
        span = item.endMs - item.startMs;
        const limits = editableTrimLimits(clip, take, selection.track, selection.index);
        lower = limits.min;
        upper = Math.max(lower, limits.max - span);
        startStops = moveSnapCells(clip, take, selection, 'startMs', limits);
        endStops = moveSnapCells(clip, take, selection, 'endMs', limits);
      } catch (error) {
        if (rail.hasPointerCapture(pointerId)) rail.releasePointerCapture(pointerId);
        store.endTransaction();
        throw error;
      }

      dragging = true;
      suppressClick = true;
      rail.classList.add('trimming');
      return true;
    }

    function moveTo(clientX: number, bypass: boolean) {
      const proposed = itemStart + (clientX - startClientX) * unit;
      const threshold = 8 * unit;
      const inRange = proposed >= lower - threshold && proposed <= upper + threshold;
      const snapStart = !bypass && inRange
        ? nearestSnapStop(startStops, 'startMs', proposed, threshold)
        : undefined;
      const snapEnd = !bypass && inRange
        ? nearestSnapStop(endStops, 'endMs', proposed + span, threshold)
        : undefined;

      let chosenSnap: { stop: SnapStop; startMs: number; alignedMs: number } | undefined;
      if (snapStart) {
        chosenSnap = { stop: snapStart, startMs: snapStart.at, alignedMs: snapStart.at };
      }
      if (snapEnd) {
        const endBasedStart = snapEnd.at - span;
        if (endBasedStart >= lower && endBasedStart <= upper) {
          const endDist = Math.abs(endBasedStart - proposed);
          const startDist = chosenSnap ? Math.abs(chosenSnap.startMs - proposed) : Infinity;
          if (endDist < startDist) {
            chosenSnap = { stop: snapEnd, startMs: endBasedStart, alignedMs: snapEnd.at };
          }
        }
      }

      const nextStart = chosenSnap?.startMs ?? Math.min(upper, Math.max(lower, Math.round(proposed)));
      const missing = 'target' in item && !targetBoxAt(take, item.target, nextStart);
      const nextSpan = { startMs: nextStart, endMs: nextStart + span };
      const overridden = currentSelection.track === 'compression'
        ? overriddenRealtimeReasons(nextSpan, protectedSpans)
        : [];

      let message = '';
      rail.classList.toggle('aligned', Boolean(chosenSnap?.stop.edge));
      if (chosenSnap?.stop.edge) {
        rail.style.setProperty('--alignment', `${100 * (opening + chosenSnap.alignedMs) / total}%`);
        message = `Aligned with ${chosenSnap.stop.name} · ${(chosenSnap.alignedMs / 1000).toFixed(3)}s`;
      } else if (missing) {
        message = 'Region not tracked here';
      } else if (proposed <= lower) {
        message = boundaryLabel(clip, take, selection, 'startMs', lower);
      } else if (proposed >= upper) {
        message = boundaryLabel(clip, take, selection, 'endMs', upper + span);
      } else if (overridden.length) {
        message = `Overrides realtime beat: ${overridden.join(', ')}`;
      }

      store.setTrimFeedback(message);
      if (!missing) {
        const updated = store.move(currentSelection, nextStart);
        if (updated) currentSelection = updated;
      }
    }

    function cleanupWindow() {
      window.removeEventListener('pointermove', onWindowMove);
      window.removeEventListener('pointerup', onWindowUp);
      window.removeEventListener('pointercancel', onWindowUp);
    }

    function onWindowMove(move: PointerEvent) {
      if (move.pointerId !== pointerId) return;
      if (!dragging) {
        if (Math.abs(move.clientX - startClientX) < 4) return;
        cleanupWindow();
        if (!beginDrag()) return;
        rail.onpointermove = railMove => {
          if (railMove.pointerId !== pointerId) return;
          lastX = railMove.clientX;
          moveTo(lastX, railMove.altKey);
        };
        rail.onkeydown = rail.onkeyup = key => {
          if (key.key === 'Alt' && !key.repeat && lastX !== undefined) moveTo(lastX, key.altKey);
        };
        rail.onlostpointercapture = () => {
          rail.onkeydown = rail.onkeyup = null;
          rail.classList.remove('trimming', 'aligned');
          rail.style.removeProperty('--alignment');
          rail.onpointermove = null;
          rail.onlostpointercapture = null;
          store.endTransaction();
          window.setTimeout(() => {
            suppressClick = false;
          }, 0);
        };
      }
      lastX = move.clientX;
      moveTo(lastX, move.altKey);
    }

    function onWindowUp(up: PointerEvent) {
      if (up.pointerId !== pointerId) return;
      cleanupWindow();
    }

    window.addEventListener('pointermove', onWindowMove);
    window.addEventListener('pointerup', onWindowUp);
    window.addEventListener('pointercancel', onWindowUp);
  };
}
