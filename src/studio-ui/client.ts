import {
  CutManifestSchema,
  StudioProjectSchema,
  TakeSchema,
  TakeSummarySchema,
  type CutManifest,
  type StudioProject,
  type Take,
  type TakeSummary,
} from '../core/index.ts';

export interface ProjectSnapshot {
  project: StudioProject;
  revision: string;
}

export type SaveCutResult =
  | { kind: 'saved'; cut: CutManifest; revision: string }
  | { kind: 'conflict'; cut: CutManifest; revision: string; message: string };

export interface StudioClient {
  readonly mode: 'disk' | 'sandbox';
  readonly saveLabel?: string;
  loadProject(ifNoneMatch?: string): Promise<ProjectSnapshot | 'not-modified'>;
  saveCut(cut: CutManifest, expectedRevision?: string): Promise<SaveCutResult>;
  listTakes(signal?: AbortSignal): Promise<TakeSummary[]>;
  loadTake(pin: string): Promise<Take>;
  mediaUrl(pin: string): string;
  resetDemo?(): Promise<ProjectSnapshot>;
}

export const httpStudioClient: StudioClient = {
  mode: 'disk',

  async loadProject(ifNoneMatch) {
    const headers: Record<string, string> = {};
    if (ifNoneMatch) headers['If-None-Match'] = `"${ifNoneMatch}"`;

    const response = await fetch('/api/project', { headers });
    if (response.status === 304) return 'not-modified';
    if (!response.ok) throw new Error(await response.text());

    const revision = response.headers.get('etag')?.replace(/^"|"$/g, '') ?? '';
    const project = StudioProjectSchema.parse(await response.json());
    return { project, revision };
  },

  async saveCut(cut, expectedRevision) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (expectedRevision) headers['If-Match'] = `"${expectedRevision}"`;

    const response = await fetch('/api/cut', {
      method: 'PUT',
      headers,
      body: JSON.stringify(cut),
    });

    if (response.status === 409) {
      const etagRevision = response.headers.get('etag')?.replace(/^"|"$/g, '') ?? '';
      let diskCut = cut;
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

      return { kind: 'conflict', cut: diskCut, revision: diskRevision, message };
    }

    if (!response.ok) throw new Error(await response.text());

    const nextRevision = response.headers.get('etag')?.replace(/^"|"$/g, '') ?? expectedRevision ?? '';
    const savedCut = CutManifestSchema.parse(await response.json());
    return { kind: 'saved', cut: savedCut, revision: nextRevision };
  },

  async listTakes(signal) {
    const response = await fetch('/api/takes', signal ? { signal } : undefined);
    if (!response.ok) throw new Error('Library unavailable');

    return TakeSummarySchema.array().parse(await response.json());
  },

  async loadTake(pin) {
    const response = await fetch(`/api/takes/${encodeURIComponent(pin)}`);
    if (!response.ok) throw new Error('Take unavailable');

    return TakeSchema.parse(await response.json());
  },

  mediaUrl(pin) {
    return `/media/${pin}`;
  },
};
