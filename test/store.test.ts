import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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
    expect((await (await fetch(`${origin}/api/project`)).json()).cut).toEqual(cut);
  } finally {
    await server.close();
  }
});
