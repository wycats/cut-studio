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
  type CaptureHost,
  type RecordTransport,
} from '../src/capture/index.ts';
import { runVideoRecording } from '../src/capture/record.ts';
import { createMemoryRecordTransport } from './helpers.ts';

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'cut-studio-capture-'));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

class FakeCompositor implements CaptureHost {
  time = 1000;
  emitFrame: ((png: Buffer, timestamp: number) => Promise<void>) | undefined;

  now() {
    return this.time;
  }

  async start(frame: (png: Buffer, timestamp: number) => Promise<void>) {
    this.emitFrame = frame;
    await frame(Buffer.from('frame-0'), this.time);
  }

  async stop() {}

  async sample() {
    return { boxes: {}, scale: 1, width: 200, height: 100 };
  }
}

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

  it('exports RecordTransport from cut-studio/capture for downstream test harnesses', () => {
    const { transport } = createMemoryRecordTransport({ sceneId: 'export-check' });
    const typed: RecordTransport = transport;
    expect(typeof typed.sendFrame).toBe('function');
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

  it('clamps small backwards compositor jitter and rejects large backward jumps or clock skew over RecordTransport', async () => {
    const jitterHost = new FakeCompositor();
    const jitterRec = createMemoryRecordTransport({ sceneId: 'jitter' });
    const pin = await runVideoRecording(
      { transport: jitterRec.transport, rehearse: false },
      {
        root: tempDir,
        scene: 'jitter',
        host: jitterHost,
        selectors: {},
        provenance: {},
        async perform(recorder) {
          jitterHost.time = 1100;
          await jitterHost.emitFrame?.(Buffer.from('frame-1'), 1100);
          // 120ms backward jitter is within the 500ms tolerance and clamps monotonically.
          await jitterHost.emitFrame?.(Buffer.from('frame-2'), 980);
          jitterHost.time = 1160;
          await jitterHost.emitFrame?.(Buffer.from('frame-3'), 1160);
          recorder.mark('verified');
          jitterHost.time = 1190;
        },
      },
    );
    const recorded = jitterRec.takes.get(pin)!;
    expect(recorded.frames.map(f => f.elapsedMs)).toEqual([0, 100, 100, 160]);
    expect(recorded.take.events.map(e => e.kind)).toEqual(['marker']);

    const backwardHost = new FakeCompositor();
    const backwardRec = createMemoryRecordTransport({ sceneId: 'backward' });
    await expect(runVideoRecording(
      { transport: backwardRec.transport, rehearse: false },
      {
        root: tempDir,
        scene: 'backward',
        host: backwardHost,
        selectors: {},
        provenance: {},
        async perform() {
          backwardHost.time = 1600;
          await backwardHost.emitFrame?.(Buffer.from('frame-1'), 1600);
          await backwardHost.emitFrame?.(Buffer.from('frame-2'), 1050);
        },
      },
    )).rejects.toThrow(/Compositor clock moved backwards/);

    const skewHost = new FakeCompositor();
    const skewRec = createMemoryRecordTransport({ sceneId: 'skew' });
    await expect(runVideoRecording(
      { transport: skewRec.transport, rehearse: false },
      {
        root: tempDir,
        scene: 'skew',
        host: skewHost,
        selectors: {},
        provenance: {},
        async perform() {
          await skewHost.emitFrame?.(Buffer.from('frame-1'), skewHost.now() + 15_000);
        },
      },
    )).rejects.toThrow(/Compositor clock out of sync/);
  });
});
