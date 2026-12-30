import { expect } from '../../expect.ts';
import {
  canvas,
  palettes,
  renderOverlayWithLayout,
  settledOpeningTime,
  type Rect,
} from '../../core/index.ts';
import { activeElement, element, focusStagePart, place, stagePartKey } from '../dom.ts';
import { isStageFieldEditable, stageFields, type StageField } from '../policy.ts';
import type { DerivedState } from '../state/derive.ts';
import { isPlaying } from '../state/mode.ts';
import type { StudioStore } from '../state/store.ts';
import { mountTargeting } from './targeting.ts';
import { mountTextFields } from './text-fields.ts';

function stageAction(group: SVGGElement, label: string, action: () => void) {
  group.setAttribute('role', 'button');
  group.setAttribute('aria-label', label);
  group.setAttribute('tabindex', '0');
  // Blur can replace the SVG between mousedown and click. Commit inside click instead.
  group.onmousedown = event => event.preventDefault();
  group.onclick = action;
  group.onkeydown = event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;

    event.preventDefault();
    action();
  };
}

export function mountStage(
  store: StudioStore,
  mediaUrl: (pin: string) => string = value => `/media/${value}`,
) {
  const stage = element('stage');
  const viewport = element('viewport');
  const overlay = element('overlay');

  const textFields = mountTextFields(store);
  const targeting = mountTargeting(store);

  let media: HTMLImageElement | HTMLVideoElement | undefined;
  let lastSvg = '';
  let lastInteractiveKey = '';

  function renderMedia(derived: DerivedState, crop: Rect) {
    const { take } = derived.activeClip;
    const takeMedia = take.media;
    const takePin = derived.frame.take;

    if (!media || media.dataset.take !== takePin) {
      if (media instanceof HTMLVideoElement) media.pause();

      media = takeMedia.kind === 'video' ? document.createElement('video') : new Image();
      if (media instanceof HTMLVideoElement) media.playsInline = true;
      media.dataset.take = takePin;
      media.onerror = () => store.setErrorStatus('Unable to decode capture');
      const src = mediaUrl(takePin);
      if (/^https?:\/\//i.test(src)) media.crossOrigin = 'anonymous';
      media.src = src;
      viewport.replaceChildren(media);
    }

    place(viewport, derived.frame.viewport, canvas);
    place(media, { x: -crop.x, y: -crop.y, width: takeMedia.width, height: takeMedia.height }, crop);

    if (media instanceof HTMLVideoElement) {
      media.muted = true;
      const running = isPlaying(store.session.mode) && !derived.frame.chapter;
      const secs = derived.frame.sourceMs / 1000;
      if (!running || media.paused || Math.abs(media.currentTime - secs) > 0.09) {
        media.currentTime = secs;
      }

      const speed = derived.frame.rate;
      if (media.playbackRate !== speed) media.playbackRate = speed;
      if (running && media.paused) {
        void media.play().catch(error => {
          if (error.name !== 'AbortError') store.setErrorStatus(error.message);
        });
      } else if (!running) {
        media.pause();
      }
    }
  }

  function wireStageParts(derived: DerivedState) {
    const { mode } = store.session;
    if (isPlaying(mode) || mode.kind === 'dragging') return;

    const { clip, take } = derived.activeClip;
    const rows = overlay.querySelectorAll<SVGGElement>('[data-clip-index]');
    for (const row of Array.from(rows)) {
      const index = Number(row.dataset.clipIndex);
      const part = derived.timeline.clips[index];
      expect(part?.clip.chapter, 'Missing outline chapter');
      stageAction(row, `View opening: ${part.clip.chapter.title}`, () => {
        textFields.finish(true, false);
        const destination = store.derived.timeline.clips[index];
        if (destination?.clip.chapter) store.seek(destination.offset + settledOpeningTime(destination.clip));
      });
    }

    const editingField = store.session.textDraft?.field ?? null;
    for (const [name, title] of Object.entries(stageFields)) {
      const field = name as StageField;
      const group = overlay.querySelector<SVGGElement>(`[data-field=${field}]`);
      if (!group || !isStageFieldEditable(clip, take, field)) continue;

      if (editingField === field) {
        group.classList.add('editing');
      } else {
        stageAction(group, `Edit ${title.toLowerCase()} on stage`, () => textFields.start(field));
      }
    }
  }

  function update(derived: DerivedState) {
    const view = derived.stageView;
    const { svg: nextSvg, layout: labels } = renderOverlayWithLayout(view);

    const mode = store.session.mode;
    const interactiveKey = `${mode.kind}|${store.session.textDraft?.field ?? ''}|${derived.presentation.editable.boundary}|${derived.frame.clipIndex}`;

    if (nextSvg !== lastSvg || interactiveKey !== lastInteractiveKey) {
      const focusedKey = stagePartKey(activeElement(), overlay);
      lastSvg = nextSvg;
      lastInteractiveKey = interactiveKey;
      overlay.innerHTML = nextSvg;
      wireStageParts(derived);
      if (focusedKey && !store.session.textDraft) {
        focusStagePart(overlay, focusedKey);
      }
    }

    const { ink, accent } = palettes[view.tint];
    stage.style.setProperty('--ink', ink);
    stage.style.setProperty('--accent', accent);

    textFields.update(derived, labels);
    renderMedia(derived, view.crop);
    targeting.update(derived);
  }

  return {
    update,
    editText: textFields.start,
    dismiss: targeting.dismiss,
    previewTarget: targeting.previewRange,
    dispose: targeting.dispose,
  };
}
