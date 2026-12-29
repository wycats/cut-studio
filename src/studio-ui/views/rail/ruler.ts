import { clipSourceDurationMs, formatSpeedRate, takeMarkers, type Take } from '../../../core/index.ts';
import { button, element, input, time } from '../../dom.ts';
import type { DerivedState } from '../../state/derive.ts';
import type { StudioStore } from '../../state/store.ts';

export function mountRuler(store: StudioStore) {
  const rail = element('rail');
  const scrub = input('scrub');
  const scale = element('scale');
  const events = element('events');

  let renderedTake: Take | undefined;
  let renderedOpening = -1;
  let renderedDuration = -1;
  let renderedWidth = -1;

  function totalDurationMs(derived: DerivedState): { opening: number; duration: number; total: number } {
    const opening = derived.activeClip.clip.chapter?.durationMs ?? 0;
    const duration = clipSourceDurationMs(derived.activeClip.clip, derived.activeClip.take);
    return { opening, duration, total: opening + duration };
  }

  function scrubTo(position: number, snap = 0) {
    const derived = store.derived;
    const { clip, take, offset } = derived.activeClip;
    const ms = position - (clip.chapter?.durationMs ?? 0);
    if (ms < 0) {
      store.seek(offset + position);
      return;
    }

    const nearest = takeMarkers(take).reduce(
      (best, pin) => (Math.abs(ms - pin.at) < Math.abs(ms - best) ? pin.at : best),
      Infinity,
    );
    store.go(Math.abs(ms - nearest) <= snap ? nearest : ms);
  }

  scrub.oninput = () => scrubTo(scrub.valueAsNumber);

  rail.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0 || store.session.mode.kind === 'dragging') return;
    if (event.target instanceof Element && event.target.closest('button')) return;

    event.preventDefault();
    rail.focus({ preventScroll: true });
    rail.setPointerCapture(event.pointerId);
    const { left, width } = rail.getBoundingClientRect();
    const { total } = totalDurationMs(store.derived);
    store.setMode({ kind: 'dragging', source: 'scrub' });

    function move(pointer: PointerEvent) {
      if (pointer.pointerId !== event.pointerId) return;

      const ratio = Math.max(0, Math.min(1, (pointer.clientX - left) / width));
      scrubTo(Math.round(ratio * total), total * 6 / width);
    }

    move(event);
    rail.onpointermove = move;
    rail.onlostpointercapture = () => {
      rail.onpointermove = null;
      rail.onlostpointercapture = null;
      if (store.session.mode.kind === 'dragging' && store.session.mode.source === 'scrub') {
        store.setMode({ kind: 'idle' });
      }
    };
  };

  function rebuildScaleAndPins(derived: DerivedState) {
    const { opening, duration, total } = totalDurationMs(derived);
    const width = rail.clientWidth;
    if (width <= 0) return;

    renderedTake = derived.activeClip.take;
    renderedOpening = opening;
    renderedDuration = duration;
    renderedWidth = width;

    const percent = (ms: number) => `${100 * ms / total}%`;
    const position = (ms: number) => percent(opening + ms);

    scale.replaceChildren();
    events.replaceChildren();
    rail.style.setProperty('--opening', percent(opening));

    const spacing = total * 56 / width;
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

    const pins = takeMarkers(derived.activeClip.take);
    for (const [index, { name, label: text, at }] of pins.entries()) {
      const pin = button(events, '', () => store.go(at));
      pin.style.left = position(at);
      pin.dataset.ms = String(at);
      pin.setAttribute('aria-label', `${name} · ${time(at)}`);

      const labelEl = document.createElement('span');
      labelEl.textContent = text;
      labelEl.dataset.time = time(at);
      pin.append(labelEl);

      const next = pins[index + 1]?.at ?? duration;
      const space = (next - at) / total * width;
      const remaining = (duration - at) / total * width;
      labelEl.style.setProperty('--space', `${Math.max(12, space - 14)}px`);
      labelEl.style.setProperty('--remaining', `${remaining}px`);
    }
  }

  function update(derived: DerivedState) {
    const { opening, duration, total } = totalDurationMs(derived);
    const width = rail.clientWidth;
    if (
      renderedTake !== derived.activeClip.take ||
      renderedOpening !== opening ||
      renderedDuration !== duration ||
      renderedWidth !== width
    ) {
      rebuildScaleAndPins(derived);
    }

    const position = derived.frame.chapter
      ? derived.frame.outputMs - derived.activeClip.offset
      : opening + derived.frame.sourceMs;
    scrub.max = String(total);
    scrub.value = String(position);
    rail.style.setProperty('--position', `${position / total * 100}%`);

    const pins = takeMarkers(derived.activeClip.take);
    const aligned = derived.frame.chapter ? undefined : pins.find(pin => pin.at === derived.frame.sourceMs);
    const labelText = derived.frame.chapter
      ? 'Opening card'
      : aligned?.name ?? (derived.frame.rate > 1 ? formatSpeedRate(derived.frame.rate) : '');
    const elapsed = time(derived.frame.chapter ? position : derived.frame.sourceMs);
    scrub.setAttribute('aria-valuetext', labelText ? `${labelText} · ${elapsed}` : elapsed);

    for (const pin of Array.from(events.querySelectorAll<HTMLElement>('button'))) {
      pin.setAttribute(
        'aria-current',
        String(!derived.frame.chapter && Number(pin.dataset.ms) === derived.frame.sourceMs),
      );
    }

    void duration;
  }

  const observer = new ResizeObserver(() => {
    renderedWidth = -1;
    update(store.derived);
  });
  observer.observe(rail);

  return {
    rail,
    scrub,
    update,
    dispose() {
      observer.disconnect();
    },
  };
}
