import { canvas, intervalAtPlayhead, targetBoxAt } from '../../core/index.ts';
import { activeElement, element, place } from '../dom.ts';
import type { DerivedState } from '../state/derive.ts';
import { idleMode, type TargetTrack } from '../state/mode.ts';
import type { StudioStore } from '../state/store.ts';
import { candidateFor, contains, evidenceAt } from './candidates.ts';
import { createCodeRangeController } from './code-range.ts';
import { mountTargetBrowser } from './target-browser.ts';

export function mountTargeting(store: StudioStore) {
  const stage = element('stage');
  const surface = element('target-surface');
  const tools = element('monitor-tools');
  const full = element('full-take');
  const cancel = element('cancel-target');
  const candidate = element('candidate');
  const label = element('target-name');
  const actions = element('target-actions');
  const spot = element<HTMLButtonElement>('add-spotlight');
  const punch = element<HTMLButtonElement>('add-punch');
  const spotLabel = spot.querySelector<HTMLElement>('.action-label')!;
  const punchLabel = punch.querySelector<HTMLElement>('.action-label')!;
  const symbol = element('select-symbol');
  const code = createCodeRangeController(surface, store);
  const picker = mountTargetBrowser(target => show(target, 'preview'), target => {
    picker.close();
    show(target, 'pin');
    candidate.focus({ preventScroll: true });
  });
  const { browser, hint } = picker;
  let current: ReturnType<typeof candidateFor>;
  let evidence: ReturnType<typeof evidenceAt> | undefined;
  let pinned = false;
  let timer: number | undefined;
  let departure: number | undefined;
  let previous: DerivedState | undefined;
  let previousMode = store.session.mode;

  function clear() {
    window.clearTimeout(timer);
    window.clearTimeout(departure);
    current = undefined;
    pinned = false;
    const focused = activeElement();
    if (focused instanceof HTMLElement && candidate.contains(focused)) focused.blur();
    candidate.hidden = actions.hidden = true;
    for (const outline of Array.from(candidate.querySelectorAll('.target-outline'))) outline.remove();
  }

  function reset() {
    picker.close();
    code.cancelDrag();
    clear();
  }

  function dismiss() {
    const { mode } = store.session;
    if (!browser.hidden || code.selecting || (current && mode.kind !== 'retargeting')) {
      const restore = !browser.hidden || candidate.contains(activeElement());
      reset();
      if (restore) hint.focus({ preventScroll: true });
    } else if (mode.kind === 'retargeting' || (mode.kind === 'idle' && mode.fullTake)) {
      store.setMode(idleMode);
      if (mode.kind === 'retargeting') element('change-target').focus({ preventScroll: true });
    } else return false;
    return true;
  }

  function position() {
    if (!current) return;
    const { bounds } = current;
    const { width, height } = stage.getBoundingClientRect();
    const x = bounds ? bounds.x * width / canvas.width : 0;
    const top = bounds ? bounds.y * height / canvas.height : height / 2;
    const bottom = bounds ? (bounds.y + bounds.height) * height / canvas.height : top;
    const clampX = (node: HTMLElement) => `${Math.max(0, Math.min(x, width - node.offsetWidth))}px`;
    const { viewport } = store.derived.stageView;
    const limit = (viewport.y + viewport.height) * height / canvas.height;
    const above = bottom + actions.offsetHeight > limit && top >= actions.offsetHeight;
    actions.style.left = clampX(actions);
    actions.style.top = `${above ? top - actions.offsetHeight : Math.min(bottom, limit - actions.offsetHeight)}px`;
    label.style.left = clampX(label);
    label.style.top = `${above ? Math.min(bottom, height - label.offsetHeight) : Math.max(0, top - label.offsetHeight)}px`;
  }
  const resize = new ResizeObserver(position);
  resize.observe(stage);

  function hover(target: string | undefined, event: PointerEvent) {
    window.clearTimeout(departure);
    if (pinned || !browser.hidden || current?.target === target) return;
    const change = () => target ? show(target, 'hover') : clear();
    // A diagonal path to a wide strip can briefly cross another region or line.
    if (!actions.hidden) {
      const strip = actions.getBoundingClientRect();
      if (event.clientX >= strip.left && event.clientX <= strip.right &&
        event.clientY >= strip.top - strip.height && event.clientY <= strip.bottom + strip.height) {
        departure = window.setTimeout(change, 100);
        return;
      }
    }
    change();
  }

  function show(target: string, intent: 'hover' | 'selecting' | 'pin' | 'preview') {
    clear();
    const derived = store.derived;
    current = candidateFor(derived, target);
    if (!current) return;
    pinned = intent === 'pin';
    candidate.hidden = false;
    candidate.setAttribute('aria-label', current.name);
    label.textContent = current.bounds ? current.name : `${current.name} · Outside punch-in`;
    for (const box of current.boxes) {
      const outline = document.createElement('div');
      outline.className = 'target-outline';
      place(outline, box, canvas);
      candidate.append(outline);
    }
    symbol.hidden = !current.symbol || current.symbolTarget === target;
    symbol.textContent = current.symbol?.name ?? '';
    const { mode } = store.session;
    const scope = mode.kind === 'retargeting' ? mode.track : null;
    const { clip, take } = derived.activeClip;
    const camera = intervalAtPlayhead(clip.punches, derived.frame.sourceMs)?.item;
    const spotText = scope === 'spotlights' ? 'Retarget spotlight' : 'Spotlight';
    spot.hidden = scope === 'punches';
    spotLabel.textContent = spotText;
    spot.setAttribute('aria-label', spotText);
    spot.title = spotText;
    const punchText = camera || scope === 'punches' ? 'Retarget punch-in' : 'Punch in';
    punch.hidden = scope === 'spotlights';
    punchLabel.textContent = punchText;
    punch.setAttribute('aria-label', punchText);
    const punchReason = !scope && camera && Array.isArray(camera.target)
      ? 'Select this multi-target punch-in and use Change target in the Inspector'
      : camera && !targetBoxAt(take, target, camera.startMs) ? 'Not tracked at the start of this punch-in' : '';
    punch.disabled = Boolean(punchReason);
    punch.title = punchReason || punchText;
    actions.classList.toggle('retargeting', Boolean(scope));
    actions.hidden = !pinned;
    position();
    if (intent === 'hover') {
      timer = window.setTimeout(() => {
        actions.hidden = false;
        position();
      }, 150);
    }
  }

  function commit(track: TargetTrack) {
    if (!current) return;
    const keyboard = candidate.contains(activeElement()) && activeElement()?.matches(':focus-visible');
    if (store.applyTarget(track, current.target) && keyboard) hint.focus({ preventScroll: true });
  }
  spot.onclick = () => commit('spotlights');
  punch.onclick = () => commit('punches');
  symbol.onclick = () => {
    if (!current?.symbolTarget) return;
    show(current.symbolTarget, 'pin');
    candidate.focus({ preventScroll: true });
  };
  actions.onpointerenter = () => window.clearTimeout(departure);
  actions.addEventListener('focusin', () => {
    window.clearTimeout(departure);
    pinned = true;
  });
  actions.onkeydown = event => {
    if (actions.hidden || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
    event.preventDefault();
    const buttons = Array.from(actions.querySelectorAll<HTMLButtonElement>('button:enabled:not([hidden])'));
    const index = buttons.findIndex(button => button === event.target);
    const delta = event.key === 'ArrowLeft' ? -1 : 1;
    buttons[(index + delta + buttons.length) % buttons.length]?.focus();
  };
  hint.onclick = () => {
    if (!browser.hidden) return reset();
    if (!evidence) return;
    clear();
    picker.open(evidence.regions.map(region => region.target), evidence.panes);
  };
  full.onclick = () => {
    const { mode } = store.session;
    if (mode.kind === 'idle' || mode.kind === 'retargeting') store.setMode({ ...mode, fullTake: !mode.fullTake });
  };
  cancel.onclick = () => store.setMode(idleMode);

  function outside(event: Event) {
    const path = event.composedPath();
    if (!path.includes(browser) && !path.includes(hint) && !browser.hidden) reset();
    if (pinned && !path.includes(candidate) && !path.includes(stage)) clear();
  }
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('focusin', outside);

  function regionAt(event: PointerEvent) {
    const rect = stage.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width * canvas.width;
    const y = (event.clientY - rect.top) / rect.height * canvas.height;
    if (!contains(store.derived.stageView.viewport, x, y)) return;
    return evidence?.regions.find(region => contains(region.rect, x, y))?.target;
  }
  stage.onpointermove = event => {
    if (!evidence || pinned || !browser.hidden || event.buttons || event.pointerType === 'touch') return;
    if (!(event.target instanceof Element) || event.target.closest('#target-actions, .code-grid:not(.inline-code-grid)')) return;
    const blocked = event.target.closest('button, [role=button], .code-handle, textarea');
    hover(blocked ? undefined : regionAt(event), event);
  };
  stage.onpointerleave = () => {
    if (!pinned && browser.hidden && !code.selecting) clear();
  };
  stage.onpointerdown = event => {
    if (!evidence || !event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
    if (event.target.closest('button, [role=button], .code-grid, textarea, #target-actions')) return;
    const target = regionAt(event);
    if (target) show(target, 'pin');
    else clear();
  };

  function update(derived: DerivedState) {
    const { mode } = store.session;
    const paused = mode.kind === 'idle' || mode.kind === 'retargeting';
    tools.hidden = !paused && mode.kind !== 'editingText';
    if (previous?.frame.outputMs === derived.frame.outputMs && previous.activeClip.clip === derived.activeClip.clip &&
      previousMode === mode && previous.activeSelection === derived.activeSelection) return;
    previous = derived;
    previousMode = mode;
    reset();
    evidence = undefined;
    for (const grid of Array.from(surface.querySelectorAll('.code-grid:not(.inline-code-grid)'))) grid.remove();
    code.renderInlineHandles(derived);
    if (tools.hidden) return;

    const { clip } = derived.activeClip;
    const scope = mode.kind === 'retargeting' ? mode : null;
    const start = scope ? clip[scope.track][scope.index]?.startMs : undefined;
    const available = evidenceAt(derived, start);
    const prefix = scope ? `Change ${scope.track === 'punches' ? 'punch-in' : 'spotlight'} target · ` : '';
    hint.textContent = prefix + available.summary;
    hint.disabled = !available.regions.length && !available.panes.length;
    cancel.hidden = !scope;
    full.hidden = !derived.canEditSource || !intervalAtPlayhead(clip.punches, derived.frame.sourceMs);
    full.setAttribute('aria-pressed', String(paused && Boolean(mode.fullTake)));
    if (!paused || hint.disabled) return;
    evidence = available;
    const v = derived.stageView.viewport;
    surface.style.clipPath = `inset(${100 * v.y / canvas.height}% ${100 - 100 * (v.x + v.width) / canvas.width}% ${100 - 100 * (v.y + v.height) / canvas.height}% ${100 * v.x / canvas.width}%)`;
    code.renderSurfaces(derived, hover, show, clear);
  }

  function dispose() {
    reset();
    resize.disconnect();
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('focusin', outside);
  }
  return { update, dismiss, dispose };
}
