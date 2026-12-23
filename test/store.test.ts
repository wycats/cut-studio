import { cp, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initCut, openProject, sampleRoot, selectDefaultTakePins, startStudio } from '../src/node/index.ts';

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
  await expect(openProject(root, 'first')).rejects.toThrow();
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

    await writeFile(join(scene, 'broken', 'take.json'), '{}');
    const older = new Date('2090-01-01');
    const newer = new Date('2090-01-02');
    await utimes(join(scene, 'old', 'take.json'), older, older);
    await utimes(join(scene, 'new', 'take.json'), newer, newer);

    const listed = await (await get('/api/takes')).json();
    expect(listed).toMatchObject([
      {
        pin: 'search@new',
        scene: 'search',
        durationMs: 7000,
        media: 'capture.svg',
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

    // Conditional refresh returns 304 when unchanged.
    const notModified = await fetch(`${origin}/api/project`, {
      headers: { 'if-none-match': etag ?? '' },
    });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get('etag')).toBe(etag);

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

it('opens legacy v1 takes read-only with policy disclosures and prunes unreferenced takes from snapshots', async () => {
  const legacyDir = join(root, 'takes', 'legacy', 'preview-one');
  await mkdir(legacyDir, { recursive: true });
  await cp(join(sampleRoot, 'studio', 'example', 'capture.svg'), join(legacyDir, 'capture.svg'));
  await writeFile(
    join(legacyDir, 'provenance.json'),
    JSON.stringify({
      schemaVersion: 1,
      buildTarget: 'internal-preview',
      vsixSha256: 'a'.repeat(64),
      vscodeVersion: '1.116.0',
      copilotVersion: '0.43.1',
      modelId: 'claude-sonnet',
      media: 'capture.svg',
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
      durationMs: 4000,
      fps: 30,
    }, null, 2) + '\n',
  );
  await writeFile(
    join(legacyDir, 'events.jsonl'),
    [
      JSON.stringify({ schemaVersion: 1, tMs: 200, event: 'latency-start', meta: { kind: 'model' } }),
      JSON.stringify({ schemaVersion: 1, tMs: 2200, event: 'latency-end' }),
      JSON.stringify({ schemaVersion: 1, tMs: 2500, event: 'cdp-click', meta: { x: 0.5, y: 0.5 } }),
      JSON.stringify({ schemaVersion: 1, tMs: 3000, event: 'verified' }),
    ].join('\n') + '\n',
  );
  await writeFile(
    join(legacyDir, 'bounds.jsonl'),
    JSON.stringify({ schemaVersion: 1, tMs: 0, boxes: { review: { x: 0.1, y: 0.1, width: 0.3, height: 0.2 } } }) + '\n',
  );

  const store = await openProject(root, 'mix', ['legacy@preview-one', 'studio@example']);
  const server = await startStudio(store);
  try {
    const takesList = await (await fetch(`${server.origin}/api/takes`)).json();
    expect(takesList.find((t: { pin: string }) => t.pin === 'legacy@preview-one')).toMatchObject({
      pin: 'legacy@preview-one',
      scene: 'legacy',
      durationMs: 4000,
      badges: [
        { id: 'disclosure', label: 'Internal preview · Not in Marketplace', tone: 'accent' },
      ],
    });

    const projectBefore = await (await fetch(`${server.origin}/api/project`)).json();
    expect(Object.keys(projectBefore.takes).sort()).toEqual(['legacy@preview-one', 'studio@example']);
    expect(projectBefore.takes['legacy@preview-one'].policy).toEqual({
      disclosure: { text: 'Internal preview · Not in Marketplace', tint: 'preview' },
    });
    expect(projectBefore.takes['legacy@preview-one'].events).toEqual([
      { kind: 'wait-start', at: 200, reason: 'model' },
      { kind: 'wait-end', at: 2200 },
      { kind: 'press', at: 2500, x: 0.5, y: 0.5 },
      { kind: 'protect-end', at: 3000 },
      { kind: 'marker', at: 3000, name: 'verified', label: 'Verified' },
    ]);

    // Removing the legacy clip prunes it from the project snapshot takes map.
    await store.save({ schemaVersion: 1, clips: [{ take: 'studio@example' }] });
    const projectAfter = await (await fetch(`${server.origin}/api/project`)).json();
    expect(Object.keys(projectAfter.takes)).toEqual(['studio@example']);
  } finally {
    await server.close();
  }
});

it('auto-seeds openProject from latest take per scene in configured order when real takes exist', async () => {
  const sample = join(sampleRoot, 'studio', 'example');
  const takes = [
    { scene: 'deploy', id: 'old', time: new Date('2090-01-01') },
    { scene: 'deploy', id: 'new', time: new Date('2090-01-03') },
    { scene: 'intro', id: 'only', time: new Date('2090-01-02') },
    { scene: 'bonus', id: 'extra', time: new Date('2090-01-04') },
  ];

  for (const item of takes) {
    const dir = join(root, 'takes', item.scene, item.id);
    await cp(sample, dir, { recursive: true });
    await utimes(join(dir, 'take.json'), item.time, item.time);
  }

  const store = await openProject(root, 'launch', [], { sceneOrder: ['intro', 'deploy'] });
  expect(store.project.cut.clips.map(clip => clip.take)).toEqual([
    'intro@only',
    'deploy@new',
    'bonus@extra',
  ]);
  expect(store.project.cut.clips[0]?.chapter).toBeUndefined();
  expect(store.project.cut.clips[1]?.chapter?.title).toBe('Deploy');
  expect((await store.listTakes()).some(take => take.pin === 'studio@example')).toBe(false);
});

it('filters automatic cut seeds to a single device scale while rejecting mixed explicit pins', async () => {
  const sample = join(sampleRoot, 'studio', 'example');
  const writeTake = async (scene: string, id: string, scale: 1 | 2, recordedAt: string) => {
    const dir = join(root, 'takes', scene, id);
    await cp(sample, dir, { recursive: true });
    const manifestPath = join(dir, 'take.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.media.scale = scale;
    manifest.provenance = { ...manifest.provenance, recordedAt };
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  };

  await writeTake('intro', 'retina', 2, '2090-01-01T00:00:00.000Z');
  await writeTake('legacy', 'standard', 1, '2090-01-02T00:00:00.000Z');
  await writeTake('detail', 'retina', 2, '2090-01-03T00:00:00.000Z');

  expect(await selectDefaultTakePins(root, ['intro', 'legacy', 'detail'])).toEqual([
    'intro@retina',
    'detail@retina',
  ]);

  const store = await openProject(root, 'launch', [], { sceneOrder: ['intro', 'legacy', 'detail'] });
  expect(store.project.cut.clips.map(clip => clip.take)).toEqual([
    'intro@retina',
    'detail@retina',
  ]);

  const initialized = await initCut(root, 'launch', { sceneOrder: ['intro', 'legacy', 'detail'] });
  expect(initialized.pins).toEqual(['intro@retina', 'detail@retina']);

  await expect(initCut(root, 'mixed', { pins: ['intro@retina', 'legacy@standard'] }))
    .rejects.toThrow(/Use a single device scale per cut/);
});

it('allows initCut --force to replace malformed cut files', async () => {
  const sample = join(sampleRoot, 'studio', 'example');
  await cp(sample, join(root, 'takes', 'intro', 'one'), { recursive: true });

  const cutsDir = join(root, 'cuts');
  await mkdir(cutsDir, { recursive: true });
  await writeFile(join(cutsDir, 'broken.json'), '{not valid json');

  await expect(initCut(root, 'broken')).rejects.toThrow(/already exists.*--force/);

  const replaced = await initCut(root, 'broken', { force: true });
  expect(replaced.pins).toEqual(['intro@one']);

  await writeFile(join(cutsDir, 'broken.json'), JSON.stringify({ schemaVersion: 1, clips: 'invalid' }));
  await expect(initCut(root, 'broken')).rejects.toThrow(/already exists.*--force/);

  const replacedSchema = await initCut(root, 'broken', { force: true });
  expect(replacedSchema.cut.clips.map(clip => clip.take)).toEqual(['intro@one']);
});
