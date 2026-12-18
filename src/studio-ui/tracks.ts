import { expect } from '@workspace/utils/expect';
import type { Clip, Interval, Take, TakeEvent } from '../schema.ts';
import { targetBoxAt, latencyWindows } from '../timeline.ts';

export const trackNames = {
  captions: 'Caption',
  spotlights: 'Spotlight',
  punches: 'Punch in',
  compression: '4× Latency',
};

type Track = keyof typeof trackNames;
export type Edge = keyof Interval;

export interface Selection {
  track: Track;
  index: number;
}

export function seconds(ms: number) {
  return (ms / 1000).toFixed(ms % 10 ? 3 : 2);
}

export function time(ms: number) {
  return `${(ms / 1000).toFixed(2)}s`;
}

export const anchorNames = {
  'prompt-submitted': 'Prompt',
  'approval-visible': 'Approval',
  verified: 'Verified',
};

type Anchor = TakeEvent & { event: keyof typeof anchorNames };

export function anchors(take: Take) {
  return take.events.filter((pin): pin is Anchor => Object.hasOwn(anchorNames, pin.event));
}

export function selectedItem(clip: Clip, { track, index }: Selection) {
  const item = clip[track][index];
  expect(item, 'Missing selected interval');

  return item;
}

export function limits(clip: Clip, take: Take, selection: Selection) {
  const { track, index } = selection;
  const items = clip[track];
  let min = items[index - 1]?.endMs ?? 0;
  let max = items[index + 1]?.startMs ?? take.provenance.durationMs;

  if (track === 'compression') {
    const item = selectedItem(clip, selection);
    const eligible = latencyWindows(take.events).find(window =>
      window.startMs <= item.startMs && item.endMs <= window.endMs);
    expect(eligible, 'Missing latency window');

    min = Math.max(min, eligible.startMs);
    max = Math.min(max, eligible.endMs);
  }

  return { min, max };
}

function boundaryLabel(clip: Clip, { track, index }: Selection, edge: Edge, limit: number) {
  const start = edge === 'startMs';
  const neighbor = start ? clip[track][index - 1]?.endMs : clip[track][index + 1]?.startMs;
  if (neighbor === limit) return 'Adjacent bar';
  if (track === 'compression') return '4× limited to eligible latency';

  return start ? 'Start of take' : 'End of take';
}

export function button(parent: HTMLElement, text: string, click: () => void) {
  const node = document.createElement('button');
  node.textContent = text;
  node.onclick = click;
  parent.append(node);

  return node;
}

function availableLatency(windows: Interval[], active: Interval[]) {
  const gaps: Interval[] = [];
  for (const window of windows) {
    let startMs = window.startMs;
    for (const span of active) {
      if (span.endMs <= startMs) continue;
      if (span.startMs >= window.endMs) break;

      if (startMs < span.startMs) gaps.push({ startMs, endMs: span.startMs });
      startMs = span.endMs;
    }

    if (startMs < window.endMs) gaps.push({ startMs, endMs: window.endMs });
  }

  return gaps;
}

interface Actions {
  go(ms: number): void;
  select(selection: Selection, edge?: Edge): void;
  beginGesture(): void;
  endGesture(): void;
  feedback: HTMLElement;
  accelerate(span: Interval): void;
  trim(selection: Selection, edge: Edge, ms: number): void;
}

