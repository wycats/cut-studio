import {
  clipSourceDurationMs,
  editableTrimLimits,
  overriddenRealtimeReasons,
  takeMarkers,
  targetBoxAt,
  type Clip,
  type Take,
} from '../../../core/index.ts';
import { selectedItem } from '../../state/derive.ts';
import type { Edge, IntervalSelection } from '../../state/history.ts';
import type { StudioStore } from '../../state/store.ts';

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
    let min: number;
    let max: number;
    try {
      store.select(selection, edge, true);
      item = selectedItem(clip, selection);
      ({ min, max } = editableTrimLimits(clip, take, selection.track, selection.index));
    } catch (error) {
      if (rail.hasPointerCapture(event.pointerId)) {
        rail.releasePointerCapture(event.pointerId);
      }
      store.endTransaction();
      throw error;
    }

    const start = edge === 'startMs';
    const lower = start ? min : item.startMs + 1;
    const upper = start ? item.endMs - 1 : max;
    const boundary = boundaryLabel(clip, take, selection, edge, start ? min : max);
    const protectedSpans = store.derived.activeClip.protectedWindows;
    const unit = total / rail.clientWidth;
    const stops = takeMarkers(take).map(pin => pin.at).filter(t => t >= lower && t <= upper);
    let currentSelection = selection;
    rail.classList.add('trimming');

    rail.onpointermove = move => {
      if (event.pointerId !== move.pointerId) return;

      const proposed = item[edge] + Math.round((move.clientX - event.clientX) * unit);
      let ms = Math.min(upper, Math.max(lower, proposed));
      let distance = proposed > lower && proposed < upper ? 8 * unit : 0;
      for (const stop of stops) {
        if (Math.abs(stop - proposed) < distance) {
          distance = Math.abs(stop - proposed);
          ms = stop;
        }
      }

      const missing = start && 'target' in item && !targetBoxAt(take, item.target, ms);
      const nextSpan = start
        ? { startMs: ms, endMs: item.endMs }
        : { startMs: item.startMs, endMs: ms };
      const overridden = currentSelection.track === 'compression'
        ? overriddenRealtimeReasons(nextSpan, protectedSpans)
        : [];

      let message = '';
      if (missing) {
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
    };

    rail.onlostpointercapture = () => {
      rail.classList.remove('trimming');
      rail.onpointermove = null;
      rail.onlostpointercapture = null;
      store.endTransaction();
    };
  };

  return grip;
}
