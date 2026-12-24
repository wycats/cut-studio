import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  baseFixtureSchema,
  inferSymbolsFromLines,
  loadFixture,
  resolveFixturePath,
  web,
} from '../src/capture/index.ts';

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'cut-studio-capture-'));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe('capture SDK helpers', () => {
  it('infers top-level symbols from extracted code lines', () => {
    const symbols = inferSymbolsFromLines([
      { line: 1, text: 'export interface Config {' },
      { line: 2, text: '  port: number;' },
      { line: 3, text: '}' },
      { line: 4, text: 'export async function startServer(cfg: Config) {' },
      { line: 5, text: '  return cfg.port;' },
      { line: 6, text: '}' },
    ]);

    expect(symbols).toEqual([
      { name: 'Config', kind: 'interface', startLine: 1, endLine: 3 },
      { name: 'startServer', kind: 'function', startLine: 4, endLine: 6 },
    ]);
  });

  it('resolves and validates fixtures from cut-studio.toml fixture names or explicit JSON paths', async () => {
    const fixtureSchema = baseFixtureSchema.extend({ projectName: z.string().min(1) });
    const fixturePath = join(tempDir, 'linked.json');
    await writeFile(fixturePath, JSON.stringify({
      projectName: 'acme-app',
      checks: { ready: { selector: '#status', text: 'Ready' } },
    }));

    expect(resolveFixturePath(tempDir, 'linked')).toBe(fixturePath);
    expect(resolveFixturePath('/unused', fixturePath)).toBe(fixturePath);

    const loaded = await loadFixture({ schema: fixtureSchema }, tempDir, 'linked');
    expect(loaded.path).toBe(fixturePath);
    expect(loaded.data.projectName).toBe('acme-app');

    await expect(loadFixture({ schema: fixtureSchema }, tempDir, undefined)).rejects.toThrow(
      /cut-studio\.toml/,
    );
  });

  it('requires an active native cut-studio IPC supervisor when executing a scene directly', async () => {
    const snap = web.snapshot({ durationMs: 2000 });
    await expect(snap.execute(
      {
        sceneId: 'standalone',
        root: tempDir,
        fixturesDir: join(tempDir, 'fixtures'),
        rehearse: false,
      },
      {
        capture: async () => ({
          image: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
          width: 1280,
          height: 720,
          scale: 1,
        }),
      },
    )).rejects.toThrow(/cut-studio record/);
  });
});