// The rail stays in source time even while a trim changes the output duration.
export function drawTracks(
  rail: HTMLElement,
  opening: number,
  take: Take,
  actions: Actions,
) {
  const duration = take.provenance.durationMs;
  const total = duration + opening;
  const percent = (ms: number) => `${100 * ms / total}%`;
  const position = (ms: number) => percent(opening + ms);
  const pins = anchors(take);
  const windows = latencyWindows(take.events);
  const scale = rail.querySelector<HTMLElement>('#scale');
  const events = rail.querySelector<HTMLElement>('#events');
  const lanes = rail.querySelector<HTMLElement>('#lanes');
  expect(scale, 'Missing time scale');
  expect(events, 'Missing event ruler');
  expect(lanes, 'Missing timeline lanes');

  scale.replaceChildren();
  events.replaceChildren();
  lanes.replaceChildren();
  rail.style.setProperty('--opening', percent(opening));

  const spacing = total * 56 / rail.clientWidth;
  const magnitude = 10 ** Math.floor(Math.log10(spacing));
  const multiple = [1, 2, 5].find(n => n * magnitude >= spacing) ?? 10;
  const step = Math.max(1, multiple * magnitude);
  const divisions = multiple === 2 ? 4 : 5;
  const minorStep = step / divisions;
  for (let i = 0; i * minorStep < duration; i++) {
    const ms = i * minorStep;
    const tick = document.createElement('span');
    tick.style.left = position(ms);
    if (i % divisions === 0 && ms < duration - spacing / 2) {
      tick.textContent = `${ms / 1000}s`;
    }

    scale.append(tick);
  }

  for (const [index, { event, tMs }] of pins.entries()) {
    const pin = button(events, '', () => actions.go(tMs));
    pin.style.left = position(tMs);
    pin.dataset.ms = String(tMs);
    pin.setAttribute('aria-label', `${event} · ${time(tMs)}`);

    const label = document.createElement('span');
    label.textContent = anchorNames[event];
    label.dataset.time = time(tMs);
    pin.append(label);

    const next = pins[index + 1]?.tMs ?? duration;
    const space = (next - tMs) / total * rail.clientWidth;
    const remaining = (duration - tMs) / total * rail.clientWidth;
    label.style.setProperty('--space', `${Math.max(12, space - 14)}px`);
    label.style.setProperty('--remaining', `${remaining}px`);
  }

  function place(bar: HTMLElement, span: Interval) {
    bar.style.left = position(span.startMs);
    bar.style.width = percent(span.endMs - span.startMs);
  }

  let clip: Clip;
  function handle(bar: HTMLElement, selection: Selection, edge: Edge) {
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
      // cleanly before starting a gesture if the target bar is no longer live.
      if (!bar.isConnected || !clip[selection.track][selection.index]) return;

      rail.setPointerCapture(event.pointerId);
      actions.beginGesture();
      let item: ReturnType<typeof selectedItem>;
      let min: number;
      let max: number;
      try {
        actions.select(selection, edge);
        item = selectedItem(clip, selection);
        ({ min, max } = limits(clip, take, selection));
      } catch (error) {
        if (rail.hasPointerCapture(event.pointerId)) {
          rail.releasePointerCapture(event.pointerId);
        }
        actions.endGesture();
        throw error;
      }

      const start = edge === 'startMs';
      const lower = start ? min : item.startMs + 1;
      const upper = start ? item.endMs - 1 : max;
      const boundary = boundaryLabel(clip, selection, edge, start ? min : max);
      const unit = total / rail.clientWidth;
      const stops = pins.map(pin => pin.tMs).filter(t => t >= lower && t <= upper);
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
        let message = '';
        if (missing) {
          message = 'Region not tracked here';
        } else if (start ? proposed <= lower : proposed >= upper) {
          message = boundary;
        } else if (start ? proposed >= upper : proposed <= lower) {
          message = 'Minimum length reached';
        }

        if (actions.feedback.textContent !== message) actions.feedback.textContent = message;
        if (!missing) actions.trim(selection, edge, ms);
      };
      rail.onlostpointercapture = () => {
        rail.classList.remove('trimming');
        rail.onpointermove = null;
        rail.onlostpointercapture = null;
        actions.feedback.textContent = '';
        actions.endGesture();
      };
    };
  }

  const rows = (Object.keys(trackNames) as Track[]).map(track => {
    const lane = document.createElement('div');
    lane.dataset.track = track;
    lanes.append(lane);

    return { track, lane };
  });

  function showEligibility(lane: HTMLElement) {
    const gaps = availableLatency(windows, clip.compression);
    const buttons = Array.from(lane.querySelectorAll<HTMLButtonElement>('.eligible'));
    for (const extra of buttons.slice(gaps.length)) extra.remove();

    for (const [index, span] of gaps.entries()) {
      const eligible = buttons[index] ?? document.createElement('button');
      eligible.className = 'eligible';
      eligible.textContent = '+ 4×';
      eligible.onclick = () => actions.accelerate(span);
      eligible.title = `Eligible latency · ${time(span.startMs)} – ${time(span.endMs)}`;
      eligible.setAttribute('aria-label', eligible.title);
      place(eligible, span);
      if (!buttons[index]) lane.append(eligible);
    }
  }

  // Keep hit targets mounted when a nearby input commits on blur, and during pointer capture.
  return (current: Clip) => {
    clip = current;
    for (const { track, lane } of rows) {
      if (track === 'compression') showEligibility(lane);

      const bars = Array.from(lane.querySelectorAll<HTMLButtonElement>('.bar'));
      for (const extra of bars.slice(clip[track].length)) extra.remove();

      for (const [index, item] of clip[track].entries()) {
        let bar = bars[index];
        if (!bar) {
          const selection = { track, index };
          bar = button(lane, '', () => actions.select(selection));
          bar.className = 'bar';
          bar.dataset.index = String(index);
          bar.append(document.createElement('span'));
          handle(bar, selection, 'startMs');
          handle(bar, selection, 'endMs');
        }

        place(bar, item);
        const text = 'text' in item ? item.text : 'target' in item ? item.target : '4×';
        const label = bar.firstElementChild;
        expect(label, 'Missing bar label');
        label.textContent = text;
        bar.title = `${trackNames[track]} · ${text} · ${time(item.startMs)} – ${time(item.endMs)}`;
        bar.setAttribute('aria-label', bar.title);
      }
    }
  };
}
