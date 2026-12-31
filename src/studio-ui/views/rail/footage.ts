import {
  chapterOutline,
  clipSourceDurationMs,
  renderOverlay,
  type Take,
} from '../../../core/index.ts';
import { element, seconds } from '../../dom.ts';
import type { DerivedState } from '../../state/derive.ts';
import type { StudioStore } from '../../state/store.ts';

function sourceFrames(container: HTMLElement, mediaUrl: (pin: string) => string) {
  const cache = new Map<string, HTMLElement[]>();
  let decoder: HTMLVideoElement | undefined;
  let current = '';

  function release() {
    if (!decoder) return;
    decoder.onloadedmetadata = decoder.onseeked = decoder.onerror = null;
    decoder.removeAttribute('src');
    decoder.load();
    decoder = undefined;
  }

  function show(pin: string, { media }: Take) {
    const still = media.kind === 'still';
    const tileWidth = 40 * media.width / media.height;
    const count = still ? 1 : Math.max(1, Math.min(48, Math.round(container.clientWidth / tileWidth)));
    const key = `${pin}:${count}`;
    if (current === key) return;
    current = key;
    release();
    const cached = cache.get(key);
    if (cached) {
      container.replaceChildren(...cached);
      return;
    }

    const src = mediaUrl(pin);
    const tiles: HTMLElement[] = [];
    function remember() {
      cache.set(key, tiles);
      if (cache.size > 6) cache.delete(cache.keys().next().value!);
    }
    if (still) {
      const image = new Image();
      image.className = 'still-thumb';
      image.src = src;
      image.style.aspectRatio = `${media.width} / ${media.height}`;
      const hold = document.createElement('span');
      hold.className = 'still-hold';
      tiles.push(image, hold);
      container.replaceChildren(image, hold);
      remember();
      return;
    }

    const canvases = Array.from({ length: count }, () => {
      const canvas = document.createElement('canvas');
      canvas.width = Math.min(320, Math.round(tileWidth * 2));
      canvas.height = 80;
      return canvas;
    });
    tiles.push(...canvases);
    container.replaceChildren(...tiles);
    const video = document.createElement('video');
    decoder = video;
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    if (/^https?:\/\//i.test(src)) video.crossOrigin = 'anonymous';
    let index = 0;
    function seek() {
      video.currentTime = (index + 0.5) / count * video.duration;
    }
    video.onloadedmetadata = seek;
    video.onseeked = () => {
      const canvas = canvases[index++];
      if (!canvas || decoder !== video) return;
      canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
      if (index < count) return seek();
      remember();
      release();
    };
    video.onerror = release;
    video.src = src;
  }

  return { show, release };
}

export function mountFootage(store: StudioStore, mediaUrl: (pin: string) => string, addOpening: () => void) {
  const rail = element('rail');
  const frames = element('frames');
  const samples = sourceFrames(frames, mediaUrl);
  const opening = element('opening');
  const preview = element('opening-preview');
  const title = element('opening-title');
  const add = element('add-opening');
  const selector = element('select-opening');
  const grip = opening.querySelector<HTMLElement>('[data-edge]')!;
  let renderedPin: string | undefined;
  let renderedKey = '';
  let resizeTimer: number | undefined;

  add.onclick = addOpening;
  selector.onclick = opening.onclick = () => store.select({ track: 'opening' });
  grip.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    rail.focus({ preventScroll: true });
    const { clip, take } = store.derived.activeClip;
    if (!clip.chapter) return;
    rail.setPointerCapture(event.pointerId);
    store.beginTransaction('trim');
    store.select({ track: 'opening' });
    const source = clipSourceDurationMs(clip, take);
    const width = rail.getBoundingClientRect().width;
    const start = width * clip.chapter.durationMs / (source + clip.chapter.durationMs);
    rail.classList.add('trimming');
    rail.onpointermove = move => {
      if (move.pointerId !== event.pointerId) return;
      // The source stays fixed while the rail rescales: x / width = opening / (opening + source).
      const x = Math.max(0, Math.min(width - 1, start + move.clientX - event.clientX));
      store.setOpeningDuration(source * x / (width - x));
    };
    rail.onlostpointercapture = () => {
      rail.classList.remove('trimming');
      rail.onpointermove = rail.onlostpointercapture = null;
      store.endTransaction();
    };
  };

  const observer = new ResizeObserver(() => {
    selector.hidden = opening.hidden || opening.clientWidth >= 40;
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      const { clip, take } = store.derived.activeClip;
      samples.show(clip.take, take);
    }, 120);
  });
  observer.observe(frames);

  function update(derived: DerivedState) {
    const { clip, take, clipIndex } = derived.activeClip;
    const { chapter } = clip;
    add.hidden = Boolean(chapter);
    opening.hidden = !chapter;
    selector.hidden = !chapter || opening.clientWidth >= 40;
    if (clip.take !== renderedPin) {
      renderedPin = clip.take;
      samples.show(clip.take, take);
    }
    if (!chapter) return;

    const selected = String(derived.activeSelection?.track === 'opening');
    opening.setAttribute('aria-pressed', selected);
    selector.setAttribute('aria-pressed', selected);
    opening.title = `Opening card · ${chapter.title} · ${seconds(chapter.durationMs)}s`;
    opening.setAttribute('aria-label', opening.title);
    title.textContent = chapter.title;
    const key = JSON.stringify([clipIndex, derived.presentation, chapter.title, chapter.subtitle,
      store.doc.cut.clips.map(part => part.chapter?.title)]);
    if (key === renderedKey) return;
    renderedKey = key;
    preview.innerHTML = renderOverlay({
      ...derived.frame,
      chapter: chapter.title || ' ',
      chapterSubtitle: chapter.subtitle ?? null,
      chapterOpacity: 1,
      toc: chapterOutline(store.doc.cut, clipIndex, chapter.title),
    }, 'thumbnail-wash', 'thumbnail-product');
  }

  return {
    update,
    dispose() {
      observer.disconnect();
      window.clearTimeout(resizeTimer);
      samples.release();
    },
  };
}
