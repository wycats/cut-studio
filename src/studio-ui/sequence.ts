import { expect } from '@workspace/utils/expect';
import { sceneTitle } from '../clips.ts';
import { palettes } from '../overlay-svg.ts';
import { TakeSchema, TakeSummarySchema, type Take, type TakeSummary } from '../schema.ts';
import type { layout } from '../timeline.ts';
import { button } from './tracks.ts';

type Part = ReturnType<typeof layout>['clips'][number];

interface SequenceActions {
  jump(index: number): void;
  remove(index: number): void;
  reorder(from: number, to: number): void;
}

function label(parent: HTMLElement, className: string, text = '') {
  const span = document.createElement('span');
  span.className = className;
  span.textContent = text;
  parent.append(span);

  return span;
}

function duration(ms: number) {
  return `${(ms / 1000).toFixed(1)}s`;
}

function thumbnail(pin: string, media: TakeSummary['media'], skim?: HTMLElement) {
  const frame = media === 'capture.mp4' ? document.createElement('video') : new Image();
  frame.className = 'thumbnail';
  frame.draggable = false;
  frame.setAttribute('aria-hidden', 'true');

  if (frame instanceof HTMLVideoElement) {
    frame.defaultMuted = true;
    frame.muted = true;
    frame.playsInline = true;
    frame.preload = 'metadata';
    let position: number | undefined;
    let decoded: HTMLCanvasElement | undefined;

    // Keep just the latest pointer position while the decoder finishes a seek.
    function seek(video: HTMLVideoElement) {
      if (video.seeking || !Number.isFinite(video.duration)) return;

      const time = video.duration * (position ?? 0.15);
      if (Math.abs(time - video.currentTime) > 0.001) video.currentTime = time;
    }

    // For static sequence thumbnails (no hover skimming), draw the poster frame
    // onto a canvas and release the <video> stream so idle thumbnails never hold
    // open HTTP/1.1 range sockets against the origin connection limit.
    function releaseStaticThumbnail(video: HTMLVideoElement) {
      if (skim || decoded || !video.videoWidth || !video.videoHeight || !video.parentNode) return;

      const canvas = document.createElement('canvas');
      canvas.className = 'thumbnail';
      canvas.setAttribute('aria-hidden', 'true');
      canvas.width = Math.min(320, video.videoWidth);
      canvas.height = Math.max(1, Math.round(canvas.width * (video.videoHeight / video.videoWidth)));
      canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
      decoded = canvas;
      video.replaceWith(canvas);
      video.removeAttribute('src');
      video.load();
    }

    frame.onloadedmetadata = () => seek(frame);
    frame.onseeked = () => {
      if (!skim) {
        releaseStaticThumbnail(frame);
        return;
      }

      seek(frame);
    };
    if (skim) {
      skim.onpointermove = event => {
        const { left, width } = skim.getBoundingClientRect();
        position = Math.max(0, Math.min(1, (event.clientX - left) / width));
        skim.style.setProperty('--skim', `${position * 100}%`);
        seek(frame);
      };
      skim.onpointerleave = skim.onpointercancel = () => {
        position = undefined;
        skim.style.removeProperty('--skim');
        seek(frame);
      };
    }
  } else {
    frame.alt = '';
  }

  frame.src = `/media/${pin}`;
  return frame;
}

type DragSource = (
  node: HTMLElement,
  effect: 'move' | 'copy',
  drop: (edge: number) => void,
) => void;

