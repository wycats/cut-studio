import {
  addTarget,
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
  removeTarget,
  takeMarkers,
  targetList,
  textLimits,
  type Clip,
  type Take,
} from '../../core/index.ts';
import { activeElement, button, element, input, seconds, time, toolHost } from '../dom.ts';
import { trackNames, type StageField } from '../policy.ts';
import { selectedItem, type DerivedState } from '../state/derive.ts';
import { activeTool } from '../state/mode.ts';
import type { StudioStore } from '../state/store.ts';

export function mountInspector(store: StudioStore, editText: (field: StageField) => void) {
  const spotBtn = element<HTMLButtonElement>('spotlights');
  const punchBtn = element<HTMLButtonElement>('punches');
  const deleteBtn = element<HTMLButtonElement>('delete');
  const selectionSection = element('selection');
  const itemNameEl = element('item-name');
  const emptyEl = element('empty');
  const inspectorEl = element('inspector');
  const detailEl = element('detail');
  const detailLabelEl = element('detail-label');
  const detailValueEl = element('detail-value');
  const pacingWarningEl = element('pacing-warning');
  const targetChipsEl = element('target-chips');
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
      });
    };
    label.append(radio, formatSpeedRate(rate));
    rates.append(label);
    return radio;
  });

  boundaryInput.maxLength = textLimits.boundary;

  let lastAnchorTake: Take | undefined;
  let lastCodeTake: Take | undefined;
  let activePaneId: string | undefined;
  let renderedSymbolsPane: string | undefined = '__unset__';
  let lastSelectionKey = '';

  for (const key of ['spotlights', 'punches'] as const) {
    element(key).onclick = () => {
      store.setTool(activeTool(store.session.mode) === key ? null : key);
    };
  }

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
    });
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
    if (!store.inTransaction) store.beginTransaction('inset');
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
    });
  }

  ringsSwitch.onchange = () => store.editClip(clip => {
    clip.pressRings = ringsSwitch.checked;
  });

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
  });

  boundaryInput.onchange = () => store.editClip(clip => {
    clip.boundary = boundaryInput.value || null;
  });

  function rebuildAnchors(take: Take) {
    lastAnchorTake = take;
    anchorsEl.replaceChildren();
    for (const { name, label: text, at } of takeMarkers(take)) {
      const snap = button(anchorsEl, text, () => {
        const sel = store.session.selection;
        if (sel && sel.track !== 'opening') store.trim(sel, store.session.edge, at);
      });
      snap.dataset.ms = String(at);
      snap.setAttribute('aria-label', name);

      const timestamp = document.createElement('small');
      timestamp.textContent = `${seconds(at)}s`;
      snap.append(timestamp);
    }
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
    codeSymbolsEl.replaceChildren();
    const surface = codeSurfaceFor(take.code, paneId);
    if (!surface) return;

    for (const sym of surface.symbols) {
      const target = formatLineTarget(sym.startLine, sym.endLine, undefined, undefined, paneId);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = sym.name;
      btn.onclick = event => {
        const sel = store.session.selection;
        if (!sel || sel.track === 'opening') return;

        store.editClip(draft => {
          const targetItem = selectedItem(draft, sel);
          if ('target' in targetItem) {
            targetItem.target = event.shiftKey ? addTarget(targetItem.target, target) : target;
          }
        });
      };
      btn.dataset.target = target;
      btn.title = `${sym.kind} · L${sym.startLine}–${sym.endLine} (Shift-click to add)`;
      codeSymbolsEl.append(btn);
    }
  }

  function renderTargetChips(
    track: 'spotlights' | 'punches',
    index: number,
    take: Take,
    targets: readonly string[],
  ) {
    targetChipsEl.replaceChildren();
    targetChipsEl.hidden = false;

    for (const [targetIndex, single] of targets.entries()) {
      const chip = document.createElement('span');
      chip.className = 'target-chip';
      const label = document.createElement('span');
      label.textContent = describeTarget(single, take.code);
      chip.append(label);

      if (targets.length > 1) {
        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.textContent = '×';
        removeBtn.setAttribute('aria-label', `Remove ${label.textContent}`);
        removeBtn.onclick = () => {
          store.editClip(
            draft => {
              const targetItem = draft[track][index];
              if (!targetItem) return;
              const next = removeTarget(targetItem.target, targetIndex);
              if (next) targetItem.target = next;
            },
            { selection: { track, index } },
          );
        };
        chip.append(removeBtn);
      }

      targetChipsEl.append(chip);
    }

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'add-target';
    addBtn.textContent = '+ Target';
    addBtn.title = 'Click a region or drag code to add another simultaneous target';
    addBtn.onclick = () => store.setTool(track, true);
    targetChipsEl.append(addBtn);
  }

  return {
    update(derived: DerivedState) {
      const tool = activeTool(store.session.mode);
      const host = toolHost();
      if (tool) {
        host.dataset.tool = tool;
      } else {
        delete host.dataset.tool;
      }

      spotBtn.setAttribute('aria-pressed', String(tool === 'spotlights'));
      punchBtn.setAttribute('aria-pressed', String(tool === 'punches'));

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

      if (lastAnchorTake !== take) rebuildAnchors(take);
      if (lastCodeTake !== take) rebuildCodePanes(take);

      // Selection inspector
      const active = derived.activeSelection;
      const opening = active?.track === 'opening';
      emptyEl.hidden = Boolean(active);
      emptyEl.textContent = tool
        ? `${trackNames[tool]} — click a region on the stage.`
        : 'Select an item on Stage or Tracks.';
      inspectorEl.hidden = !active || opening;
      openingInspector.hidden = !opening;
      deleteBtn.hidden = !active;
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
      if ('target' in item && (active.track === 'spotlights' || active.track === 'punches')) {
        const targets = targetList(item.target);
        detailLabelEl.textContent = targets.length > 1 ? 'Targets' : 'Region';
        detailValueEl.textContent = describeTarget(item.target, take.code);
        renderTargetChips(active.track, active.index, take, targets);

        codePickerEl.hidden = !take.code;
        if (take.code) {
          const firstRange = targets.map(parseLineTarget).find(Boolean);
          if (firstRange && firstRange.pane !== activePaneId && codeSurfaceFor(take.code, firstRange.pane)) {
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
          const activePaneRange = targets.map(parseLineTarget).find(r => r && r.pane === activePaneId);
          if (focused !== codeStartInput) {
            codeStartInput.value = activePaneRange ? String(activePaneRange.startLine) : '';
          }
          if (focused !== codeEndInput) {
            codeEndInput.value = activePaneRange ? String(activePaneRange.endLine) : '';
          }
          for (const btn of Array.from(codeSymbolsEl.querySelectorAll<HTMLButtonElement>('button'))) {
            btn.setAttribute('aria-pressed', String(targets.includes(btn.dataset.target ?? '')));
          }
        }
      } else {
        targetChipsEl.hidden = true;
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
      const edgeLabel = edge === 'startMs' ? 'Snap start' : 'Snap end';
      anchorsEl.setAttribute('aria-label', edgeLabel);
      for (const snap of Array.from(anchorsEl.querySelectorAll<HTMLButtonElement>('button'))) {
        const tMs = Number(snap.dataset.ms);
        snap.title = `${edgeLabel} to ${seconds(tMs)}s`;
        snap.disabled = edge === 'startMs'
          ? tMs < min || tMs >= item.endMs
          : tMs <= item.startMs || tMs > max;
        snap.setAttribute('aria-pressed', String(tMs === item[edge]));
      }
    },
  };
}
