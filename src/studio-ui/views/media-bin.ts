import { initialClip, sceneTitle, type TakeSummary } from '../../core/index.ts';
import { httpStudioClient, type StudioClient } from '../client.ts';
import { button, duration, element, label } from '../dom.ts';
import type { DerivedState } from '../state/derive.ts';
import type { StudioStore } from '../state/store.ts';
import type { DragSource } from './filmstrip.ts';
import { createThumbnail } from './thumbnail.ts';

export function mountMediaBin(
  store: StudioStore,
  dragSource: DragSource,
  client: StudioClient = httpStudioClient,
) {
  const toggle = element('library');
  const panel = element('library-panel');
  const list = element('takes');

  let pins = new Set<string>();
  let request: AbortController | undefined;

  function markInCut(nextPins: Set<string>) {
    pins = nextPins;
    for (const badge of Array.from(list.querySelectorAll<HTMLElement>('[data-pin]'))) {
      badge.hidden = !pins.has(badge.dataset.pin ?? '');
    }
  }

  function card({ pin, media, badges, durationMs }: TakeSummary) {
    const item = document.createElement('div');
    const name = sceneTitle(pin);
    item.className = 'take';
    item.title = `${name} · Drag to sequence or double-click to append`;
    item.append(createThumbnail(pin, media, item, client.mediaUrl));
    list.append(item);

    const caption = label(item, 'frame-caption');
    const title = label(caption, 'scene', name);
    label(caption, 'clip-duration', duration(durationMs));

    const marks = label(item, 'take-marks');
    const used = label(marks, 'in-cut', '✓');
    used.dataset.pin = pin;
    used.hidden = !pins.has(pin);
    used.title = 'In cut';
    used.setAttribute('role', 'img');
    used.setAttribute('aria-label', used.title);

    for (const badge of badges) {
      const mark = label(marks, badge.tone === 'accent' ? 'preview' : 'badge');
      mark.title = badge.label;
      mark.setAttribute('role', 'img');
      mark.setAttribute('aria-label', badge.label);
    }

    async function insert(edge?: number) {
      if (plus.disabled) return;

      plus.disabled = true;
      title.textContent = name;
      try {
        const take = await client.loadTake(pin);
        const clip = initialClip(pin, take, sceneTitle(pin));
        store.addTakeClip(pin, take, clip, edge);
      } catch {
        title.textContent = 'Unable to load take';
      } finally {
        plus.disabled = false;
      }
    }

    const plus = button(item, '+', () => {
      void insert();
    });
    plus.setAttribute('aria-label', `Add ${name}`);
    plus.title = 'Append to sequence';
    item.ondblclick = event => {
      if (event.target !== plus) void insert();
    };
    dragSource(item, 'copy', edge => {
      void insert(edge);
    });
  }

  async function open() {
    panel.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    list.textContent = 'Loading takes…';
    request = new AbortController();
    const { signal } = request;
    try {
      const takes = await client.listTakes(signal);
      if (signal.aborted) return;

      list.textContent = takes.length ? '' : 'No recorded takes yet.';
      for (const take of takes) card(take);
    } catch {
      if (!signal.aborted) list.textContent = 'Unable to load recorded takes.';
    }
  }

  function close() {
    request?.abort();
    for (const video of Array.from(list.querySelectorAll('video'))) {
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
    list.replaceChildren();
    panel.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    toggle.focus({ preventScroll: true });
  }

  toggle.onclick = () => (panel.hidden ? open() : close());
  panel.onkeydown = toggle.onkeydown = event => {
    if (panel.hidden || event.key !== 'Escape') return;

    event.preventDefault();
    close();
  };

  return {
    update(derived: DerivedState) {
      markInCut(new Set(derived.timeline.clips.map(part => part.clip.take)));
    },
  };
}