export function setupSequence(container: HTMLElement, actions: SequenceActions) {
  let drag: {
    node: HTMLElement;
    effect: 'move' | 'copy';
    drop(edge: number): void;
  } | undefined;
  let target: HTMLElement | undefined;

  function clearTarget() {
    if (target) delete target.dataset.drop;
    target = undefined;
  }

  function endDrag() {
    clearTarget();
    drag?.node.classList.remove('dragging');
    drag = undefined;
  }

  const dragSource: DragSource = (node, effect, drop) => {
    node.draggable = true;
    node.ondragstart = event => {
      if (!event.dataTransfer) return;

      drag = { node, effect, drop };
      event.dataTransfer.effectAllowed = effect;
      event.dataTransfer.setData('text/plain', node.title);
      node.classList.add('dragging');
    };
    node.ondragend = endDrag;
  };

  function block(index: number) {
    const root = document.createElement('div');
    root.className = 'clip';
    container.append(root);

    const node = button(root, '', () => actions.jump(index));
    const number = String(index + 1).padStart(2, '0');
    const opening = label(node, 'clip-opening', 'T');
    opening.setAttribute('aria-hidden', 'true');
    const caption = label(node, 'frame-caption');
    const title = label(caption, 'clip-title');
    const length = label(caption, 'clip-duration');

    // Adjacent non-overlapping clip controls satisfy WCAG 2.5.7 (single-pointer
    // reorder parity for draggable clips) and WCAG 2.5.8 (>=24x24px non-overlapping
    // targets) without floating an inset remove button over the clip hit box.
    const actionsRow = document.createElement('div');
    actionsRow.className = 'clip-actions';
    root.append(actionsRow);

    const moveLeft = button(actionsRow, '←', () => {
      if (index === 0) return;

      const target = index - 1;
      actions.reorder(index, target);
      blocks[target]?.moveLeft.focus({ preventScroll: true });
    });
    moveLeft.className = 'clip-action';
    moveLeft.dataset.reorderLeft = '';

    const moveRight = button(actionsRow, '→', () => {
      if (index >= blocks.length - 1) return;

      const target = index + 1;
      actions.reorder(index, target);
      blocks[target]?.moveRight.focus({ preventScroll: true });
    });
    moveRight.className = 'clip-action';
    moveRight.dataset.reorderRight = '';

    const remove = button(actionsRow, '×', () => {
      const hadFocus = document.activeElement === remove;
      actions.remove(index);
      if (!hadFocus) return;

      const survivor = blocks[Math.min(index, blocks.length - 1)];
      if (!survivor) return;
      (survivor.remove.hidden ? survivor.node : survivor.remove).focus({ preventScroll: true });
    });
    remove.className = 'clip-action remove-clip';

    dragSource(node, 'move', edge => actions.reorder(index, edge > index ? edge - 1 : edge));

    let pin: string | undefined;

    function update({ clip, take, offset, end }: Part, active: boolean, total: number) {
      const multiple = total > 1;
      if (pin !== clip.take) {
        pin = clip.take;
        node.querySelector('.thumbnail')?.remove();
        opening.after(thumbnail(pin, take.provenance.media));
      }

      // Keep long clips proportional even when shorter clips hit their minimum width.
      const ms = end - offset;
      const pixelsPerSecond = 5;
      root.style.flex = `${ms} 0 min(100%, ${ms / 1000 * pixelsPerSecond}px)`;

      opening.hidden = !clip.chapter;
      if (clip.chapter) {
        const { paper, accent } = palettes[clip.tint];
        opening.style.setProperty('--paper', paper);
        opening.style.setProperty('--accent', accent);
        opening.style.width = `${clip.chapter.durationMs / ms * 100}%`;
      }

      const name = clip.chapter?.title ?? sceneTitle(clip.take);
      title.textContent = name;
      length.textContent = duration(ms);
      node.title = multiple ? `${name} · Drag to reorder` : name;
      node.draggable = multiple;
      node.setAttribute('aria-pressed', String(active));

      actionsRow.hidden = !multiple;
      moveLeft.hidden = !multiple;
      moveLeft.setAttribute('aria-disabled', String(index === 0));
      moveLeft.setAttribute('aria-label', `Move clip ${number} left: ${name}`);
      moveLeft.title = index === 0 ? 'Already first clip' : 'Move clip earlier';

      moveRight.hidden = !multiple;
      moveRight.setAttribute('aria-disabled', String(index === total - 1));
      moveRight.setAttribute('aria-label', `Move clip ${number} right: ${name}`);
      moveRight.title = index === total - 1 ? 'Already last clip' : 'Move clip later';

      remove.hidden = !multiple;
      remove.setAttribute('aria-label', `Remove clip ${number}: ${name}`);
      remove.title = `Remove clip ${number}`;
    }

    return { root, node, moveLeft, moveRight, remove, update };
  }

  const blocks: ReturnType<typeof block>[] = [];

  // Hit-test the whole strip so the seams themselves accept drops too.
  function insertion(x: number) {
    const next = blocks.findIndex(({ root }) => {
      const { left, width } = root.getBoundingClientRect();
      return x < left + width / 2;
    });

    return next < 0 ? blocks.length : next;
  }

  container.ondragover = event => {
    if (!drag) return;

    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = drag.effect;

    const edge = insertion(event.clientX);
    const next = blocks[edge] ?? blocks.at(-1);
    expect(next, 'Missing insertion point');
    if (target !== next.root) clearTarget();

    target = next.root;
    target.dataset.drop = edge === blocks.length ? 'after' : 'before';
  };
  container.ondragleave = event => {
    if (event.relatedTarget instanceof Node && container.contains(event.relatedTarget)) return;

    clearTarget();
  };
  container.ondrop = event => {
    if (!drag) return;

    event.preventDefault();
    const { drop } = drag;
    const edge = insertion(event.clientX);
    endDrag();
    drop(edge);
  };

  let current: HTMLElement | undefined;

  function render(parts: Part[], active: number) {
    while (blocks.length > parts.length) blocks.pop()?.root.remove();

    for (const part of parts) {
      const index = part.clipIndex;
      const item = blocks[index] ??= block(index);
      item.update(part, index === active, parts.length);
    }

    const next = blocks[active]?.node;
    expect(next, 'Missing sequence block');
    if (current !== next) {
      current = next;
      current.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  function progress(ratio: number) {
    current?.style.setProperty('--progress', `${ratio * 100}%`);
  }

  return { render, progress, dragSource };
}

export function setupLibrary(
  toggle: HTMLElement,
  panel: HTMLElement,
  list: HTMLElement,
  dragSource: DragSource,
  add: (pin: string, take: Take, edge?: number) => void,
) {
  let pins = new Set<string>();
  let request: AbortController | undefined;

  function markInCut(parts: Part[]) {
    pins = new Set(parts.map(part => part.clip.take));
    for (const badge of Array.from(list.querySelectorAll<HTMLElement>('[data-pin]'))) {
      badge.hidden = !pins.has(badge.dataset.pin ?? '');
    }
  }

  function card({ pin, media, buildTarget, durationMs }: TakeSummary) {
    const item = document.createElement('div');
    const name = sceneTitle(pin);
    item.className = 'take';
    item.title = `${name} · Drag to sequence or double-click to append`;
    item.append(thumbnail(pin, media, item));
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

    if (buildTarget === 'internal-preview') {
      const preview = label(marks, 'preview');
      preview.title = 'Internal preview';
      preview.setAttribute('role', 'img');
      preview.setAttribute('aria-label', preview.title);
    }

    async function insert(edge?: number) {
      if (plus.disabled) return;

      plus.disabled = true;
      title.textContent = name;
      try {
        const response = await fetch(`/api/takes/${encodeURIComponent(pin)}`);
        if (!response.ok) throw new Error('Take unavailable');

        add(pin, TakeSchema.parse(await response.json()), edge);
      } catch {
        title.textContent = 'Unable to load take';
      } finally {
        plus.disabled = false;
      }
    }

    const plus = button(item, '+', () => insert());
    plus.setAttribute('aria-label', `Add ${name}`);
    plus.title = 'Append to sequence';
    item.ondblclick = event => {
      if (event.target !== plus) void insert();
    };
    dragSource(item, 'copy', insert);
  }

  async function open() {
    panel.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    list.textContent = 'Loading takes…';
    request = new AbortController();
    const { signal } = request;
    try {
      const response = await fetch('/api/takes', { signal });
      if (!response.ok) throw new Error('Library unavailable');

      const takes = TakeSummarySchema.array().parse(await response.json());
      if (signal.aborted) return;

      list.textContent = takes.length ? '' : 'No recorded takes yet.';
      for (const take of takes) card(take);
    } catch {
      if (!signal.aborted) list.textContent = 'Unable to load recorded takes.';
    }
  }

  function close() {
    request?.abort();
    list.replaceChildren();
    panel.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    toggle.focus({ preventScroll: true });
  }

  toggle.onclick = () => panel.hidden ? open() : close();
  panel.onkeydown = toggle.onkeydown = event => {
    if (panel.hidden || event.key !== 'Escape') return;

    event.preventDefault();
    close();
  };

  return markInCut;
}
