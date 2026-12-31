import { clipSourceDurationMs, formatSpeedRate, takeMarkers } from '../../core/index.ts';
import { element, time } from '../dom.ts';
import type { DerivedState } from '../state/derive.ts';
import { idleMode, isPlaying } from '../state/mode.ts';
import type { StudioStore } from '../state/store.ts';

export function mountTransport(store: StudioStore) {
  const playBtn = element('play');
  const timeEl = element('time');
  const durationEl = element('duration');
  const sourceEl = element('source');
  const sourceDurationEl = element('source-duration');
  const eventEl = element('current-event');
  const feedbackEl = element('trim-feedback');
  const buildsEl = element('builds');

  let animation = 0;

  function stopLoop() {
    if (!animation) return;

    cancelAnimationFrame(animation);
    animation = 0;
  }

  function togglePlayback() {
    if (store.session.textDraft) store.finishText(true);
    if (isPlaying(store.session.mode)) {
      stopLoop();
      store.seek(store.derived.frame.outputMs);
      return;
    }

    if (store.derived.frame.outputMs >= store.derived.timeline.durationMs) {
      store.seek(0);
    }

    store.setMode({ kind: 'playing' });
    const start = performance.now() - store.derived.frame.outputMs;

    function tick(now: number) {
      if (!isPlaying(store.session.mode)) {
        animation = 0;
        return;
      }

      const t = Math.max(0, now - start);
      if (t >= store.derived.timeline.durationMs) {
        animation = 0;
        store.seek(store.derived.timeline.durationMs);
        return;
      }

      store.seek(t, { keepPlaying: true });
      animation = requestAnimationFrame(tick);
    }

    animation = requestAnimationFrame(tick);
  }

  playBtn.onclick = togglePlayback;

  return {
    togglePlayback,
    update(derived: DerivedState) {
      const playing = isPlaying(store.session.mode);
      if (!playing) stopLoop();

      playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
      timeEl.textContent = (derived.frame.outputMs / 1000).toFixed(2);
      durationEl.textContent = time(derived.timeline.durationMs);
      sourceEl.textContent = (derived.frame.sourceMs / 1000).toFixed(2);
      sourceDurationEl.textContent = time(clipSourceDurationMs(derived.activeClip.clip, derived.activeClip.take));

      const aligned = derived.frame.chapter
        ? undefined
        : takeMarkers(derived.activeClip.take).find(pin => pin.at === derived.frame.sourceMs);
      const fallback = derived.frame.chapter
        ? 'Opening card'
        : derived.frame.rate > 1
          ? formatSpeedRate(derived.frame.rate)
          : '';
      eventEl.textContent = aligned ? aligned.label : fallback;
      feedbackEl.textContent = store.session.trimFeedback;
      buildsEl.textContent = derived.buildWarning;
    },
    pause() {
      stopLoop();
      if (isPlaying(store.session.mode)) store.setMode(idleMode);
    },
  };
}
