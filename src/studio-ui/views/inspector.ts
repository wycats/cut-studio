import {
  addTarget,
  chapterOutline,
  clipSourceDurationMs,
  codePanes,
  codeSurfaceFor,
  describeTarget,
  editableTrimLimits,
  formatLineTarget,
  intervalAtPlayhead,
  overriddenRealtimeReasons,
  palettes,
  parseLineTarget,
  removeTarget,
  renderOverlay,
  settledOpeningTime,
  takeMarkers,
  targetList,
  textLimits,
  type Clip,
  type Take,
} from '../../core/index.ts';
import { activeElement, button, element, input, seconds, time, toolHost } from '../dom.ts';
import { trackNames } from '../policy.ts';
import { selectedItem, type DerivedState } from '../state/derive.ts';
import { activeTool } from '../state/mode.ts';
import type { StudioStore } from '../state/store.ts';

export function mountInspector(store: StudioStore) {
  const spotBtn = element<HTMLButtonElement>('spotlights');
  const punchBtn = element<HTMLButtonElement>('punches');
  const addCaptionBtn = element<HTMLButtonElement>('add');
  const addSpeedBtn = element<HTMLButtonElement>('add-speed');
  const deleteBtn = element<HTMLButtonElement>('delete');
  const selectionSection = element('selection');
  const itemNameEl = element('item-name');
  const emptyEl = element('empty');
  const inspectorEl = element('inspector');
  const captionInput = input('caption');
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

  const showOpeningBtn = element<HTMLButtonElement>('show');
  const chapterInput = input('chapter');
  const subtitleInput = input('subtitle');
  const lengthInput = input('length');

  captionInput.maxLength = textLimits.caption;
  chapterInput.maxLength = textLimits.chapterTitle;
  subtitleInput.maxLength = textLimits.chapterSubtitle;
  boundaryInput.maxLength = textLimits.boundary;

  let lastAnchorTake: Take | undefined;
  let lastCodeTake: Take | undefined;
  let activePaneId: string | undefined;
  let renderedSymbolsPane: string | undefined = '__unset__';
  let lastSelectionKey = '';
  let lastThumbnailSvg = '';

  for (const key of ['spotlights', 'punches'] as const) {
    element(key).onclick = () => {
      store.setTool(activeTool(store.session.mode) === key ? null : key);
    };
  }

  addCaptionBtn.onclick = () => {
    store.setTool(null);
    const { next, span } = store.captionAtPlayhead();
    if (span) {
      const added = store.editClip(
        clip => {
          clip.captions.splice(next.index, 0, { ...span, text: 'New caption' });
        },
        { selection: next, edge: 'startMs' },
      );
      if (!added) return;
    }

    store.select(next, 'startMs', true);
    captionInput.focus();
    captionInput.select();
  };

  addSpeedBtn.onclick = () => {
    store.setTool(null);
    const { next, span } = store.compressionAtPlayhead();
    if (span) {
      store.accelerate(span);
    } else if (store.derived.activeClip.clip.compression[next.index]) {
      store.select(next, 'startMs', true);
    }
  };

  deleteBtn.onclick = () => store.removeSelection();

  captionInput.onchange = () => {
    const sel = store.session.selection;
    if (!sel) return;

    store.editClip(clip => {
      const item = selectedItem(clip, sel);
      if ('text' in item) item.text = captionInput.value;
    });
  };

  function commitCodeLines() {
    const sel = store.session.selection;
    if (!sel) return;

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
      if (sel) store.trim(sel, prop, Math.round(input(prop).valueAsNumber * 1000));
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

  function renderThumbnail(derived: DerivedState, liveTitle?: string, liveSubtitle?: string) {
    const title = (liveTitle ?? chapterInput.value).trim();
    const subtitleText = (liveSubtitle ?? subtitleInput.value).trim() || null;
    showOpeningBtn.disabled = !title;
    subtitleInput.disabled = !title;
    if (!title) {
      lastThumbnailSvg = '';
      showOpeningBtn.textContent = 'No opening';
      return;
    }

    const svg = renderOverlay({
      ...derived.frame,
      boundary: derived.presentation.boundary,
      tint: derived.presentation.tint,
      chapter: title,
      chapterSubtitle: subtitleText,
      toc: chapterOutline(store.doc.cut, derived.frame.clipIndex, title),
      chapterOpacity: 1,
    }, 'thumbnail-wash', 'thumbnail-product');
    if (svg !== lastThumbnailSvg) {
      lastThumbnailSvg = svg;
      showOpeningBtn.innerHTML = svg;
    }
  }

  chapterInput.oninput = subtitleInput.oninput = () => {
    renderThumbnail(store.derived, chapterInput.value, subtitleInput.value);
  };

  chapterInput.onchange = subtitleInput.onchange = lengthInput.onchange = () => {
    const title = chapterInput.value;
    const subtitle = subtitleInput.value.trim() || undefined;
    const durationMs = Math.round(lengthInput.valueAsNumber * 1000);
    if (!title && !store.derived.activeClip.clip.chapter) {
      if (durationMs >= 34) store.setOpeningDuration(durationMs);
      lengthInput.value = String(store.session.openingDuration / 1000);
      return;
    }

    store.editClip(clip => {
      clip.chapter = title ? { title, subtitle, durationMs } : undefined;
    });
  };

  showOpeningBtn.onclick = () => {
    const { offset, clip } = store.derived.activeClip;
    store.seek(offset + settledOpeningTime(clip));
  };

  function rebuildAnchors(take: Take) {
    lastAnchorTake = take;
    anchorsEl.replaceChildren();
    for (const { name, label: text, at } of takeMarkers(take)) {
      const snap = button(anchorsEl, text, () => {
        const sel = store.session.selection;
        if (sel) store.trim(sel, store.session.edge, at);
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
        if (!sel) return;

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
      addCaptionBtn.disabled = derived.frame.sourceMs >= duration;
      const canAddAdHocSpeed = take.media.kind === 'video' && pacing !== 'strict';
      const insideCompression = Boolean(intervalAtPlayhead(clip.compression, derived.frame.sourceMs));
      addSpeedBtn.hidden = !canAddAdHocSpeed;
      addSpeedBtn.disabled = !canAddAdHocSpeed || insideCompression || derived.frame.sourceMs >= duration;

      // Canvas controls
      const presentation = derived.presentation;
      const focused = activeElement();
      if (focused !== boundaryInput || !presentation.editable.boundary) {
        boundaryInput.value = presentation.boundary ?? '';
      }
      boundaryInput.disabled = !presentation.editable.boundary;
      pillSwitch.checked = Boolean(presentation.boundary);
      pillSwitch.disabled = !presentation.editable.boundary;
      ringsSwitch.checked = clip.pressRings;
      stillDurationRow.hidden = take.media.kind !== 'still';
      if (take.media.kind === 'still' && focused !== stillDurationInput) {
        stillDurationInput.value = seconds(duration);
      }
      for (const tile of tints) {
        tile.disabled = !presentation.editable.tint;
        tile.setAttribute('aria-pressed', String(tile.value === presentation.tint));
      }

      const insetPercent = Number((store.doc.cut.inset * 100).toFixed(1));
      insetInput.value = String(insetPercent);
      percentEl.textContent = `${insetPercent}%`;
      tintGroup.style.setProperty('--fit', `${insetPercent}%`);
      for (const preset of presets) {
        preset.setAttribute('aria-pressed', String(Number(preset.value) === insetPercent));
      }

      // Opening card controls
      if (focused !== chapterInput) {
        chapterInput.value = clip.chapter?.title ?? '';
      }
      if (focused !== subtitleInput) {
        subtitleInput.value = clip.chapter?.subtitle ?? '';
      }
      const openingDuration = clip.chapter?.durationMs ?? store.session.openingDuration;
      if (focused !== lengthInput) {
        lengthInput.value = String(openingDuration / 1000);
      }
      renderThumbnail(
        derived,
        focused === chapterInput ? chapterInput.value : clip.chapter?.title ?? '',
        focused === subtitleInput ? subtitleInput.value : clip.chapter?.subtitle ?? '',
      );

      if (lastAnchorTake !== take) rebuildAnchors(take);
      if (lastCodeTake !== take) rebuildCodePanes(take);

      // Selection inspector
      const active = derived.activeSelection;
      emptyEl.hidden = Boolean(active);
      emptyEl.textContent = tool
        ? `${trackNames[tool]} — click a region on the stage.`
        : 'Select a bar to edit it or drag its edges to trim.';
      inspectorEl.hidden = !active;
      deleteBtn.hidden = !active;
      itemNameEl.textContent = active ? trackNames[active.track] : 'Inspector';
      selectionSection.dataset.track = active?.track ?? '';

      const selKey = active ? `${derived.frame.clipIndex}:${active.track}:${active.index}` : '';
      if (selKey && selKey !== lastSelectionKey && !store.inTransaction) {
        selectionSection.scrollIntoView({ block: 'nearest' });
      }
      lastSelectionKey = selKey;

      if (!active) return;

      const item = selectedItem(clip, active);
      captionInput.hidden = !('text' in item);
      if ('text' in item && focused !== captionInput) {
        captionInput.value = item.text;
      }

      detailEl.hidden = 'text' in item;
      if ('target' in item && (active.track === 'spotlights' || active.track === 'punches')) {
        pacingWarningEl.hidden = true;
        pacingWarningEl.textContent = '';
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
        if ('rate' in item) {
          detailLabelEl.textContent = 'Time saved';
          detailValueEl.textContent = time((item.endMs - item.startMs) * 0.75);
          const reasons = overriddenRealtimeReasons(item, protectedSpans);
          pacingWarningEl.hidden = reasons.length === 0;
          pacingWarningEl.textContent = reasons.length
            ? `Overrides realtime beat: ${reasons.join(', ')}`
            : '';
        } else {
          pacingWarningEl.hidden = true;
          pacingWarningEl.textContent = '';
        }
      }

      if (focused !== startInput) startInput.value = seconds(item.startMs);
      if (focused !== endInput) endInput.value = seconds(item.endMs);

      const { min, max } = editableTrimLimits(clip, take, active.track, active.index);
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
