import {
  chapterOutline,
  describeTarget,
  editableTrimLimits,
  formatLineTarget,
  mediaDurationMs,
  palettes,
  parseLineTarget,
  renderOverlay,
  settledOpeningTime,
  takeMarkers,
  textLimits,
  type Clip,
  type Take,
} from '../../core/index.ts';
import { button, element, input, seconds, time } from '../dom.ts';
import { trackNames } from '../policy.ts';
import { selectedItem, type DerivedState } from '../state/derive.ts';
import { activeTool } from '../state/mode.ts';
import type { StudioStore } from '../state/store.ts';

export function mountInspector(store: StudioStore) {
  const spotBtn = element<HTMLButtonElement>('spotlights');
  const punchBtn = element<HTMLButtonElement>('punches');
  const addCaptionBtn = element<HTMLButtonElement>('add');
  const deleteBtn = element<HTMLButtonElement>('delete');
  const selectionSection = element('selection');
  const itemNameEl = element('item-name');
  const emptyEl = element('empty');
  const inspectorEl = element('inspector');
  const captionInput = input('caption');
  const detailEl = element('detail');
  const detailLabelEl = element('detail-label');
  const detailValueEl = element('detail-value');
  const codePickerEl = element('code-picker');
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

    const target = formatLineTarget(start, end);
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
    }, undefined, 'thumbnail-wash');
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

  function rebuildSymbols(take: Take) {
    lastCodeTake = take;
    codeSymbolsEl.replaceChildren();
    if (!take.code) return;

    for (const sym of take.code.symbols) {
      const target = formatLineTarget(sym.startLine, sym.endLine);
      const btn = button(codeSymbolsEl, sym.name, () => {
        const sel = store.session.selection;
        if (!sel) return;

        store.editClip(draft => {
          const targetItem = selectedItem(draft, sel);
          if ('target' in targetItem) targetItem.target = target;
        });
      });
      btn.dataset.target = target;
      btn.title = `${sym.kind} · L${sym.startLine}–${sym.endLine}`;
    }
  }

  return {
    update(derived: DerivedState) {
      const tool = activeTool(store.session.mode);
      if (tool) {
        document.body.dataset.tool = tool;
      } else {
        delete document.body.dataset.tool;
      }

      spotBtn.setAttribute('aria-pressed', String(tool === 'spotlights'));
      punchBtn.setAttribute('aria-pressed', String(tool === 'punches'));

      const { clip, take } = derived.activeClip;
      const duration = mediaDurationMs(take.media);
      addCaptionBtn.disabled = derived.frame.sourceMs >= duration;

      // Canvas controls
      const presentation = derived.presentation;
      if (document.activeElement !== boundaryInput || !presentation.editable.boundary) {
        boundaryInput.value = presentation.boundary ?? '';
      }
      boundaryInput.disabled = !presentation.editable.boundary;
      pillSwitch.checked = Boolean(presentation.boundary);
      pillSwitch.disabled = !presentation.editable.boundary;
      ringsSwitch.checked = clip.pressRings;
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
      if (document.activeElement !== chapterInput) {
        chapterInput.value = clip.chapter?.title ?? '';
      }
      if (document.activeElement !== subtitleInput) {
        subtitleInput.value = clip.chapter?.subtitle ?? '';
      }
      const openingDuration = clip.chapter?.durationMs ?? store.session.openingDuration;
      if (document.activeElement !== lengthInput) {
        lengthInput.value = String(openingDuration / 1000);
      }
      renderThumbnail(
        derived,
        document.activeElement === chapterInput ? chapterInput.value : clip.chapter?.title ?? '',
        document.activeElement === subtitleInput ? subtitleInput.value : clip.chapter?.subtitle ?? '',
      );

      if (lastAnchorTake !== take) rebuildAnchors(take);
      if (lastCodeTake !== take) rebuildSymbols(take);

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
      if ('text' in item && document.activeElement !== captionInput) {
        captionInput.value = item.text;
      }

      detailEl.hidden = 'text' in item;
      if ('target' in item) {
        detailLabelEl.textContent = 'Region';
        detailValueEl.textContent = describeTarget(item.target, take.code);
        codePickerEl.hidden = !take.code;
        if (take.code) {
          const range = parseLineTarget(item.target);
          const minLine = take.code.lines[0]?.line ?? 1;
          const maxLine = take.code.lines.at(-1)?.line ?? minLine;
          codeStartInput.min = codeEndInput.min = String(minLine);
          codeStartInput.max = codeEndInput.max = String(maxLine);
          if (document.activeElement !== codeStartInput) {
            codeStartInput.value = range ? String(range.startLine) : '';
          }
          if (document.activeElement !== codeEndInput) {
            codeEndInput.value = range ? String(range.endLine) : '';
          }
          for (const btn of Array.from(codeSymbolsEl.querySelectorAll<HTMLButtonElement>('button'))) {
            btn.setAttribute('aria-pressed', String(item.target === btn.dataset.target));
          }
        }
      } else {
        codePickerEl.hidden = true;
        if ('rate' in item) {
          detailLabelEl.textContent = 'Time saved';
          detailValueEl.textContent = time((item.endMs - item.startMs) * 0.75);
        }
      }

      if (document.activeElement !== startInput) startInput.value = seconds(item.startMs);
      if (document.activeElement !== endInput) endInput.value = seconds(item.endMs);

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
