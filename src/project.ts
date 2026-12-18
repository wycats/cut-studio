import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initialClip, sceneTitle } from './clips.ts';
import {
  CutManifestSchema,
  NameSchema,
  PinSchema,
  TakeProvenanceSchema,
  TakeSchema,
  type Take,
  type TakeSummary,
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

interface TakeMedia {
  path: string;
  media: TakeSummary['media'];
}

export interface ProjectStore {
  project: StudioProject;
  revision: string;
  listTakes(): Promise<TakeSummary[]>;
  loadTake(pin: string): Promise<Take>;
  mediaPath(pin: string): string;
  mediaFor(pin: string): Promise<TakeMedia>;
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

  let code: unknown;
  try {
    code = JSON.parse(await read('code.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const take = TakeSchema.parse({
    provenance: JSON.parse(await read('provenance.json')),
    events: await rows('events.jsonl'),
    bounds: await rows('bounds.jsonl'),
    ...(code !== undefined ? { code } : {}),
  });

  return { take, path: await file(root, ...parts, take.provenance.media) };
}

async function directories(path: string) {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries.filter(entry => entry.isDirectory() && NameSchema.safeParse(entry.name).success)
      .map(entry => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];

    throw error;
  }
}

async function listTakes(root: string, sample: boolean) {
  const results: TakeSummary[] = [];
  async function include(source: string, scene: string, id: string, ...parts: string[]) {
    try {
      const path = await file(source, ...parts, scene, id, 'provenance.json');
      const provenance = TakeProvenanceSchema.parse(JSON.parse(await readFile(path, 'utf8')));
      const { durationMs, buildTarget, media } = provenance;
      const recordedAt = (await stat(path)).mtime.toISOString();

      results.push({ pin: `${scene}@${id}`, scene, durationMs, buildTarget, media, recordedAt });
    } catch {
      // Skip incomplete recordings. Validate the full take when previewing or adding it.
    }
  }

  const directory = join(root, 'takes');
  for (const scene of await directories(directory)) {
    for (const id of await directories(join(directory, scene))) {
      if (scene === 'studio' && id === 'example') continue;

      await include(root, scene, id, 'takes');
    }
  }

  if (sample) await include(sampleRoot, 'studio', 'example');

  return results.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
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
  const media = new Map<string, TakeMedia>();

  async function readTake(pin: string) {
    const source = pin === 'studio@example' ? sampleRoot : root;
    const { take, path } = await loadTake(source, pin);
    const capture = { path, media: take.provenance.media };
    media.set(pin, capture);

    return { take, capture };
  }

  async function ensureTake(pin: string) {
    const cached = takes[pin];
    if (Object.hasOwn(takes, pin) && cached) return cached;

    const { take } = await readTake(pin);
    takes[pin] = take;

    return take;
  }

  async function ensureTakes(pins: string[]) {
    for (const pin of new Set(pins)) await ensureTake(pin);
  }

  await ensureTakes(selected);
  const cut = saved ?? CutManifestSchema.parse({
    schemaVersion: 1,
    clips: selected.map((pin, index) =>
      initialClip(pin, takeFor(takes, pin), index ? sceneTitle(pin) : undefined)),
  });
  validateCut(cut, takes);

  const project = { name, takes, cut };
  let revision = cutRevision(cut);
  let pending: Promise<unknown> = Promise.resolve();

  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = pending.then(operation, operation);
    pending = next.then(() => undefined, () => undefined);
    return next;
  }

  async function refreshFromDisk() {
    const onDisk = await readCut(path);
    if (!onDisk) return { project, revision };

    await ensureTakes(onDisk.clips.map(clip => clip.take));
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
    listTakes: () => listTakes(root, selected.includes('studio@example')),
    loadTake: ensureTake,
    mediaPath(pin) {
      const path = media.get(pin)?.path;
      if (!path) throw new Error('Unknown media');

      return path;
    },
    async mediaFor(pin) {
      // Browsing the bin must not add unused event and bounds logs to /api/project.
      return media.get(pin) ?? (await readTake(pin)).capture;
    },
    reload: () => serialize(refreshFromDisk),
    save: (input, expectedRevision) => serialize(async () => {
      await refreshFromDisk();
      if (expectedRevision && expectedRevision !== revision) {
        throw new CutConflictError(project.cut, revision);
      }

      const next = CutManifestSchema.parse(input);
      try {
        await ensureTakes(next.clips.map(clip => clip.take));
      } catch {
        throw new Error('Missing or invalid take');
      }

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
    }),
  };
}
