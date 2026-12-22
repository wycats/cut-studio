import { httpStudioClient, type StudioClient } from '../client.ts';
import type { StudioStore } from './store.ts';

export interface PersistenceController {
  readonly saveLabel: string;
  readonly canReset: boolean;
  save(overwriteConflict?: boolean): Promise<void>;
  reloadFromDisk(): Promise<void>;
  reloadConflict(): Promise<void>;
  resetDemo(): Promise<void>;
  dispose(): void;
}

export function setupPersistence(
  store: StudioStore,
  client: StudioClient = httpStudioClient,
): PersistenceController {
  let syncInFlight = false;

  function canAutoReload(): boolean {
    return (
      client.mode === 'disk' &&
      store.session.mode.kind === 'idle' &&
      !store.inTransaction &&
      !store.doc.saveInFlight &&
      !store.doc.conflict &&
      !store.derived.dirty
    );
  }

  async function syncFromDisk(): Promise<void> {
    if (syncInFlight || !canAutoReload()) return;

    const previousRevision = store.doc.revision;
    syncInFlight = true;
    try {
      const result = await client.loadProject(previousRevision || undefined);
      if (result === 'not-modified') return;
      if (!result.revision || result.revision === store.doc.revision) return;
      if (previousRevision !== store.doc.revision || !canAutoReload()) return;

      store.applyExternalProject(result.project, result.revision, 'Reloaded from disk');
    } catch {
      // Ignore transient reload errors while polling.
    } finally {
      syncInFlight = false;
    }
  }

  async function reloadConflict(): Promise<void> {
    const conflict = store.doc.conflict;
    if (!conflict) return;

    try {
      const result = await client.loadProject();
      if (result !== 'not-modified') {
        store.applyExternalProject(result.project, result.revision || conflict.revision, 'Reloaded from disk');
        return;
      }
    } catch {
      // Fall back to the cut already returned in the 409 response body.
    }

    store.applyExternalProject(
      { name: store.doc.name, cut: conflict.cut, takes: store.doc.takes },
      conflict.revision,
      'Reloaded from disk',
    );
  }

  async function save(overwriteConflict = false): Promise<void> {
    if (store.doc.saveInFlight) return;

    store.finishText(true);
    const current = JSON.stringify(store.doc.cut);
    const matchRevision = overwriteConflict && store.doc.conflict
      ? store.doc.conflict.revision
      : store.doc.revision;

    store.setSaveInFlight(true);
    try {
      const result = await client.saveCut(store.doc.cut, matchRevision || undefined);
      if (result.kind === 'conflict') {
        store.setConflict({
          message: result.message,
          cut: result.cut,
          revision: result.revision,
        });
        return;
      }

      store.markSaved(current, result.revision);
    } catch (error) {
      store.setErrorStatus(String(error));
    } finally {
      store.setSaveInFlight(false);
    }
  }

  async function resetDemo(): Promise<void> {
    if (!client.resetDemo || store.doc.saveInFlight) return;

    store.finishText(false);
    store.setSaveInFlight(true);
    try {
      const snapshot = await client.resetDemo();
      store.applyExternalProject(snapshot.project, snapshot.revision, 'Reset demo cut');
    } catch (error) {
      store.setErrorStatus(String(error));
    } finally {
      store.setSaveInFlight(false);
    }
  }

  const onFocus = () => {
    void syncFromDisk();
  };
  const onVisibility = () => {
    if (document.visibilityState === 'visible') void syncFromDisk();
  };

  let timer: number | undefined;
  if (client.mode === 'disk') {
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void syncFromDisk();
    }, 2000);
  }

  return {
    saveLabel: client.saveLabel ?? 'Save cut',
    canReset: Boolean(client.resetDemo),
    save,
    reloadFromDisk: syncFromDisk,
    reloadConflict,
    resetDemo,
    dispose() {
      if (client.mode !== 'disk') return;
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      if (timer !== undefined) window.clearInterval(timer);
    },
  };
}
