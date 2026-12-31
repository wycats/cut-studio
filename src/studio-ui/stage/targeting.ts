import { canvas, intervalAtPlayhead, targetBoxAt } from '../../core/index.ts';
import { activeElement, element, place } from '../dom.ts';
import type { DerivedState } from '../state/derive.ts';
import { idleMode, type TargetTrack } from '../state/mode.ts';
import type { StudioStore } from '../state/store.ts';
import { symbolIconId } from '../symbol-icons.ts';
import { candidateFor, contains, evidenceAt, type SurfaceEnrichment } from './candidates.ts';
import { createCodeRangeController } from './code-range.ts';
import { mountTargetBrowser } from './target-browser.ts';

export function mountTargeting(store: StudioStore) {
  const stage = element('stage');
  const surface = element('target-surface');
  const tools = element('monitor-tools');
  const full = element('full-take');
  const cancel = element('cancel-target');
  const candidate = element('candidate');
  const tag = element('target-tag');
  const kindBtn = element<HTMLButtonElement>('target-kind');
  const kindUse = kindBtn.querySelector('use')!;
  const kindHelp = element('target-kind-help');
  const kindHelpIcon = element('target-kind-icon');
  const kindHelpUse = kindHelpIcon.querySelector('use')!;
  const kindHelpTitle = element('target-kind-title');
  const kindHelpSubject = element('target-kind-subject');
  const kindHelpFacts = element('target-kind-facts');
  const label = element('target-name');
  const actions = element('target-actions');
  const spot = element<HTMLButtonElement>('add-spotlight');
  const punch = element<HTMLButtonElement>('add-punch');
  const spotLabel = spot.querySelector<HTMLElement>('.action-label')!;
  const punchLabel = punch.querySelector<HTMLElement>('.action-label')!;
  const symbol = element<HTMLButtonElement>('select-symbol');
  const symbolIcon = symbol.querySelector('use')!;
  const symbolName = symbol.querySelector<HTMLElement>('.symbol-name')!;
  const symbolRange = symbol.querySelector<HTMLElement>('.symbol-range')!;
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
  let activeHelpAnchor: HTMLButtonElement | null = null;
  let timer: number | undefined;
  let departure: number | undefined;
  let previous: DerivedState | undefined;
  let previousMode = store.session.mode;

  function closeKindHelp() {
    if (kindHelp.matches(':popover-open')) kindHelp.hidePopover();
    if (activeHelpAnchor) {
      delete activeHelpAnchor.dataset.surfaceAnchor;
      activeHelpAnchor = null;
    }
  }

  function toggleSurfaceHelp(anchor: HTMLButtonElement, enrichment: SurfaceEnrichment) {
    if (activeHelpAnchor === anchor && kindHelp.matches(':popover-open')) {
      closeKindHelp();
      return;
    }
    closeKindHelp();
    activeHelpAnchor = anchor;
    anchor.dataset.surfaceAnchor = 'true';
    const iconHref = enrichment.kind === 'code' ? '#surface-code' : '#surface-region';
    kindHelpIcon.dataset.kind = enrichment.kind;
    kindHelpUse.setAttribute('href', iconHref);
    kindHelpTitle.textContent = enrichment.title;
    kindHelpSubject.textContent = enrichment.subject;
    kindHelpFacts.replaceChildren(...enrichment.facts.map(({ label: factLabel, value, muted }) => {
      const row = document.createElement('div');
      if (muted) row.className = 'muted-fact';
      const dt = document.createElement('dt');
      dt.textContent = factLabel;
      const dd = document.createElement('dd');
      dd.textContent = value;
      row.append(dt, dd);
      return row;
    }));
    kindHelp.showPopover();
  }

  kindHelp.addEventListener('toggle', event => {
    if ((event as ToggleEvent).newState === 'closed' && activeHelpAnchor) {
      delete activeHelpAnchor.dataset.surfaceAnchor;
      activeHelpAnchor = null;
    }
  });

  function clear() {
    window.clearTimeout(timer);
    window.clearTimeout(departure);
    if (activeHelpAnchor === kindBtn) closeKindHelp();
    current = undefined;
    pinned = false;
    const focused = activeElement();
    if (focused instanceof HTMLElement && candidate.contains(focused)) focused.blur();
    candidate.hidden = actions.hidden = true;
    candidate.classList.remove('aiming');
    tag.hidden = false;
    for (const outline of Array.from(candidate.querySelectorAll('.target-outline, .symbol-preview-outline'))) outline.remove();
  }

  function clearPreviewRange() {
    for (const outline of Array.from(surface.querySelectorAll('.inspector-preview-outline'))) outline.remove();
  }

  function previewRange(target: string | null) {
    clearPreviewRange();
    if (!target) return;
    const derived = store.derived;
    if (!derived.canEditSource) return;
    const info = candidateFor(derived, target);
    if (!info) return;
    const track = derived.activeSelection?.track;
    for (const box of info.boxes) {
      const outline = document.createElement('div');
      outline.className = 'inspector-preview-outline';
      if (track === 'spotlights' || track === 'punches') outline.dataset.track = track;
      place(outline, box, canvas);
      surface.append(outline);
    }
  }

  function reset() {
    closeKindHelp();
    clearPreviewRange();
    picker.close();
    code.cancelDrag();
    clear();
  }

  function dismiss() {
    if (kindHelp.matches(':popover-open')) {
      const restore = activeHelpAnchor;
      closeKindHelp();
      restore?.focus({ preventScroll: true });
      return true;
    }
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
    tag.style.left = clampX(tag);
    tag.style.top = `${above ? Math.min(bottom, limit - tag.offsetHeight) : Math.max(0, top - tag.offsetHeight)}px`;
  }
  const resize = new ResizeObserver(position);
  resize.observe(stage);

  function hover(target: string | undefined, event: PointerEvent) {
    window.clearTimeout(departure);
    if (pinned || !browser.hidden) return;
    if (target && current?.target === target) {
      if (actions.hidden && current.enrichment.kind !== 'code') {
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          actions.hidden = false;
          position();
        }, 180);
      }
      return;
    }
    if (!target && !current) return;
    const change = () => target ? show(target, 'hover') : clear();
    // A diagonal path to the action strip or enrichment badge can briefly cross another region or line.
    const within = (node: HTMLElement) => {
      if (node.hidden) return false;
      const strip = node.getBoundingClientRect();
      return event.clientX >= strip.left && event.clientX <= strip.right &&
        event.clientY >= strip.top - strip.height && event.clientY <= strip.bottom + strip.height;
    };
    if (within(actions) || within(tag)) {
      departure = window.setTimeout(change, 100);
      return;
    }
    change();
  }

  function show(target: string, intent: 'hover' | 'selecting' | 'pin' | 'preview') {
    clear();
    const derived = store.derived;
    current = candidateFor(derived, target);
    if (!current) return;
    pinned = intent === 'pin';
    const aimingCode = intent === 'hover' && current.enrichment.kind === 'code';
    candidate.hidden = false;
    candidate.classList.toggle('aiming', aimingCode);
    candidate.setAttribute('aria-label', current.name);
    tag.hidden = aimingCode;
    label.textContent = current.bounds ? current.name : `${current.name} · Outside punch-in`;
    const { enrichment } = current;
    const iconHref = enrichment.kind === 'code' ? '#surface-code' : '#surface-region';
    kindBtn.hidden = enrichment.kind === 'code';
    kindBtn.dataset.kind = enrichment.kind;
    kindUse.setAttribute('href', iconHref);
    const kindLabel = `${enrichment.title} · ${enrichment.subject}`;
    kindBtn.setAttribute('aria-label', kindLabel);
    kindBtn.title = kindLabel;
    for (const box of current.boxes) {
      const outline = document.createElement('div');
      outline.className = 'target-outline';
      place(outline, box, canvas);
      candidate.append(outline);
    }
    for (const box of current.symbolBoxes) {
      const previewOutline = document.createElement('div');
      previewOutline.className = 'symbol-preview-outline';
      place(previewOutline, box, canvas);
      candidate.append(previewOutline);
    }
    const expandable = Boolean(current.symbol && current.symbolTarget && current.symbolTarget !== target);
    symbol.hidden = !expandable;
    if (expandable && current.symbol) {
      const rangeText = `L${current.symbol.startLine}–${current.symbol.endLine}`;
      symbolIcon.setAttribute('href', `#${symbolIconId(current.symbol.kind)}`);
      symbolName.textContent = current.symbol.name;
      symbolRange.textContent = rangeText;
      const expandTip = `Expand to ${current.symbol.kind} ${current.symbol.name} (${rangeText})`;
      symbol.title = expandTip;
      symbol.setAttribute('aria-label', expandTip);
    } else {
      symbolName.textContent = '';
      symbolRange.textContent = '';
      symbol.removeAttribute('title');
      symbol.removeAttribute('aria-label');
    }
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
    if (intent === 'hover' && !aimingCode) {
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
  tag.onpointerenter = () => window.clearTimeout(departure);
  kindBtn.onclick = () => {
    if (!current) return;
    pinned = true;
    actions.hidden = false;
    position();
    toggleSurfaceHelp(kindBtn, current.enrichment);
  };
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
    if (pinned && !path.includes(candidate) && !path.includes(stage) && !path.includes(kindHelp)) clear();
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
    if (!(event.target instanceof Element) || event.target.closest('#target-actions, #target-tag, .code-grid:not(.inline-code-grid)')) return;
    const blocked = event.target.closest('button, [role=button], .code-handle, textarea');
    hover(blocked ? undefined : regionAt(event), event);
  };
  stage.onpointerleave = () => {
    if (!pinned && browser.hidden && !code.selecting) clear();
  };
  stage.onpointerdown = event => {
    if (!evidence || !event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
    if (event.target.closest('button, [role=button], .code-grid, textarea, #target-actions, #target-tag')) return;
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
    code.renderSurfaces(derived, hover, show, clear, toggleSurfaceHelp);
  }

  function dispose() {
    reset();
    resize.disconnect();
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('focusin', outside);
  }
  return { update, dismiss, previewRange, dispose };
}
