import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
  CutManifestSchema,
  NameSchema,
  PinSchema,
  initialClip,
  parseTakeFiles,
  sceneTitle,
  summarizeTakeManifest,
  takeFor,
  validateCut,
  type CutManifest,
  type StudioProject,
  type Take,
  type TakeSummary,
} from '../core/index.ts';
import { sampleRoot } from './assets.ts';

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

export interface TakeMedia {
  path: string;
  media: TakeSummary['media'];
}

export interface ProjectStore {
  project: StudioProject;
  revision: string;
  snapshot(): StudioProject;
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

async function readManifestFile(root: string, parts: string[]): Promise<{ raw: unknown; recordedAt: string }> {
  // Prefer v2 `take.json`; fall back to read-only v1 `provenance.json`.
  for (const name of ['take.json', 'provenance.json']) {
    try {
      const manifestPath = await file(root, ...parts, name);
      const [content, info] = await Promise.all([readFile(manifestPath, 'utf8'), stat(manifestPath)]);
      return { raw: JSON.parse(content), recordedAt: info.mtime.toISOString() };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  throw Object.assign(new Error('Missing take manifest'), { code: 'ENOENT' });
}

export async function loadTakeFromRoot(root: string, pin: string) {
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

  const { raw: manifest, recordedAt } = await readManifestFile(root, parts);
  const take = parseTakeFiles({
    manifest,
    events: await rows('events.jsonl'),
    bounds: await rows('bounds.jsonl'),
    ...(code !== undefined ? { code } : {}),
    recordedAt,
  });

  return { take, path: await file(root, ...parts, take.media.file) };
}

async function directories(path: string) {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries
      .filter(entry => entry.isDirectory() && NameSchema.safeParse(entry.name).success)
      .map(entry => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

interface IndexedTake {
  readonly summary: TakeSummary;
  readonly scale: 1 | 2;
}

function manifestScale(raw: unknown): 1 | 2 {
  const version = typeof raw === 'object' && raw !== null && 'schemaVersion' in raw
    ? (raw as { schemaVersion?: unknown }).schemaVersion
    : undefined;
  if (version === 2) {
    return (raw as { media: { scale: 1 | 2 } }).media.scale;
  }

  return (raw as { deviceScaleFactor: 1 | 2 }).deviceScaleFactor;
}

async function listIndexedTakesInRoot(
  root: string,
  includeSample = false,
): Promise<IndexedTake[]> {
  const results: IndexedTake[] = [];

  async function include(source: string, scene: string, id: string, ...parts: string[]) {
    try {
      const { raw, recordedAt } = await readManifestFile(source, [...parts, scene, id]);
      const summary = summarizeTakeManifest(raw, `${scene}@${id}`, scene, recordedAt);
      results.push({ summary, scale: manifestScale(raw) });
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

  if (includeSample) {
    await include(sampleRoot, 'studio', 'example');
  }

  return results.sort((a, b) => b.summary.recordedAt.localeCompare(a.summary.recordedAt));
}

export async function listTakesInRoot(root: string, includeSample = false): Promise<TakeSummary[]> {
  return (await listIndexedTakesInRoot(root, includeSample)).map(entry => entry.summary);
}

/**
 * Pick the latest recorded take pin per scene under `<root>/takes/`.
 * Scenes listed in `sceneOrder` come first in declared order, followed by
 * any remaining recorded scenes ordered chronologically. Because a cut must
 * use a single device scale, takes whose scale differs from the first
 * selected take are omitted.
 */
export async function selectDefaultTakePins(
  root: string,
  sceneOrder: readonly string[] = [],
): Promise<string[]> {
  const takes = await listIndexedTakesInRoot(root, false);
  const latestByScene = new Map<string, IndexedTake>();
  for (const entry of takes) {
    if (!latestByScene.has(entry.summary.scene)) {
      latestByScene.set(entry.summary.scene, entry);
    }
  }

  const ordered: IndexedTake[] = [];
  const included = new Set<string>();
  for (const scene of sceneOrder) {
    const match = latestByScene.get(scene);
    if (match && !included.has(scene)) {
      ordered.push(match);
      included.add(scene);
    }
  }

  const remaining = [...latestByScene.values()]
    .filter(entry => !included.has(entry.summary.scene))
    .sort((a, b) =>
      a.summary.recordedAt.localeCompare(b.summary.recordedAt)
      || a.summary.scene.localeCompare(b.summary.scene));

  for (const entry of remaining) {
    ordered.push(entry);
  }

  const anchorScale = ordered[0]?.scale;
  if (anchorScale === undefined) return [];

  return ordered
    .filter(entry => entry.scale === anchorScale)
    .map(entry => entry.summary.pin);
}

export interface InitCutOptions {
  readonly pins?: readonly string[] | undefined;
  readonly sceneOrder?: readonly string[] | undefined;
  readonly force?: boolean | undefined;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Create and persist `<root>/cuts/<name>.json` seeded from explicit take pins
 * or the latest recorded take per scene.
 */
export async function initCut(
  root: string,
  name: string,
  options: InitCutOptions = {},
): Promise<{ path: string; cut: CutManifest; pins: string[] }> {
  const cutName = NameSchema.parse(name);
  const directory = join(root, 'cuts');
  const path = join(directory, `${cutName}.json`);
  if (!options.force && (await pathExists(path))) {
    throw new Error(
      `Cut "${cutName}" already exists at ${path}. Pass --force to overwrite it.`,
    );
  }

  const pins = options.pins?.length
    ? [...options.pins]
    : await selectDefaultTakePins(root, options.sceneOrder);
  if (!pins.length) {
    throw new Error(
      `No recorded takes found under ${join(root, 'takes')}. Record a scene first with "cut-studio record <scene>" or pass explicit <scene>@<id> pins.`,
    );
  }

  const takes: Record<string, Take> = {};
  for (const pin of new Set(pins)) {
    const source = pin === 'studio@example' ? sampleRoot : root;
    const { take } = await loadTakeFromRoot(source, pin);
    takes[pin] = take;
  }

  const cut = CutManifestSchema.parse({
    schemaVersion: 1,
    clips: pins.map((pin, index) =>
      initialClip(pin, takeFor(takes, pin), index ? sceneTitle(pin) : undefined)),
  });
  validateCut(cut, takes);

  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(cut, null, 2) + '\n', { flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }

  return { path, cut, pins };
}

async function readCut(path: string) {
  try {
    return CutManifestSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function activeTakesFor(cut: CutManifest, cache: Record<string, Take>): Record<string, Take> {
  const active: Record<string, Take> = {};
  for (const clip of cut.clips) {
    const take = cache[clip.take];
    if (take) active[clip.take] = take;
  }

  return active;
}

export interface OpenProjectOptions {
  readonly sceneOrder?: readonly string[] | undefined;
}

export async function openProject(
  root: string,
  name: string,
  pins: string[] = [],
  options: OpenProjectOptions = {},
): Promise<ProjectStore> {
  const directory = join(root, 'cuts');
  const path = join(directory, `${NameSchema.parse(name)}.json`);
  const saved = await readCut(path);
  if (saved && pins.length) {
    throw new Error('Cut already exists. Omit pins to reopen it.');
  }

  let selected: string[];
  if (saved) {
    selected = saved.clips.map(clip => clip.take);
  } else if (pins.length) {
    selected = pins;
  } else {
    const discovered = await selectDefaultTakePins(root, options.sceneOrder);
    selected = discovered.length ? discovered : ['studio@example'];
  }
  const takeCache: Record<string, Take> = {};
  const media = new Map<string, TakeMedia>();

  async function readTake(pin: string) {
    const source = pin === 'studio@example' ? sampleRoot : root;
    const { take, path: mediaFilePath } = await loadTakeFromRoot(source, pin);
    const capture = { path: mediaFilePath, media: take.media.file };
    media.set(pin, capture);

    return { take, capture };
  }

  async function ensureTake(pin: string) {
    const cached = takeCache[pin];
    if (Object.hasOwn(takeCache, pin) && cached) return cached;

    const { take } = await readTake(pin);
    takeCache[pin] = take;

    return take;
  }

  async function ensureTakes(targetPins: string[]) {
    for (const pin of new Set(targetPins)) {
      await ensureTake(pin);
    }
  }

  await ensureTakes(selected);
  const cut = saved ?? CutManifestSchema.parse({
    schemaVersion: 1,
    clips: selected.map((pin, index) =>
      initialClip(pin, takeFor(takeCache, pin), index ? sceneTitle(pin) : undefined)),
  });
  validateCut(cut, takeCache);

  const project: StudioProject = { name, cut, takes: activeTakesFor(cut, takeCache) };
  let revision = cutRevision(cut);
  let pending: Promise<unknown> = Promise.resolve();

  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = pending.then(operation, operation);
    pending = next.then(() => undefined, () => undefined);
    return next;
  }

  function snapshot(): StudioProject {
    return {
      name: project.name,
      cut: project.cut,
      takes: activeTakesFor(project.cut, takeCache),
    };
  }

  async function refreshFromDisk() {
    const onDisk = await readCut(path);
    if (!onDisk) return { project: snapshot(), revision };

    await ensureTakes(onDisk.clips.map(clip => clip.take));
    validateCut(onDisk, takeCache);
    project.cut = onDisk;
    project.takes = activeTakesFor(onDisk, takeCache);
    revision = cutRevision(onDisk);
    return { project: snapshot(), revision };
  }

  return {
    project,
    get revision() {
      return revision;
    },
    snapshot,
    listTakes: () => listTakesInRoot(root, selected.includes('studio@example')),
    loadTake: ensureTake,
    mediaPath(pin) {
      const mediaFilePath = media.get(pin)?.path;
      if (!mediaFilePath) throw new Error('Unknown media');
      return mediaFilePath;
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

      validateCut(next, takeCache);

      await mkdir(directory, { recursive: true });
      const temporary = join(directory, `${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, JSON.stringify(next, null, 2) + '\n', { flag: 'wx' });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }

      project.cut = next;
      project.takes = activeTakesFor(next, takeCache);
      revision = cutRevision(next);
      return { cut: next, revision };
    }),
  };
}
