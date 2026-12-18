import { CutManifestSchema, StudioProjectSchema } from '../../core/index.ts';
import type { StudioStore } from './store.ts';

export interface PersistenceController {
  save(overwriteConflict?: boolean): Promise<void>;
  reloadFromDisk(): Promise<void>;
  reloadConflict(): Promise<void>;
  dispose(): void;
}

export function setupPersistence(store: StudioStore): PersistenceController {
  let syncInFlight = false;

  function canAutoReload(): boolean {
    return (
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
      const headers: Record<string, string> = {};
      if (previousRevision) headers['If-None-Match'] = `"${previousRevision}"`;

      const res = await fetch('/api/project', { headers });
      if (res.status === 304 || !res.ok) return;

      const nextRevision = res.headers.get('etag')?.replace(/^"|"$/g, '') ?? '';
      if (!nextRevision || nextRevision === store.doc.revision) return;

      const nextProject = StudioProjectSchema.parse(await res.json());
      if (previousRevision !== store.doc.revision || !canAutoReload()) return;

      store.applyExternalProject(nextProject, nextRevision, 'Reloaded from disk');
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
      const res = await fetch('/api/project');
      if (res.ok) {
        const nextRevision = res.headers.get('etag')?.replace(/^"|"$/g, '') ?? conflict.revision;
        const nextProject = StudioProjectSchema.parse(await res.json());
        store.applyExternalProject(nextProject, nextRevision, 'Reloaded from disk');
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
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (matchRevision) headers['If-Match'] = `"${matchRevision}"`;

      const response = await fetch('/api/cut', {
        method: 'PUT',
        headers,
        body: current,
      });

      if (response.status === 409) {
        const etagRevision = response.headers.get('etag')?.replace(/^"|"$/g, '') ?? '';
        let diskCut = store.doc.cut;
        let diskRevision = etagRevision;
        let message = 'File changed on disk — choose Reload theirs or Overwrite with mine.';
        try {
          const payload = await response.json() as {
            message?: string;
            cut?: unknown;
            revision?: string;
          };
          if (payload.cut) diskCut = CutManifestSchema.parse(payload.cut);
          if (payload.revision) diskRevision = payload.revision;
          if (payload.message) message = `${payload.message} — choose an action.`;
        } catch {
          // Keep fallback message when body is unavailable.
        }
        store.setConflict({ message, cut: diskCut, revision: diskRevision });
        return;
      }

      if (!response.ok) throw new Error(await response.text());

      const nextRevision = response.headers.get('etag')?.replace(/^"|"$/g, '') ?? store.doc.revision;
      store.markSaved(current, nextRevision);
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
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onVisibility);
  const timer = window.setInterval(() => {
    if (document.visibilityState === 'visible') void syncFromDisk();
  }, 2000);

  return {
    save,
    reloadFromDisk: syncFromDisk,
    reloadConflict,
    dispose() {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(timer);
    },
  };
}
