import {
  clipSourceDurationMs,
  codePanes,
  codeSurfaceFor,
  compressionRates,
  describeTarget,
  editableTrimLimits,
  formatLineTarget,
  formatSpeedRate,
  overriddenRealtimeReasons,
  palettes,
  parseLineTarget,
  targetList,
  textLimits,
  type Clip,
  type Take,
} from '../../core/index.ts';
import { activeElement, button, element, input, seconds, time } from '../dom.ts';
import { trackNames, type StageField } from '../policy.ts';
import { selectedItem, type DerivedState } from '../state/derive.ts';
import { idleMode } from '../state/mode.ts';
import { symbolIconId } from '../symbol-icons.ts';
import { buildSymbolTree, type SymbolNode } from '../symbol-tree.ts';
import { snapCells, type SnapStop } from './rail/trim.ts';
import type { StudioStore } from '../state/store.ts';

export function mountInspector(
  store: StudioStore,
  editText: (field: StageField) => void,
  previewTarget?: (target: string | null) => void,
) {
  const changeTarget = element('change-target');
  const deleteBtn = element<HTMLButtonElement>('delete');
  const selectionSection = element('selection');
  const itemNameEl = element('item-name');
  const emptyEl = element('empty');
  const inspectorEl = element('inspector');
  const detailLabelEl = element('detail-label');
  const detailValueEl = element('detail-value');
  const pacingWarningEl = element('pacing-warning');
  const codePickerEl = element('code-picker');
  const codePanesEl = element('code-panes');
  const codeSymbolsEl = element('code-symbols');
  const codeStartInput = input('code-start');
  const codeEndInput = input('code-end');
  const startInput = input('startMs');
  const endInput = input('endMs');
  const anchorsEl = element('anchors');

  const tintGroup = element('tint');
  const tints = Array.from(tintGroup.querySelectorAll<HTMLButtonElement>('button'));
  const insetInput = input('inset');
  const percentEl = element('percent');
  const presets = Array.from(element('presets').querySelectorAll<HTMLButtonElement>('button'));
  const boundaryInput = input('boundary');
  const pillSwitch = input('pill');
  const ringsSwitch = input('rings');
  const stillDurationRow = element('still-duration-row');
  const stillDurationInput = input('still-duration');

  const openingInspector = element('opening-inspector');
  const lengthInput = input('length');
  const speedDetails = element('speed-details');
  const rates = element('rates');
  const rateInputs = compressionRates.map(rate => {
    const label = document.createElement('label');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'speed-rate';
    radio.value = String(rate);
    radio.onchange = () => {
      const sel = store.session.selection;
      if (sel?.track !== 'compression') return;
      store.editClip(clip => {
        const span = clip.compression[sel.index];
        if (span) span.rate = rate;
      }, { label: 'Speed rate' });
    };
    label.append(radio, formatSpeedRate(rate));
    rates.append(label);
    return radio;
  });

  boundaryInput.maxLength = textLimits.boundary;

  let lastAnchorClip: Clip | undefined;
  let lastAnchorKey = '';
  let lastCodeTake: Take | undefined;
  let activePaneId: string | undefined;
  let renderedSymbolsPane: string | undefined = '__unset__';
  let lastSelectionKey = '';
  let symbolBindings: Array<{
    btn: HTMLButtonElement;
    target: string;
    startLine: number;
    endLine: number;
    ancestorButtons: HTMLButtonElement[];
    ancestorScopes: HTMLElement[];
    ownScope?: HTMLElement;
  }> = [];

  function clearHoverAncestry() {
    for (const entry of symbolBindings) {
      delete entry.btn.dataset.ancestorHover;
      if (entry.ownScope) delete entry.ownScope.dataset.hoverPath;
    }
    previewTarget?.(null);
  }

  changeTarget.onclick = () => {
    if (store.session.mode.kind === 'retargeting') store.setMode(idleMode);
    else {
      store.changeTarget();
      element('hint').focus();
    }
  };

  deleteBtn.onmousedown = event => {
    if (store.session.textDraft) event.preventDefault();
  };
  deleteBtn.onclick = () => store.removeSelection();
  element('edit-title').onclick = () => editText('chapter');
  element('edit-subtitle').onclick = () => editText('subtitle');
  lengthInput.onchange = () => {
    store.setOpeningDuration(lengthInput.valueAsNumber * 1000);
    const chapter = store.derived.activeClip.clip.chapter;
    if (chapter) lengthInput.value = seconds(chapter.durationMs);
  };

  function commitCodeLines() {
    const sel = store.session.selection;
    if (!sel || sel.track === 'opening') return;

    const start = Math.round(codeStartInput.valueAsNumber);
    const end = Math.round(codeEndInput.valueAsNumber);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 1 || end < 1) return;

    const target = formatLineTarget(start, end, undefined, undefined, activePaneId);
    store.editClip(clip => {
      const item = selectedItem(clip, sel);
      if ('target' in item) item.target = target;
    }, { label: 'Code lines' });
  }

  codeStartInput.onchange = commitCodeLines;
  codeEndInput.onchange = commitCodeLines;

  for (const prop of ['startMs', 'endMs'] as const) {
    input(prop).onfocus = () => store.setEdge(prop);
    input(prop).onchange = () => {
      const sel = store.session.selection;
      if (!sel || sel.track === 'opening') return;
      const ms = Math.round(input(prop).valueAsNumber * 1000);
      const active = (Number.isFinite(ms) ? store.trim(sel, prop, ms) : null) ?? sel;
      input(prop).value = seconds(selectedItem(store.derived.activeClip.clip, active)[prop]);
    };
  }

  insetInput.oninput = () => {
    const value = insetInput.valueAsNumber;
    if (!store.inTransaction) store.beginTransaction('inset', { label: 'Inset', scope: 'cut' });
    store.setInset(value);
  };
  insetInput.onchange = () => store.endTransaction();
  insetInput.onlostpointercapture = () => store.endTransaction();

  for (const preset of presets) {
    preset.onclick = () => store.setInset(Number(preset.value));
  }

  for (const tile of tints) {
    const tint = tile.value as Clip['tint'];
    tile.style.setProperty('--paper', palettes[tint].paper);
    tile.style.setProperty('--chip', palettes[tint].chip);
    tile.style.setProperty('--ink', palettes[tint].ink);
    tile.onclick = () => store.editClip(clip => {
      clip.tint = tint;
    }, { label: 'Tint' });
  }

  ringsSwitch.onchange = () => store.editClip(clip => {
    clip.pressRings = ringsSwitch.checked;
  }, { label: 'Press rings' });

  stillDurationInput.onchange = () => {
    const durationMs = Math.round(stillDurationInput.valueAsNumber * 1000);
    if (!Number.isFinite(durationMs) || durationMs <= 0) return;

    const ok = store.setStillDuration(durationMs);
    if (!ok) {
      const { clip, take } = store.derived.activeClip;
      stillDurationInput.value = seconds(clipSourceDurationMs(clip, take));
    }
  };

  pillSwitch.onchange = () => store.editClip(clip => {
    clip.boundary = pillSwitch.checked ? boundaryInput.value.trim() || 'Draft' : null;
  }, { label: 'Boundary' });

  boundaryInput.onchange = () => store.editClip(clip => {
    clip.boundary = boundaryInput.value || null;
  }, { label: 'Boundary' });

  function updateAnchors(markers: SnapStop[], atMs: number, edge: 'startMs' | 'endMs') {
    const edgeLabel = edge === 'startMs' ? 'Snap start' : 'Snap end';
    anchorsEl.setAttribute('aria-label', edgeLabel);
    anchorsEl.replaceChildren();
    if (!markers.length) return;

    const head = document.createElement('div');
    head.className = 'anchor-head';
    const title = document.createElement('span');
    title.textContent = 'Snap to event';
    const toggle = document.createElement('div');
    toggle.className = 'anchor-edge-toggle';
    toggle.setAttribute('role', 'group');
    toggle.setAttribute('aria-label', 'Edge to snap');
    for (const [key, labelText] of [['startMs', 'Start'], ['endMs', 'End']] as const) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = labelText;
      btn.setAttribute('aria-pressed', String(edge === key));
      btn.onclick = () => store.setEdge(key);
      toggle.append(btn);
    }
    head.append(title, toggle);

    const strip = document.createElement('div');
    strip.className = 'anchor-markers';
    for (const stop of markers) {
      const snap = document.createElement('button');
      snap.type = 'button';
      snap.onclick = () => {
        const sel = store.session.selection;
        if (sel && sel.track !== 'opening') store.trim(sel, store.session.edge, stop.at);
      };
      const text = document.createElement('span');
      text.textContent = stop.label;
      const timestamp = document.createElement('small');
      timestamp.textContent = `${seconds(stop.at)}s`;
      snap.append(text, timestamp);
      snap.dataset.ms = String(stop.at);
      snap.dataset.aligned = String(stop.at === atMs);
      snap.disabled = Boolean(stop.disabled);
      snap.title = `${edgeLabel} to ${stop.name} · ${timestamp.textContent}`;
      snap.setAttribute('aria-label', snap.title);
      strip.append(snap);
    }

    anchorsEl.append(head, strip);
  }

  function rebuildCodePanes(take: Take) {
    lastCodeTake = take;
    codePanesEl.replaceChildren();
    renderedSymbolsPane = '__unset__';
    if (!take.code) {
      activePaneId = undefined;
      codePanesEl.hidden = true;
      return;
    }

    const panes = codePanes(take.code);
    activePaneId = panes[0]?.id;
    codePanesEl.hidden = panes.length <= 1;

    if (panes.length > 1) {
      for (const { id, surface } of panes) {
        const label = id ? `${id} · ${surface.file}` : surface.file;
        const btn = button(codePanesEl, label, () => {
          activePaneId = id;
          rebuildSymbols(take, activePaneId);
          for (const candidate of Array.from(codePanesEl.querySelectorAll<HTMLButtonElement>('button'))) {
            candidate.setAttribute('aria-pressed', String(candidate.dataset.pane === (activePaneId ?? '')));
          }
        });
        btn.dataset.pane = id ?? '';
        btn.setAttribute('aria-pressed', String(id === activePaneId));
      }
    }

    rebuildSymbols(take, activePaneId);
  }

  function rebuildSymbols(take: Take, paneId: string | undefined) {
    renderedSymbolsPane = paneId;
    clearHoverAncestry();
    symbolBindings = [];
    codeSymbolsEl.replaceChildren();
    const surface = codeSurfaceFor(take.code, paneId);
    if (!surface) return;

    const roots = buildSymbolTree(surface.symbols);

    function renderLevel(
      nodes: readonly SymbolNode[],
      container: HTMLElement,
      ancestorButtons: HTMLButtonElement[],
      ancestorScopes: HTMLElement[],
    ) {
      for (const node of nodes) {
        const { symbol: sym, path, children } = node;
        const target = formatLineTarget(sym.startLine, sym.endLine, undefined, undefined, paneId);
        const btn = document.createElement('button');
        btn.type = 'button';
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.classList.add('sym-icon');
        svg.setAttribute('aria-hidden', 'true');
        const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
        use.setAttribute('href', `#${symbolIconId(sym.kind)}`);
        svg.append(use);
        const name = document.createElement('span');
        name.textContent = sym.name;
        btn.append(svg, name);

        const ownAncestorButtons = [...ancestorButtons];
        const ownAncestorScopes = [...ancestorScopes];
        const highlightPath = () => {
          clearHoverAncestry();
          for (const ancestor of ownAncestorButtons) ancestor.dataset.ancestorHover = 'true';
          for (const scope of ownAncestorScopes) scope.dataset.hoverPath = 'true';
          previewTarget?.(target);
        };
        const restorePath = () => {
          clearHoverAncestry();
        };

        btn.onpointerenter = highlightPath;
        btn.onpointerleave = restorePath;
        btn.onfocus = highlightPath;
        btn.onblur = restorePath;
        btn.onclick = () => {
          const sel = store.session.selection;
          if (!sel || sel.track === 'opening') return;

          clearHoverAncestry();
          store.editClip(draft => {
            const targetItem = selectedItem(draft, sel);
            if ('target' in targetItem) {
              targetItem.target = target;
            }
          }, { label: 'Code target' });
        };

        btn.dataset.target = target;
        const pathTitle = path.length > 1 ? `${path.join(' › ')}\n` : '';
        btn.title = `${pathTitle}${sym.kind} · L${sym.startLine}–${sym.endLine}`;

        let ownScope: HTMLElement | undefined;
        if (children.length > 0) {
          const branch = document.createElement('div');
          branch.className = 'symbol-branch';
          ownScope = document.createElement('div');
          ownScope.className = 'symbol-scope';
          branch.append(btn, ownScope);
          container.append(branch);
          renderLevel(
            children,
            ownScope,
            [...ownAncestorButtons, btn],
            [...ownAncestorScopes, ownScope],
          );
        } else {
          container.append(btn);
        }

        symbolBindings.push({
          btn,
          target,
          startLine: sym.startLine,
          endLine: sym.endLine,
          ancestorButtons: ownAncestorButtons,
          ancestorScopes: ownAncestorScopes,
          ...(ownScope && { ownScope }),
        });
      }
    }

    renderLevel(roots, codeSymbolsEl, [], []);
  }

  return {
    update(derived: DerivedState) {
      const changing = store.session.mode.kind === 'retargeting';
      changeTarget.setAttribute('aria-pressed', String(changing));
      changeTarget.textContent = changing ? 'Cancel change' : 'Change target';
      const { clip, take, pacing, protectedWindows: protectedSpans } = derived.activeClip;
      const duration = clipSourceDurationMs(clip, take);
      const presentation = derived.presentation;
      const { editable } = presentation;
      element('clip-name').textContent = 'Clip · ' + String(derived.frame.clipIndex + 1).padStart(2, '0');
      element('clip-duration').textContent = time(duration);
      tintGroup.hidden = !editable.tint;
      element('boundary-row').hidden = !editable.boundary;
      element('policy').hidden = editable.boundary && editable.tint && pacing !== 'strict';
      element('disclosure').hidden = editable.boundary;
      element('disclosure-text').textContent = presentation.boundary ?? '';
      element('required-tint').hidden = editable.tint;
      element('tint-value').textContent = tints.find(tile => tile.value === presentation.tint)?.textContent ?? '';
      element('strict-pacing').hidden = pacing !== 'strict';

      const focused = activeElement();
      if (focused !== boundaryInput || !presentation.editable.boundary) {
        boundaryInput.value = presentation.boundary ?? '';
      }
      pillSwitch.checked = Boolean(presentation.boundary);
      ringsSwitch.checked = clip.pressRings;
      element('rings-row').hidden = take.media.kind === 'still';
      stillDurationRow.hidden = take.media.kind !== 'still';
      if (take.media.kind === 'still' && focused !== stillDurationInput) {
        stillDurationInput.value = seconds(duration);
      }
      for (const tile of tints) {
        tile.setAttribute('aria-pressed', String(tile.value === presentation.tint));
      }

      const insetPercent = Number((store.doc.cut.inset * 100).toFixed(1));
      insetInput.value = String(insetPercent);
      percentEl.textContent = `${insetPercent}%`;
      tintGroup.style.setProperty('--fit', `${insetPercent}%`);
      for (const preset of presets) {
        preset.setAttribute('aria-pressed', String(Number(preset.value) === insetPercent));
      }

      if (lastCodeTake !== take) rebuildCodePanes(take);

      // Selection inspector
      const active = derived.activeSelection;
      const opening = active?.track === 'opening';
      emptyEl.hidden = Boolean(active);
      emptyEl.textContent = 'Select an item on Stage or Tracks.';
      inspectorEl.hidden = !active || opening;
      openingInspector.hidden = !opening;
      deleteBtn.hidden = !active || changing;
      itemNameEl.textContent = !active ? 'Selection' : opening ? 'Opening card' : trackNames[active.track];
      selectionSection.dataset.track = active?.track ?? '';

      const selKey = active ? [derived.frame.clipIndex, active.track, opening ? '' : active.index].join(':') : '';
      if (selKey && selKey !== lastSelectionKey && !store.inTransaction) {
        selectionSection.scrollIntoView({ block: 'nearest' });
      }
      lastSelectionKey = selKey;

      if (!active) return;
      if (opening) {
        const chapter = clip.chapter;
        if (!chapter) return;
        element('title-value').textContent = chapter.title || 'Edit on Stage';
        element('subtitle-value').textContent = chapter.subtitle || 'Edit on Stage';
        if (focused !== lengthInput) lengthInput.value = seconds(chapter.durationMs);
        return;
      }

      const item = selectedItem(clip, active);
      speedDetails.hidden = !('rate' in item);
      pacingWarningEl.hidden = true;
      changeTarget.hidden = !('target' in item);
      if ('target' in item) {
        const targets = targetList(item.target);
        const firstRange = typeof item.target === 'string' && parseLineTarget(item.target);
        detailLabelEl.textContent = targets.length > 1 ? 'Targets' : firstRange ? 'Code' : 'Region';
        detailValueEl.textContent = describeTarget(item.target, take.code);
        codePickerEl.hidden = !take.code || !firstRange || changing;
        if (codePickerEl.hidden) clearHoverAncestry();
        if (take.code && firstRange && !changing) {
          if (firstRange.pane !== activePaneId && codeSurfaceFor(take.code, firstRange.pane)) {
            activePaneId = firstRange.pane;
          }
          if (renderedSymbolsPane !== activePaneId) {
            rebuildSymbols(take, activePaneId);
          }
          for (const candidate of Array.from(codePanesEl.querySelectorAll<HTMLButtonElement>('button'))) {
            candidate.setAttribute('aria-pressed', String(candidate.dataset.pane === (activePaneId ?? '')));
          }

          const surface = codeSurfaceFor(take.code, activePaneId);
          const minLine = surface?.lines[0]?.line ?? 1;
          const maxLine = surface?.lines.at(-1)?.line ?? minLine;
          codeStartInput.min = codeEndInput.min = String(minLine);
          codeStartInput.max = codeEndInput.max = String(maxLine);
          const activePaneRange = firstRange.pane === activePaneId ? firstRange : undefined;
          if (focused !== codeStartInput) {
            codeStartInput.value = activePaneRange ? String(activePaneRange.startLine) : '';
          }
          if (focused !== codeEndInput) {
            codeEndInput.value = activePaneRange ? String(activePaneRange.endLine) : '';
          }
          for (const entry of symbolBindings) {
            if (entry.ownScope) delete entry.ownScope.dataset.selectedPath;
          }
          let matchedExact = false;
          for (const entry of symbolBindings) {
            const pressed = targets.includes(entry.target);
            entry.btn.setAttribute('aria-pressed', String(pressed));
            if (pressed) {
              matchedExact = true;
              for (const scope of entry.ancestorScopes) scope.dataset.selectedPath = 'true';
            }
          }
          if (!matchedExact && activePaneRange) {
            let enclosing: (typeof symbolBindings)[number] | undefined;
            let smallestSpan = Number.POSITIVE_INFINITY;
            for (const entry of symbolBindings) {
              const span = entry.endLine - entry.startLine;
              if (
                entry.startLine <= activePaneRange.startLine
                && entry.endLine >= activePaneRange.endLine
                && span < smallestSpan
              ) {
                enclosing = entry;
                smallestSpan = span;
              }
            }
            if (enclosing) {
              for (const scope of enclosing.ancestorScopes) scope.dataset.selectedPath = 'true';
              if (enclosing.ownScope) enclosing.ownScope.dataset.selectedPath = 'true';
            }
          }
        }
      } else {
        codePickerEl.hidden = true;
        const source = item.endMs - item.startMs;
        const outputAt = (ms: number) => derived.composition.outputAt(derived.frame.clipIndex, ms);
        const output = outputAt(item.endMs) - outputAt(item.startMs);
        if ('rate' in item) {
          for (const radio of rateInputs) radio.checked = Number(radio.value) === item.rate;
          element('span-source').textContent = seconds(source) + 's';
          element('span-output').textContent = seconds(output) + 's';
          detailLabelEl.textContent = 'Time saved';
          detailValueEl.textContent = seconds(source - output) + 's';
          const reasons = overriddenRealtimeReasons(item, protectedSpans);
          pacingWarningEl.hidden = reasons.length === 0;
          pacingWarningEl.textContent = reasons.length
            ? `Overrides realtime beat: ${reasons.join(', ')}`
            : '';
        } else {
          detailLabelEl.textContent = 'Duration';
          detailValueEl.textContent = output < source - 0.001
            ? time(source) + ' · ' + time(output) + ' to read'
            : time(source);
        }
      }

      if (focused !== startInput) startInput.value = seconds(item.startMs);
      if (focused !== endInput) endInput.value = seconds(item.endMs);

      const { min, max } = editableTrimLimits(clip, take, active.track, active.index);
      startInput.min = String(min / 1000);
      startInput.max = String((item.endMs - 1) / 1000);
      endInput.min = String((item.startMs + 1) / 1000);
      endInput.max = String(max / 1000);
      const edge = store.session.edge;
      const anchorKey = `${selKey}:${edge}:${item[edge]}`;
      if (lastAnchorClip !== clip || lastAnchorKey !== anchorKey) {
        lastAnchorClip = clip;
        lastAnchorKey = anchorKey;
        const markers = snapCells(clip, take, active, edge, { min, max }).filter(stop => !stop.edge);
        updateAnchors(markers, item[edge], edge);
      }
    },
  };
}
