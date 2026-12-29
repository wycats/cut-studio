import { fps } from '../core/index.ts';
import type { StudioDomRoot } from './dom.ts';
import type { Mode } from './state/mode.ts';
import type { StudioStore } from './state/store.ts';

export interface KeymapContext {
  root?: StudioDomRoot;
  store: StudioStore;
  scrub: HTMLInputElement;
  togglePlayback: () => void;
  editCaption: () => void;
  dismissStage: () => boolean;
  removeFocusedClip: (clipButton: HTMLElement) => boolean;
}

interface KeyBinding {
  match: (event: KeyboardEvent) => boolean;
  when: (mode: Mode, target: EventTarget | null, ctx: KeymapContext) => boolean;
  run: (event: KeyboardEvent, target: EventTarget | null, ctx: KeymapContext) => void;
}

function isTextInput(target: EventTarget | null): boolean {
  if (target instanceof HTMLTextAreaElement) return true;
  return target instanceof HTMLInputElement && ['text', 'number'].includes(target.type);
}

function isOutsideEmbeddedStudio(target: EventTarget | null, root: StudioDomRoot): boolean {
  if (!(root instanceof ShadowRoot)) return false;
  if (!(target instanceof Element)) return false;
  if (target === document.body || target === document.documentElement || target === root.host) {
    return false;
  }
  return !root.contains(target);
}

function hasOpenTopLayerOverlay(target: EventTarget | null, root: StudioDomRoot): boolean {
  const selector = ':popover-open, dialog[open]';
  try {
    if (target instanceof Element && target.closest(selector)) return true;
    if (document.querySelector(selector)) return true;
    if (root instanceof ShadowRoot && root.querySelector(selector)) return true;
  } catch {
    // Non-browser DOM shims without :popover-open support fall back to dialog[open].
    if (target instanceof Element && target.closest('dialog[open]')) return true;
    if (document.querySelector('dialog[open]')) return true;
    if (root instanceof ShadowRoot && root.querySelector('dialog[open]')) return true;
  }
  return false;
}

function focusedFilmstripClip(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof HTMLElement)) return null;
  const clipButton = target.closest<HTMLElement>('#clips .clip > button.clip-select');
  return clipButton === target ? clipButton : null;
}

export function setupKeymap(ctx: KeymapContext): () => void {
  const root = ctx.root ?? document;
  const bindings: KeyBinding[] = [
    {
      match: event => !event.metaKey && !event.ctrlKey && !event.repeat && event.key.toLowerCase() === 'c',
      when: (mode, target) => mode.kind === 'idle' && ctx.store.derived.canEditSource && !isTextInput(target) &&
        target instanceof Element && root.contains(target) && !target.closest('[contenteditable], #library-panel, #conflict'),
      run: (event, _target, { editCaption }) => {
        event.preventDefault();
        editCaption();
      },
    },
    {
      match: event => event.key === 'Escape' && !event.repeat,
      when: mode => mode.kind !== 'dragging',
      run: (event, target, { store, dismissStage }) => {
        event.preventDefault();
        if (dismissStage()) return;
        if (target instanceof HTMLInputElement) target.blur();
        store.select(null);
      },
    },
    {
      match: event => (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z',
      when: (mode, target) => mode.kind !== 'dragging' && !isTextInput(target),
      run: (event, _target, { store }) => {
        event.preventDefault();
        if (event.shiftKey) store.redo();
        else store.undo();
      },
    },
    {
      match: event => !event.metaKey && !event.ctrlKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight'),
      when: (mode, target, { scrub }) =>
        mode.kind !== 'dragging' &&
        !isTextInput(target) &&
        (!(target instanceof HTMLInputElement) || target === scrub),
      run: (event, _target, { store }) => {
        event.preventDefault();
        const ticksPerMs = fps * 4;
        const delta = (event.key === 'ArrowLeft' ? -1 : 1) * 1000 / fps;
        const current = store.derived.frame.outputMs;
        const next = Math.round((current + delta) * ticksPerMs) / ticksPerMs;
        store.seek(Math.max(0, Math.min(store.derived.timeline.durationMs, next)));
      },
    },
    {
      match: event => !event.metaKey && !event.ctrlKey && event.key === ' ',
      when: (mode, target) =>
        mode.kind !== 'dragging' &&
        !isTextInput(target) &&
        !(target instanceof HTMLInputElement) &&
        !(target instanceof Element && target.closest('.sequence, #library, #library-panel, #conflict, .labels, #opening, .opening, #stage, #monitor-tools, #policy-info, #change-target, #anchors')),
      run: (event, _target, { togglePlayback }) => {
        event.preventDefault();
        if (!event.repeat) togglePlayback();
      },
    },
    {
      match: event => !event.metaKey && !event.ctrlKey && (event.key === 'Backspace' || event.key === 'Delete'),
      when: (mode, target, { scrub }) =>
        mode.kind !== 'dragging' &&
        mode.kind !== 'retargeting' &&
        !(target instanceof Element && target.closest('#candidate, #target-browser')) &&
        !isTextInput(target) &&
        (!(target instanceof HTMLInputElement) || target === scrub),
      run: (event, target, { store, removeFocusedClip }) => {
        const clipButton = focusedFilmstripClip(target);
        if (clipButton) {
          if (removeFocusedClip(clipButton)) event.preventDefault();
          return;
        }

        if (store.session.selection) {
          event.preventDefault();
          store.removeSelection();
        }
      },
    },
  ];

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.altKey) return;

    const target = event.composedPath()[0] ?? event.target;
    if (isOutsideEmbeddedStudio(target, root) || hasOpenTopLayerOverlay(target, root)) return;
    const mode = ctx.store.session.mode;
    for (const binding of bindings) {
      if (binding.match(event) && binding.when(mode, target, ctx)) {
        binding.run(event, target, ctx);
        return;
      }
    }
  };

  document.addEventListener('keydown', onKeyDown);
  return () => document.removeEventListener('keydown', onKeyDown);
}
