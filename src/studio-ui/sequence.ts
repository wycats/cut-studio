import { expect } from '@workspace/utils/expect';
import { sceneTitle } from '../clips.ts';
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

export function setupSequence(container: HTMLElement, actions: SequenceActions) {
  let dragged: number | undefined;
  let target: HTMLElement | undefined;

  function clearTarget() {
    if (target) delete target.dataset.drop;
    target = undefined;
  }

  function endDrag() {
    clearTarget();
    dragged = undefined;
    container.querySelector('.dragging')?.classList.remove('dragging');
  }

  function block(index: number) {
    const root = document.createElement('div');
    root.className = 'clip';
    container.append(root);

    const node = button(root, '', () => actions.jump(index));
    const number = String(index + 1).padStart(2, '0');
    label(node, 'clip-number', number);
    const title = label(node, 'clip-title');
    const length = label(node, 'clip-duration');
    const remove = button(root, '×', () => actions.remove(index));
    remove.className = 'remove-clip';

    node.ondragstart = event => {
      if (!event.dataTransfer) return;

      dragged = index;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', number);
      root.classList.add('dragging');
    };
    node.ondragend = endDrag;

    function insertion(x: number) {
      const { left, width } = root.getBoundingClientRect();
      return x < left + width / 2 ? index : index + 1;
    }

    root.ondragover = event => {
      if (dragged === undefined) return;

      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      if (target !== root) clearTarget();

      target = root;
      root.dataset.drop = insertion(event.clientX) === index ? 'before' : 'after';
    };
    root.ondragleave = event => {
      if (event.relatedTarget instanceof Node && root.contains(event.relatedTarget)) return;
      if (target === root) clearTarget();
    };
    root.ondrop = event => {
      if (dragged === undefined) return;

      event.preventDefault();
      const from = dragged;
      const edge = insertion(event.clientX);
      endDrag();
      actions.reorder(from, edge > from ? edge - 1 : edge);
    };

    function update({ clip, offset, end }: Part, active: boolean, multiple: boolean) {
      const name = clip.chapter?.title ?? sceneTitle(clip.take);
      root.style.flexGrow = String(end - offset);
      root.dataset.tint = clip.tint;
      title.textContent = name;
      length.textContent = duration(end - offset);
      node.title = `${name} · ${clip.take}${multiple ? ' · Drag to reorder' : ''}`;
      node.draggable = multiple;
      node.setAttribute('aria-pressed', String(active));
      remove.hidden = !multiple;
      remove.setAttribute('aria-label', `Remove clip ${number}: ${name}`);
    }

    return { root, node, update };
  }

  const blocks: ReturnType<typeof block>[] = [];
  let current: HTMLElement | undefined;
  function render(parts: Part[], active: number) {
    while (blocks.length > parts.length) blocks.pop()?.root.remove();

    for (const part of parts) {
      const index = part.clipIndex;
      const item = blocks[index] ??= block(index);
      item.update(part, index === active, parts.length > 1);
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

  return { render, progress };
}

export function setupLibrary(
  toggle: HTMLElement,
  panel: HTMLElement,
  list: HTMLElement,
  add: (pin: string, take: Take) => void,
) {
  let pins = new Set<string>();
  let request: AbortController | undefined;

  function markInCut(parts: Part[]) {
    pins = new Set(parts.map(part => part.clip.take));
    for (const badge of Array.from(list.querySelectorAll<HTMLElement>('[data-pin]'))) {
      badge.hidden = !pins.has(badge.dataset.pin ?? '');
    }
  }

  function row({ pin, scene, buildTarget, durationMs }: TakeSummary, signal: AbortSignal) {
    const item = document.createElement('div');
    item.className = 'take row';
    item.title = pin;
    list.append(item);

    const info = document.createElement('div');
    item.append(info);
    label(info, 'scene', scene);
    const id = pin.slice(scene.length + 1, scene.length + 9);
    const details = label(info, 'muted', `${id} · ${duration(durationMs)}`);
    const badge = label(item, 'badge', 'In cut');
    badge.dataset.pin = pin;
    badge.hidden = !pins.has(pin);
    const preview = buildTarget === 'internal-preview';
    label(item, preview ? 'badge preview' : 'badge', preview ? 'Preview' : 'Marketplace');

    const plus = button(item, '+', async () => {
      plus.disabled = true;
      try {
        const response = await fetch(`/api/takes/${encodeURIComponent(pin)}`, { signal });
        if (!response.ok) throw new Error('Take unavailable');

        const take = TakeSchema.parse(await response.json());
        if (!signal.aborted) add(pin, take);
      } catch {
        if (!signal.aborted) details.textContent = 'Unable to load take';
      } finally {
        plus.disabled = false;
      }
    });
    plus.setAttribute('aria-label', `Add ${pin}`);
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
      for (const take of takes) row(take, signal);
    } catch {
      if (!signal.aborted) list.textContent = 'Unable to load recorded takes.';
    }
  }

  function close() {
    request?.abort();
    panel.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    toggle.focus({ preventScroll: true });
  }

  toggle.onclick = () => panel.hidden ? open() : close();
  const dismiss = panel.querySelector('button');
  expect(dismiss, 'Missing close button');
  dismiss.onclick = close;
  document.addEventListener('pointerdown', event => {
    if (panel.hidden || !(event.target instanceof Node)) return;
    if (!toggle.contains(event.target) && !panel.contains(event.target)) close();
  });
  document.addEventListener('keydown', event => {
    if (!panel.hidden && event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  });

  return markInCut;
}
