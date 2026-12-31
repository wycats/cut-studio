import { element } from '../dom.ts';
import type { DerivedState } from '../state/derive.ts';
import type { PersistenceController } from '../state/persistence.ts';
import type { StudioStore } from '../state/store.ts';

const stageActionStorageKey = 'cut-studio.stage-action-labels';
type StageActionStyle = 'labels' | 'icons';

function readStageActionStyle(): StageActionStyle {
  try {
    return window.localStorage.getItem(stageActionStorageKey) === 'icons' ? 'icons' : 'labels';
  } catch {
    return 'labels';
  }
}

function writeStageActionStyle(style: StageActionStyle): void {
  try {
    window.localStorage.setItem(stageActionStorageKey, style);
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

export function mountHeader(store: StudioStore, persistence: PersistenceController) {
  const nameEl = element('name');
  const statusEl = element('status');
  const conflictEl = element('conflict');
  const reloadBtn = element<HTMLButtonElement>('reload-theirs');
  const overwriteBtn = element<HTMLButtonElement>('overwrite-mine');
  const undoBtn = element<HTMLButtonElement>('undo');
  const redoBtn = element<HTMLButtonElement>('redo');
  const saveBtn = element<HTMLButtonElement>('save');
  const targetsEl = element('targets');
  const actionStyleRadios = Array.from(
    element('stage-action-style').querySelectorAll<HTMLInputElement>('input[name=stage-actions]'),
  );

  function applyStageActionStyle(style: StageActionStyle, persist: boolean) {
    targetsEl.dataset.stageActions = style;
    for (const radio of actionStyleRadios) {
      radio.checked = radio.value === style;
    }
    if (persist) writeStageActionStyle(style);
  }

  applyStageActionStyle(readStageActionStyle(), false);
  for (const radio of actionStyleRadios) {
    radio.onchange = () => {
      if (radio.checked) applyStageActionStyle(radio.value === 'icons' ? 'icons' : 'labels', true);
    };
  }

  nameEl.textContent = store.doc.name;
  saveBtn.textContent = persistence.saveLabel;

  let resetBtn: HTMLButtonElement | undefined;
  if (persistence.canReset) {
    resetBtn = document.createElement('button');
    resetBtn.id = 'reset-demo';
    resetBtn.textContent = 'Reset demo';
    resetBtn.title = 'Restore initial demo cut';
    resetBtn.onclick = () => {
      void persistence.resetDemo();
    };
    saveBtn.before(resetBtn);
  }

  undoBtn.onclick = () => store.undo();
  redoBtn.onclick = () => store.redo();
  saveBtn.onclick = () => {
    void persistence.save(false);
  };
  reloadBtn.onclick = () => {
    void persistence.reloadConflict();
  };
  overwriteBtn.onclick = () => {
    void persistence.save(true);
  };

  return {
    update(derived: DerivedState) {
      statusEl.textContent = derived.statusText;
      const hasConflict = store.doc.conflict !== null;
      conflictEl.hidden = !hasConflict;
      reloadBtn.disabled = store.doc.saveInFlight;
      overwriteBtn.disabled = store.doc.saveInFlight;
      undoBtn.disabled = !derived.canUndo;
      redoBtn.disabled = !derived.canRedo;
      const undoText = derived.undoLabel ? `Undo ${derived.undoLabel}` : 'Undo';
      const redoText = derived.redoLabel ? `Redo ${derived.redoLabel}` : 'Redo';
      undoBtn.title = `${undoText} (⌘/Ctrl+Z)`;
      redoBtn.title = `${redoText} (⌘/Ctrl+Shift+Z)`;
      if (derived.undoLabel) undoBtn.setAttribute('aria-description', derived.undoLabel);
      else undoBtn.removeAttribute('aria-description');
      if (derived.redoLabel) redoBtn.setAttribute('aria-description', derived.redoLabel);
      else redoBtn.removeAttribute('aria-description');
      saveBtn.disabled = store.doc.saveInFlight;
      if (resetBtn) resetBtn.disabled = store.doc.saveInFlight;
    },
  };
}
