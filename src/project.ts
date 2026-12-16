import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ClipSchema,
  CutManifestSchema,
  NameSchema,
  PinSchema,
  TakeSchema,
  previewLabel,
  type Take,
  type StudioProject,
  type CutManifest,
} from './schema.ts';
import { takeFor, validateCut } from './timeline.ts';

export const sampleRoot = fileURLToPath(new URL('../sample/', import.meta.url));
export const geist = new URL(import.meta.resolve('@fontsource-variable/geist/files/geist-latin-wght-normal.woff2'));

export class CutConflictError extends Error {
  readonly current: CutManifest;
  readonly revision: string;

  constructor(current: CutManifest, revision: string) {
    super('Cut changed on disk since this tab loaded.');
    this.name = 'CutConflictError';
    this.current = current;
    this.revision = revision;
  }
}

export interface ProjectStore {
  project: StudioProject;
  revision: string;
  mediaPath(pin: string): string;
  reload(): Promise<{ project: StudioProject; revision: string }>;
  save(input: unknown, expectedRevision?: string): Promise<{ cut: CutManifest; revision: string }>;
}

function cutRevision(cut: CutManifest) {
  return createHash('sha256').update(JSON.stringify(cut)).digest('hex').slice(0, 16);
}

async function file(root: string, ...parts: string[]) {
  const path = await realpath(join(root, ...parts));
  if (relative(await realpath(root), path).startsWith('..') || !(await stat(path)).isFile()) {
    throw new Error('Invalid take file');
  }

  return path;
}

async function loadTake(root: string, pin: string) {
  const parts = PinSchema.parse(pin).split('@');
  if (pin !== 'studio@example') {
    try {
      await stat(join(root, 'takes', ...parts));
      parts.unshift('takes');
    } catch (error) {
      // Older manually imported takes live directly under the project root.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  const read = async (name: string) => readFile(await file(root, ...parts, name), 'utf8');
  const rows = async (name: string) => (await read(name)).split(/\r?\n/).filter(Boolean)
    .map((row, index): unknown => {
      try {
        return JSON.parse(row);
      } catch {
        throw new Error(`Invalid JSON: ${pin}/${name}:${index + 1}`);
      }
    });

  const take = TakeSchema.parse({
    provenance: JSON.parse(await read('provenance.json')),
    events: await rows('events.jsonl'),
    bounds: await rows('bounds.jsonl'),
  });

  return { take, path: await file(root, ...parts, take.provenance.media) };
}

function initialClip(pin: string, take: Take, index: number) {
  const preview = take.provenance.buildTarget === 'internal-preview';
  const sample = pin === 'studio@example';

  return ClipSchema.parse({
    take: pin,
    boundary: preview ? previewLabel : sample ? 'Synthetic example' : null,
    tint: preview ? 'preview' : 'dark',
    chapter: index ? { title: pin.slice(0, 60), durationMs: 1400 } : undefined,
    ...(sample ? {
      captions: [{ startMs: 0, endMs: 2500, text: 'Choose a tracked region to highlight it.' }],
      spotlights: [{ startMs: 3000, endMs: 4700, target: 'review' }],
      compression: [{ startMs: 900, endMs: 2900, rate: 4 }],
    } : {}),
  });
}

async function readCut(path: string) {
  try {
    return CutManifestSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;

    throw error;
  }
}

export async function openProject(root: string, name: string, pins: string[] = []): Promise<ProjectStore> {
  const directory = join(root, 'cuts');
  const path = join(directory, `${NameSchema.parse(name)}.json`);
  const saved = await readCut(path);
  if (saved && pins.length) throw new Error('Cut already exists. Omit pins to reopen it.');

  const selected = saved?.clips.map(clip => clip.take) ?? (pins.length ? pins : ['studio@example']);
  const takes: Record<string, Take> = {};
  const media = new Map<string, string>();
  for (const pin of new Set(selected)) {
    const source = pin === 'studio@example' ? sampleRoot : root;
    const { take, path } = await loadTake(source, pin);
    takes[pin] = take;
    media.set(pin, path);
  }

  const cut = saved ?? CutManifestSchema.parse({
    schemaVersion: 1,
    clips: selected.map((pin, index) => initialClip(pin, takeFor(takes, pin), index)),
  });
  validateCut(cut, takes);

  const project = { name, takes, cut };
  let revision = cutRevision(cut);

  async function refreshFromDisk() {
    const onDisk = await readCut(path);
    if (!onDisk) return { project, revision };

    for (const pin of new Set(onDisk.clips.map(clip => clip.take))) {
      if (takes[pin]) continue;

      const source = pin === 'studio@example' ? sampleRoot : root;
      const loaded = await loadTake(source, pin);
      takes[pin] = loaded.take;
      media.set(pin, loaded.path);
    }

    validateCut(onDisk, takes);
    project.cut = onDisk;
    revision = cutRevision(onDisk);
    return { project, revision };
  }

  return {
    project,
    get revision() {
      return revision;
    },
    mediaPath(pin) {
      const path = media.get(pin);
      if (!path) throw new Error('Unknown media');

      return path;
    },
    reload: refreshFromDisk,
    async save(input, expectedRevision) {
      await refreshFromDisk();
      if (expectedRevision && expectedRevision !== revision) {
        throw new CutConflictError(project.cut, revision);
      }

      const next = CutManifestSchema.parse(input);
      validateCut(next, takes);

      await mkdir(directory, { recursive: true });
      const temporary = join(directory, `${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, JSON.stringify(next, null, 2) + '\n', { flag: 'wx' });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }

      project.cut = next;
      revision = cutRevision(next);
      return { cut: next, revision };
    },
  };
}
