import { CutManifestSchema, type CutManifest, type StudioProject } from '../src/core/index.ts';
import type { ProjectSnapshot, SaveCutResult, StudioClient } from '../src/studio-ui/client.ts';
import { loadDemoBundle, type DemoBundle } from './demo-data.ts';

const OPFS_DIR = 'cut-studio-playground';
const OPFS_CUT_FILE = 'site-demo.cut.json';

interface CutStorage {
  readonly label: string;
  read(): Promise<string | null>;
  write(json: string): Promise<void>;
  clear(): Promise<void>;
}

async function openCutStorage(): Promise<CutStorage> {
  if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.getDirectory === 'function') {
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(OPFS_DIR, { create: true });

      return {
        label: 'Save to OPFS',
        async read() {
          try {
            const handle = await dir.getFileHandle(OPFS_CUT_FILE);
            const file = await handle.getFile();
            return await file.text();
          } catch {
            return null;
          }
        },
        async write(json: string) {
          const handle = await dir.getFileHandle(OPFS_CUT_FILE, { create: true });
          const writable = await handle.createWritable();
          await writable.write(json);
          await writable.close();
        },
        async clear() {
          try {
            await dir.removeEntry(OPFS_CUT_FILE);
          } catch {
            // Ignore missing file on reset.
          }
        },
      };
    } catch {
      // Fall back to in-memory storage when OPFS is unavailable (e.g. private contexts).
    }
  }

  let memory: string | null = null;
  return {
    label: 'Save (session)',
    async read() {
      return memory;
    },
    async write(json: string) {
      memory = json;
    },
    async clear() {
      memory = null;
    },
  };
}

async function revisionFor(cut: CutManifest): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(cut));
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest).slice(0, 8))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return String(bytes.length);
}

function buildProject(bundle: DemoBundle, cut: CutManifest): StudioProject {
  const activeTakes: Record<string, DemoBundle['takes'][string]> = {};
  for (const clip of cut.clips) {
    const take = bundle.takes[clip.take];
    if (take) activeTakes[clip.take] = take;
  }

  return {
    name: bundle.name,
    cut,
    takes: activeTakes,
  };
}

export async function createPlaygroundClient(): Promise<StudioClient> {
  const [bundle, storage] = await Promise.all([loadDemoBundle(), openCutStorage()]);

  async function readCurrentCut(): Promise<CutManifest> {
    const stored = await storage.read();
    if (!stored) return structuredClone(bundle.defaultCut);
    try {
      const parsed = CutManifestSchema.parse(JSON.parse(stored));
      const validTakes = parsed.clips.every(clip => Boolean(bundle.takes[clip.take]));
      return validTakes ? parsed : structuredClone(bundle.defaultCut);
    } catch {
      return structuredClone(bundle.defaultCut);
    }
  }

  return {
    mode: 'sandbox',
    saveLabel: storage.label,

    async loadProject(): Promise<ProjectSnapshot> {
      const cut = await readCurrentCut();
      const revision = await revisionFor(cut);
      return {
        project: buildProject(bundle, cut),
        revision,
      };
    },

    async saveCut(cut: CutManifest): Promise<SaveCutResult> {
      const validated = CutManifestSchema.parse(cut);
      await storage.write(JSON.stringify(validated, null, 2));
      const revision = await revisionFor(validated);
      return { kind: 'saved', cut: validated, revision };
    },

    async listTakes() {
      return [...bundle.summaries];
    },

    async loadTake(pin: string) {
      const take = bundle.takes[pin];
      if (!take) throw new Error(`Unknown demo take: ${pin}`);
      return take;
    },

    mediaUrl(pin: string) {
      const url = bundle.mediaUrls[pin];
      if (!url) throw new Error(`Missing demo media URL for ${pin}`);
      return url;
    },

    async resetDemo(): Promise<ProjectSnapshot> {
      await storage.clear();
      const fresh = structuredClone(bundle.defaultCut);
      const revision = await revisionFor(fresh);
      return {
        project: buildProject(bundle, fresh),
        revision,
      };
    },
  };
}
