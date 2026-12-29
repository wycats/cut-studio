import { expect } from '../../expect.ts';
import { palettes, sceneTitle, type ResolvedClip } from '../../core/index.ts';
import { button, duration, element, label } from '../dom.ts';
import type { DerivedState } from '../state/derive.ts';
import type { StudioStore } from '../state/store.ts';
import { createThumbnail } from './thumbnail.ts';

export type DragSource = (
  node: HTMLElement,
  effect: 'move' | 'copy',
  drop: (edge: number) => void,
) => void;

export function mountFilmstrip(
  store: StudioStore,
  mediaUrl: (pin: string) => string = value => `/media/${value}`,
) {
  const container = element('clips');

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
    delete container.dataset.dragging;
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
      container.dataset.dragging = '';
    };
    node.ondragend = endDrag;
  };

  function block(index: number) {
    const root = document.createElement('div');
    root.className = 'clip';
    container.append(root);

    const node = button(root, '', () => {
      const part = store.derived.timeline.clips[index];
      expect(part, 'Missing take');
      store.seek(part.offset);
    });
    node.className = 'clip-select';
    node.dataset.clipIndex = String(index);

    const number = String(index + 1).padStart(2, '0');
    const opening = label(node, 'clip-opening', 'T');
    opening.setAttribute('aria-hidden', 'true');
    const caption = label(node, 'frame-caption');
    const title = label(caption, 'clip-title');
    const length = label(node, 'clip-duration');

    // Adjacent non-overlapping clip controls satisfy WCAG 2.5.7 (single-pointer
    // reorder parity) and WCAG 2.5.8 (>=24x24px non-overlapping targets).
    const actionsRow = document.createElement('div');
    actionsRow.className = 'clip-actions';
    actionsRow.setAttribute('role', 'group');
    actionsRow.setAttribute('aria-label', `Clip ${number} actions`);

    const moveLeft = button(actionsRow, '←', () => {
      if (index === 0) return;

      const dest = index - 1;
      store.reorderClip(index, dest);
      blocks[dest]?.moveLeft.focus({ preventScroll: true });
    });
    moveLeft.className = 'clip-action';
    moveLeft.dataset.reorderLeft = '';

    const moveRight = button(actionsRow, '→', () => {
      if (index >= blocks.length - 1) return;

      const dest = index + 1;
      store.reorderClip(index, dest);
      blocks[dest]?.moveRight.focus({ preventScroll: true });
    });
    moveRight.className = 'clip-action';
    moveRight.dataset.reorderRight = '';

    const remove = button(actionsRow, '×', () => {
      if (!store.removeClip(index)) return;

      const survivor = blocks[Math.min(index, blocks.length - 1)];
      if (!survivor) return;
      (blocks.length === 1 ? survivor.node : survivor.remove).focus({ preventScroll: true });
    });
    remove.className = 'clip-action remove-clip';

    dragSource(node, 'move', edge => {
      store.reorderClip(index, edge > index ? edge - 1 : edge);
    });

    let pin: string | undefined;

    function update({ clip, take, offset, end }: ResolvedClip, active: boolean, total: number) {
      const multiple = total > 1;
      if (pin !== clip.take) {
        pin = clip.take;
        node.querySelector('.thumbnail')?.remove();
        opening.after(createThumbnail(clip.take, take.media.file, undefined, mediaUrl));
      }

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

      const name = clip.chapter?.title || sceneTitle(clip.take);
      title.textContent = name;
      length.textContent = duration(ms);
      node.title = multiple ? `${name} · Drag to reorder` : name;
      node.draggable = multiple;
      if (active) {
        node.setAttribute('aria-current', 'true');
      } else {
        node.removeAttribute('aria-current');
      }

      if (multiple && !actionsRow.parentNode) root.append(actionsRow);
      if (!multiple) actionsRow.remove();
      moveLeft.setAttribute('aria-disabled', String(index === 0));
      moveLeft.setAttribute('aria-label', `Move clip ${number} left: ${name}`);
      moveLeft.title = index === 0 ? 'Already first clip' : 'Move clip earlier';

      moveRight.setAttribute('aria-disabled', String(index === total - 1));
      moveRight.setAttribute('aria-label', `Move clip ${number} right: ${name}`);
      moveRight.title = index === total - 1 ? 'Already last clip' : 'Move clip later';

      remove.setAttribute('aria-label', `Remove clip ${number}: ${name}`);
      remove.title = `Remove clip ${number}`;
    }

    return { root, node, moveLeft, moveRight, remove, update };
  }

  const blocks: ReturnType<typeof block>[] = [];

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

  function removeFocusedClip(clipButton: HTMLElement): boolean {
    const index = Number(clipButton.dataset.clipIndex);
    if (!Number.isInteger(index) || index < 0 || index >= blocks.length) return false;
    if (!store.removeClip(index)) return false;

    const survivor = blocks[Math.min(index, blocks.length - 1)];
    survivor?.node.focus({ preventScroll: true });
    return true;
  }

  return {
    dragSource,
    removeFocusedClip,
    update(derived: DerivedState) {
      const parts = derived.timeline.clips;
      const active = derived.frame.clipIndex;
      while (blocks.length > parts.length) blocks.pop()?.root.remove();

      for (const part of parts) {
        const index = part.clipIndex;
        const item = blocks[index] ??= block(index);
        item.update(index === active ? derived.activeClip : part, index === active, parts.length);
      }

      const next = blocks[active]?.node;
      expect(next, 'Missing sequence block');
      if (current !== next) {
        current = next;
        current.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }

      const activePart = derived.activeClip;
      const ratio = (derived.frame.outputMs - activePart.offset) / (activePart.end - activePart.offset);
      current.style.setProperty('--progress', `${ratio * 100}%`);
    },
  };
}
