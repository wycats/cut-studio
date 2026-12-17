import { cp, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openProject, sampleRoot } from '../src/project.ts';
import { startStudio } from '../src/studio-server.ts';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cut-studio-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('opens pinned filesystem takes and rejects malformed evidence before editing', async () => {
  const path = join(root, 'real', 'one');
  await cp(join(sampleRoot, 'studio', 'example'), path, { recursive: true });

  const store = await openProject(root, 'first', ['real@one', 'studio@example']);
  await store.save(store.project.cut);
  const reopened = await openProject(root, 'first');
  expect(reopened.project.cut).toEqual(store.project.cut);
  expect(reopened.project.cut.clips.map(c => c.take)).toEqual(['real@one', 'studio@example']);

  await writeFile(join(path, 'events.jsonl'), '{"event":"verified"}\n');
  await expect(openProject(root, 'first')).rejects.toThrow(/schemaVersion/);
  await expect(openProject(root, '../bad')).rejects.toThrow();
  await expect(openProject(root, 'bad', ['../real@one'])).rejects.toThrow();
});

it('discovers new recordings by provenance time and loads media on demand', async () => {
  const store = await openProject(root, 'edit');
  const server = await startStudio(store);
  const get = (url: string) => fetch(`${server.origin}${url}`);
  const sample = join(sampleRoot, 'studio', 'example');
  const scene = join(root, 'takes', 'search');

  try {
    const initial = await (await get('/api/takes')).json();
    expect(initial).toMatchObject([{ pin: 'studio@example' }]);

    for (const id of ['old', 'new', 'broken', 'invalid.id']) {
      await cp(sample, join(scene, id), { recursive: true });
    }

    await writeFile(join(scene, 'broken', 'provenance.json'), '{}');
    const older = new Date('2090-01-01');
    const newer = new Date('2090-01-02');
    await utimes(join(scene, 'old', 'provenance.json'), older, older);
    await utimes(join(scene, 'new', 'provenance.json'), newer, newer);

    const listed = await (await get('/api/takes')).json();
    expect(listed).toMatchObject([
      {
        pin: 'search@new',
        scene: 'search',
        durationMs: 7000,
        media: 'capture.svg',
        buildTarget: 'marketplace',
        recordedAt: newer.toISOString(),
      },
      { pin: 'search@old' },
      { pin: 'studio@example' },
    ]);

    const media = await get('/media/search%40new');
    expect(media.headers.get('content-type')).toBe('image/svg+xml');
    expect(await media.text()).toBe(await readFile(join(sample, 'capture.svg'), 'utf8'));
    expect(Object.keys(store.project.takes)).toEqual(['studio@example']);
    expect((await get('/media/search@broken')).status).toBe(404);
    expect((await get('/api/takes/search@broken')).status).toBe(404);

    const loaded = await get('/api/takes/search%40new');
    expect(await loaded.json()).toEqual(store.project.takes['studio@example']);

    await store.save({ schemaVersion: 1, clips: [{ take: 'search@old' }] });
    expect((await get('/media/search@old')).status).toBe(200);

    const reopened = await openProject(root, 'edit');
    expect((await reopened.listTakes()).map(take => take.pin)).toEqual(['search@new', 'search@old']);

    await store.save({ schemaVersion: 1, clips: [{ take: 'search@new' }] });
    const { project } = await reopened.reload();
    expect(project.takes['search@new']).toEqual(store.project.takes['search@new']);
    expect(reopened.mediaPath('search@new')).toBe(store.mediaPath('search@new'));
  } finally {
    await server.close();
  }
});

it('streams byte ranges and persists only valid same-origin edits atomically', async () => {
  const store = await openProject(root, 'edit');
  const server = await startStudio(store);
  const { origin } = server;
  const put = (value: unknown, source = origin) => fetch(`${origin}/api/cut`, {
    method: 'PUT',
    headers: { origin: source, 'content-type': 'application/json' },
    body: JSON.stringify(value),
  });

  try {
    const media = `${origin}/media/studio@example`;
    const range = await fetch(media, { headers: { range: 'bytes=0-3' } });
    expect(range.status).toBe(206);
    expect(range.headers.get('cache-control')).toBe('private, max-age=3600, immutable');
    expect(await range.text()).toBe('<svg');
    expect((await fetch(media, { headers: { range: 'bytes=99-0' } })).status).toBe(416);
    expect((await fetch(`${origin}/media/unlisted@one`)).status).toBe(404);

    const cut = { ...store.project.cut, inset: 0.94 };
    expect((await put(cut, 'https://example.com')).status).toBe(403);
    expect((await put(cut)).status).toBe(200);
    expect((await put({ ...cut, inset: 1 })).status).toBe(400);
    expect((await put({ ...cut, clips: [{ take: 'absent@one' }] })).status).toBe(400);

    const saved = await readFile(join(root, 'cuts', 'edit.json'), 'utf8');
    expect(JSON.parse(saved)).toEqual(cut);
    expect(await readdir(join(root, 'cuts'))).toEqual(['edit.json']);

    const projectRes = await fetch(`${origin}/api/project`);
    const etag = projectRes.headers.get('etag');
    expect(etag).toBeTruthy();
    expect((await projectRes.json()).cut).toEqual(cut);

    // External edits to the JSON file on disk are visible on reload and reject stale saves.
    const external = { ...cut, inset: 0.9 };
    await writeFile(join(root, 'cuts', 'edit.json'), JSON.stringify(external, null, 2) + '\n');
    const stale = await fetch(`${origin}/api/cut`, {
      method: 'PUT',
      headers: { origin, 'content-type': 'application/json', 'if-match': etag ?? '' },
      body: JSON.stringify({ ...cut, inset: 0.86 }),
    });
    expect(stale.status).toBe(409);

    const reloaded = await fetch(`${origin}/api/project`);
    expect((await reloaded.json()).cut).toEqual(external);

    // Two concurrent saves with the same ETag serialize so one wins and the other gets 409.
    const latestEtag = reloaded.headers.get('etag') ?? '';
    const [firstSave, secondSave] = await Promise.all([
      fetch(`${origin}/api/cut`, {
        method: 'PUT',
        headers: { origin, 'content-type': 'application/json', 'if-match': latestEtag },
        body: JSON.stringify({ ...external, inset: 0.88 }),
      }),
      fetch(`${origin}/api/cut`, {
        method: 'PUT',
        headers: { origin, 'content-type': 'application/json', 'if-match': latestEtag },
        body: JSON.stringify({ ...external, inset: 0.84 }),
      }),
    ]);
    const statuses = [firstSave.status, secondSave.status].sort();
    expect(statuses).toEqual([200, 409]);

    const winner = firstSave.status === 200 ? 0.88 : 0.84;
    const afterConcurrent = await fetch(`${origin}/api/project`);
    expect((await afterConcurrent.json()).cut.inset).toBe(winner);
  } finally {
    await server.close();
  }
});
