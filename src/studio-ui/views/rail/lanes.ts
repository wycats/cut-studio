import { expect } from '../../../expect.ts';
import {
  availableLatency,
  clipSourceDurationMs,
  describeTarget,
  formatSpeedRate,
  intervalAtPlayhead,
  overriddenRealtimeReasons,
  type Interval,
} from '../../../core/index.ts';
import { button, element, seconds, time } from '../../dom.ts';
import { trackNames, type Track } from '../../policy.ts';
import type { DerivedState } from '../../state/derive.ts';
import type { StudioStore } from '../../state/store.ts';
import { attachTrimHandle } from './trim.ts';

export function mountLanes(store: StudioStore, editCaption: () => void) {
  const rail = element('rail');
  const lanes = element('lanes');
  const addCaption = element<HTMLButtonElement>('add');
  const addSpeed = element<HTMLButtonElement>('add-speed');
  const speedLabel = element('speed-label');
  const noLatency = document.createElement('span');
  noLatency.className = 'no-latency';
  noLatency.textContent = 'No eligible latency';
  addCaption.onclick = editCaption;
  addSpeed.onclick = () => {
    const { span } = store.compressionAtPlayhead();
    if (span) store.accelerate(span);
  };
  lanes.replaceChildren();

  const rows = (Object.keys(trackNames) as Track[]).map(track => {
    const lane = document.createElement('div');
    lane.dataset.track = track;
    if (track === 'compression') lane.append(noLatency);
    lanes.append(lane);
    return { track, lane };
  });

  function update(derived: DerivedState) {
    const { clip, take, protectedWindows: protectedSpans } = derived.activeClip;
    const opening = clip.chapter?.durationMs ?? 0;
    const duration = clipSourceDurationMs(clip, take);
    const total = opening + duration;
    const percent = (ms: number) => `${100 * ms / total}%`;
    const position = (ms: number) => percent(opening + ms);

    function placeBar(bar: HTMLElement, span: Interval) {
      bar.style.left = position(span.startMs);
      bar.style.width = percent(span.endMs - span.startMs);
    }

    const { latencyWindows: windows, pacing } = derived.activeClip;
    addCaption.disabled = !derived.canEditSource;
    speedLabel.hidden = take.media.kind === 'still';
    addSpeed.hidden = speedLabel.hidden || pacing === 'strict';
    addSpeed.disabled = !derived.canEditSource || Boolean(intervalAtPlayhead(clip.compression, derived.frame.sourceMs));
    const activeSel = derived.activeSelection;

    for (const { track, lane } of rows) {
      if (track === 'compression') {
        lane.hidden = speedLabel.hidden;
        if (lane.hidden) continue;
        noLatency.hidden = pacing !== 'strict' || windows.length > 0;
        const gaps = availableLatency(windows, clip.compression);
        const buttons = Array.from(lane.querySelectorAll<HTMLButtonElement>('.eligible'));
        for (const extra of buttons.slice(gaps.length)) extra.remove();

        for (const [index, span] of gaps.entries()) {
          const eligible = buttons[index] ?? document.createElement('button');
          eligible.className = 'eligible';
          if (!buttons[index]) {
            const label = document.createElement('span');
            label.textContent = '+ 4×';
            eligible.append(label);
          }
          eligible.onclick = () => store.accelerate(span);
          eligible.title = `Apply 4× to eligible latency · ${time(span.startMs)} – ${time(span.endMs)}`;
          eligible.setAttribute('aria-label', eligible.title);
          placeBar(eligible, span);
          if (!buttons[index]) lane.append(eligible);
        }
      }

      const bars = Array.from(lane.querySelectorAll<HTMLButtonElement>('.bar'));
      for (const extra of bars.slice(clip[track].length)) extra.remove();

      for (const [index, item] of clip[track].entries()) {
        let bar = bars[index];
        if (!bar) {
          const sel = { track, index };
          bar = button(lane, '', () => store.select(sel));
          if (track === 'captions') {
            const edit = () => {
              store.select(sel);
              editCaption();
            };
            bar.ondblclick = edit;
            bar.onkeydown = event => {
              if (event.key !== 'Enter' || event.repeat) return;
              event.preventDefault();
              edit();
            };
          }
          bar.className = 'bar';
          bar.dataset.index = String(index);
          bar.append(document.createElement('span'));
          attachTrimHandle(rail, bar, sel, 'startMs', store);
          attachTrimHandle(rail, bar, sel, 'endMs', store);
        }

        placeBar(bar, item);
        const text = 'text' in item
          ? item.text
          : 'target' in item
            ? describeTarget(item.target, take.code)
            : formatSpeedRate(item.rate);
        const labelEl = bar.firstElementChild;
        expect(labelEl, 'Missing bar label');
        labelEl.textContent = text;
        const overridden = track === 'compression'
          ? overriddenRealtimeReasons(item, protectedSpans)
          : [];
        if (overridden.length) {
          bar.dataset.warning = 'realtime-override';
        } else {
          delete bar.dataset.warning;
        }
        const overrideSuffix = overridden.length
          ? ` · Overrides realtime beat: ${overridden.join(', ')}`
          : '';
        const interval = `${seconds(item.startMs)}s – ${seconds(item.endMs)}s`;
        if ('rate' in item) {
          bar.dataset.timing = `${text} · ${interval}`;
          bar.classList.toggle('align-end', opening + item.startMs > total / 2);
        }
        bar.title = `${trackNames[track]} · ${text} · ${interval}${overrideSuffix}`;
        bar.setAttribute('aria-label', bar.title);

        const isSelected = Boolean(activeSel && activeSel.track === track && activeSel.index === index);
        bar.setAttribute('aria-selected', String(isSelected));
      }
    }
  }

  return { update };
}
