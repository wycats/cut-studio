import { element } from '../dom.ts';
import type { DerivedState } from '../state/derive.ts';
import type { PersistenceController } from '../state/persistence.ts';
import type { StudioStore } from '../state/store.ts';

export function mountHeader(store: StudioStore, persistence: PersistenceController) {
  const nameEl = element('name');
  const statusEl = element('status');
  const conflictEl = element('conflict');
  const reloadBtn = element<HTMLButtonElement>('reload-theirs');
  const overwriteBtn = element<HTMLButtonElement>('overwrite-mine');
  const undoBtn = element<HTMLButtonElement>('undo');
  const redoBtn = element<HTMLButtonElement>('redo');
  const saveBtn = element<HTMLButtonElement>('save');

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
      saveBtn.disabled = store.doc.saveInFlight;
      if (resetBtn) resetBtn.disabled = store.doc.saveInFlight;
    },
  };
}
