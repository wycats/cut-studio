import {
  canvas,
  subtitleLeading,
  type OverlayLayoutMetrics,
} from '../../core/index.ts';
import { activeElement, element, focusStagePart } from '../dom.ts';
import { fieldMaxLength, stageFields, type StageField } from '../policy.ts';
import type { DerivedState } from '../state/derive.ts';
import { activeTool, isPlaying } from '../state/mode.ts';
import type { StudioStore } from '../state/store.ts';

export function mountTextFields(store: StudioStore) {
  const overlay = element('overlay');
  const editor = element<HTMLTextAreaElement>('stage-text');
  const addOnStage = element('add-on-stage');
  const addSubtitle = element('add-subtitle');

  let finishing = false;
  let origin: HTMLElement | null = null;
  let lastEditingField: StageField | null = null;

  function start(field: StageField) {
    const active = activeElement();
    if (active instanceof HTMLElement) active.blur();
    if (activeTool(store.session.mode)) store.setTool(null);
    if (isPlaying(store.session.mode)) store.seek(store.derived.frame.outputMs);
    if (!store.startText(field)) return;
    origin = active instanceof HTMLElement ? active : null;

    editor.focus();
    editor.select();
  }

  function finish(commit: boolean, restoreFocus = false) {
    if (finishing || !store.session.textDraft) return;

    finishing = true;
    let result: { field: StageField; committed: boolean } | null = null;
    try {
      editor.hidden = true;
      if (activeElement() === editor) editor.blur();
      result = store.finishText(commit);
    } finally {
      finishing = false;
    }

    if (restoreFocus && result && !focusStagePart(overlay, `field:${result.field}`)) {
      const fallback = result.field === 'chapter' ? element('add-opening')
        : result.field === 'subtitle' ? addSubtitle : addOnStage;
      (origin?.isConnected && origin !== document.body && !origin.hidden ? origin : fallback).focus({ preventScroll: true });
    }
    origin = null;
  }

  addOnStage.onclick = () => start('caption');
  addSubtitle.onmousedown = event => event.preventDefault();
  addSubtitle.onclick = () => start('subtitle');

  editor.onbeforeinput = event => {
    // Delete a character, not the layout break, at either end of a wrapped line.
    const { selectionStart: caret, selectionEnd, value } = editor;
    if (caret !== selectionEnd || event.isComposing) return;

    if (event.inputType === 'deleteContentBackward' && value[caret - 1] === '\n') {
      editor.setSelectionRange(caret - 1, caret - 1);
    } else if (event.inputType === 'deleteContentForward' && value[caret] === '\n') {
      editor.setSelectionRange(caret + 1, caret + 1);
    }
  };

  editor.oninput = () => {
    store.previewText(editor.value);
  };

  editor.onblur = () => finish(true, false);

  editor.onkeydown = event => {
    if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;

    event.preventDefault();
    finish(event.key === 'Enter', true);
  };

  function positionEditor(field: StageField, labels: OverlayLayoutMetrics) {
    const { x, y, size, width, anchor, weight } = labels[field];
    const subtitle = field === 'subtitle';
    const leading = subtitle ? subtitleLeading : 1.2;
    const second = subtitle && labels.second;
    const cleanText = store.session.textDraft?.text ?? editor.value.replaceAll('\n', '');
    const value = second ? `${labels.subtitle.text}\n${second}` : cleanText;

    if (editor.value !== value) {
      const caret = editor.value.slice(0, editor.selectionStart).replaceAll('\n', '').length;
      editor.value = value;
      const offset = second && caret > labels.subtitle.text.length ? caret + 1 : caret;
      editor.setSelectionRange(offset, offset);
    }

    editor.maxLength = fieldMaxLength[field] + (second ? 1 : 0);
    editor.style.fontWeight = String(weight);
    editor.style.letterSpacing = field === 'chapter' ? (labels.chapter.tracking ?? '') : '';
    editor.style.textAlign = anchor === 'start' ? 'left' : 'center';
    editor.style.transform = anchor === 'start' ? '' : 'translateX(-50%)';
    editor.style.left = `${x / canvas.width * 100}%`;
    editor.style.top = `${(y - size * leading / 2) / canvas.height * 100}%`;
    editor.style.fontSize = `${size / canvas.width * 100}cqw`;
    editor.style.lineHeight = String(leading);
    editor.style.height = `${leading * (second ? 2 : 1)}em`;
    editor.style.maxWidth = `${width / canvas.width * 100}%`;
    editor.style.width = subtitle ? editor.style.maxWidth : '';
  }

  function update(derived: DerivedState, labels: OverlayLayoutMetrics) {
    const mode = store.session.mode;
    const tool = activeTool(mode);
    const playing = isPlaying(mode);
    const view = derived.stageView;
    addOnStage.hidden = Boolean(tool) || playing || !derived.canEditSource || Boolean(view.caption);
    addSubtitle.hidden = Boolean(tool) || playing || !view.chapter || Boolean(view.chapterSubtitle) ||
      !derived.activeClip.clip.chapter?.title.trim();

    addOnStage.style.height = `${labels.gutter / canvas.height * 100}%`;
    addOnStage.style.fontSize = `${labels.caption.size / canvas.width * 100}cqw`;

    const { x, y, size, anchor } = labels.subtitle;
    addSubtitle.style.left = `${x / canvas.width * 100}%`;
    addSubtitle.style.top = `${y / canvas.height * 100}%`;
    addSubtitle.style.fontSize = `${size * 0.85 / canvas.width * 100}cqw`;
    addSubtitle.style.translate = anchor === 'start' ? '' : '-50%';

    const draft = store.session.textDraft;
    if (!draft) {
      if (!editor.hidden) editor.hidden = true;
      lastEditingField = null;
      return;
    }

    if (lastEditingField !== draft.field) {
      lastEditingField = draft.field;
      editor.setAttribute('aria-label', `${stageFields[draft.field]} on stage`);
      editor.placeholder = draft.field === 'chapter'
        ? 'Chapter title…'
        : draft.field === 'subtitle'
          ? 'Subtitle…'
          : draft.field === 'boundary'
            ? 'Boundary…'
            : 'Type caption…';
    }
    editor.hidden = false;
    positionEditor(draft.field, labels);
  }

  return {
    start,
    finish,
    update,
  };
}
