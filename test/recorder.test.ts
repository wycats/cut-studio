import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  recordTake,
  type CaptureHost,
  type Encoder,
  type EvidenceRecorder,
} from '../src/capture/index.ts';
import { takeFor, validateCut, type CodeMap } from '../src/core/index.ts';
import { openProject } from '../src/node/index.ts';
import { inferSymbolsFromLines } from '../src/vscode/index.ts';

class Compositor implements CaptureHost {
  time = 1000;
  stopped = false;
  frame?: Parameters<CaptureHost['start']>[0];

  now() {
    return this.time;
  }

  async start(frame: Parameters<CaptureHost['start']>[0]) {
    this.frame = frame;
    await this.emit(0, 'A');
  }

  async emit(offset: number, name: string, width = 200) {
    this.time = 1000 + offset;
    const image = Buffer.alloc(24);
    image.write(name);
    image.writeUInt32BE(width, 16);
    image.writeUInt32BE(100, 20);
    await this.frame?.(image, this.time);
  }

  async stop() {
    this.stopped = true;
  }

  async sample() {
    return {
      width: 100,
      height: 50,
      scale: 2,
      boxes: { command: { x: 0.2, y: 0.1, width: 0.6, height: 0.2 } },
    };
  }
}

const encoder: Encoder = {
  async encode(sequence, output, count) {
    const markers = [];
    for (let i = 0; i < count; i++) {
      const image = await readFile(sequence.replace('%d', String(i)));
      markers.push(image.toString('utf8', 0, 1));
    }

    await writeFile(output, markers.join(''));
  },
};

const provenance = {
  producer: { name: 'cut-studio-test', version: '0.1.0' },
  build: { scope: 'preview', fingerprint: 'a'.repeat(64) },
  metadata: { runner: 'vitest' },
};

let root: string;
let host: Compositor;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'demo-record-'));
  host = new Compositor();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('resamples bursts and idle gaps on one clock, records code maps, and opens immutable evidence directly', async () => {
  const codeMap: CodeMap = {
    mode: 'static',
    file: 'src/app.ts',
    x: 0.1,
    width: 0.8,
    textX: 0.14,
    charWidth: 0.01,
    lines: [
      { line: 1, y: 0.2, height: 0.05, text: 'export function run() {' },
      { line: 2, y: 0.25, height: 0.05, text: '  return true;' },
      { line: 3, y: 0.3, height: 0.05, text: '}' },
    ],
    symbols: [{ name: 'run', kind: 'function', startLine: 1, endLine: 3 }],
  };

  const pin = await recordTake({
    root,
    scene: 'smoke',
    host,
    encoder,
    selectors: { command: '.command' },
    provenance,
    policy: { disclosure: { text: 'Preview build', tint: 'preview' } },
    codeObserver: async () => codeMap,
    async perform(recorder) {
      await host.emit(5, 'B');
      await host.emit(25, 'C');
      recorder.press(0.5, 0.2, 22);
      recorder.waitStart('network');
      await host.emit(68, 'D');
      recorder.waitEnd();
      recorder.protectStart('review');
      await host.emit(149, 'E');
      recorder.protectEnd();
      recorder.mark('verified', 'Verified');
      host.time = 1190;
    },
  });

  const store = await openProject(root, 'recorded', [pin]);
  const { cut, takes } = store.project;
  const take = takeFor(takes, pin);
  expect(await readFile(store.mediaPath(pin), 'utf8')).toBe('ACCDDE');
  expect(take.media).toMatchObject({ kind: 'video', frameCount: 6, width: 200, height: 100, scale: 2 });
  expect(take.policy).toEqual({ disclosure: { text: 'Preview build', tint: 'preview' } });
  expect(take.code).toEqual(codeMap);
  expect(
    take.events
      .filter(event => event.kind === 'press' || (event.kind === 'marker' && event.name === 'verified'))
      .map(event => event.at),
  ).toEqual([22, 149]);
  expect(take.bounds[0]?.boxes.command).toBeDefined();
  expect(host.stopped).toBe(true);
  validateCut(cut, takes);

  const next = await recordTake({
    root,
    scene: 'smoke',
    host: new Compositor(),
    encoder,
    selectors: { command: '.command' },
    provenance,
    async perform(recorder) {
      recorder.mark('verified');
    },
  });
  expect(next).not.toBe(pin);
  expect(await readFile(store.mediaPath(pin), 'utf8')).toBe('ACCDDE');
});

it('discards unfinished evidence on driver, geometry, encoder, scene-name and schema failures', async () => {
  await expect(recordTake({
    root,
    scene: '../escape',
    host,
    encoder,
    selectors: { command: '.command' },
    provenance,
    async perform() {},
  })).rejects.toThrow();

  const parent = join(root, 'takes', 'smoke');
  await expect(recordTake({
    root,
    scene: 'smoke',
    host,
    encoder,
    selectors: { command: '.command' },
    provenance,
    async perform() {
      throw new Error('Unexpected dialog');
    },
  })).rejects.toThrow(/dialog/);
  expect(host.stopped).toBe(true);
  expect(await readdir(parent)).toEqual([]);

  await expect(recordTake({
    root,
    scene: 'smoke',
    host: new Compositor(),
    encoder,
    selectors: { command: '.command' },
    provenance,
    async perform() {
      // Emit mismatched width via fresh compositor
    },
  })).resolves.toMatch(/^smoke@/);

  const badResHost = new Compositor();
  await expect(recordTake({
    root,
    scene: 'smoke',
    host: badResHost,
    encoder,
    selectors: { command: '.command' },
    provenance,
    async perform() {
      await badResHost.emit(30, 'B', 400);
    },
  })).rejects.toThrow(/got 400x100, expected 200x100/);

  const halfScaleHost = new Compositor();
  await expect(recordTake({
    root,
    scene: 'smoke',
    host: halfScaleHost,
    encoder,
    selectors: { command: '.command' },
    provenance,
    async perform() {
      const image = Buffer.alloc(24);
      image.write('B');
      image.writeUInt32BE(100, 16);
      image.writeUInt32BE(50, 20);
      await halfScaleHost.frame?.(image, 1030);
    },
  })).rejects.toThrow(/got 100x50, expected 200x100; ensure Chromium is launched with --force-device-scale-factor/);

  const broken: Encoder = {
    async encode() {
      throw new Error('disk full');
    },
  };
  await expect(recordTake({
    root,
    scene: 'smoke',
    host: new Compositor(),
    encoder: broken,
    selectors: { command: '.command' },
    provenance,
    async perform() {},
  })).rejects.toThrow(/disk full/);

  await expect(recordTake({
    root,
    scene: 'smoke',
    host: new Compositor(),
    encoder,
    selectors: { command: '.command' },
    provenance,
    async perform(recorder: EvidenceRecorder) {
      recorder.press(-1, 0, 0);
    },
  })).rejects.toThrow();
});

it('clamps small backwards compositor jitter and rejects large backward jumps or clock disparity', async () => {
  const jitterHost = new Compositor();
  const pin = await recordTake({
    root,
    scene: 'smoke',
    host: jitterHost,
    encoder,
    selectors: { command: '.command' },
    provenance,
    async perform(recorder) {
      await jitterHost.emit(100, 'B');
      // 120ms backwards jitter is within the 500ms tolerance and clamps monotonically.
      const image = Buffer.alloc(24);
      image.write('C');
      image.writeUInt32BE(200, 16);
      image.writeUInt32BE(100, 20);
      await jitterHost.frame?.(image, 1000 + 100 - 120);
      await jitterHost.emit(160, 'D');
      recorder.mark('verified');
      jitterHost.time = 1190;
    },
  });
  expect(pin).toMatch(/^smoke@/);

  const backwardHost = new Compositor();
  await expect(recordTake({
    root,
    scene: 'smoke',
    host: backwardHost,
    encoder,
    selectors: { command: '.command' },
    provenance,
    async perform() {
      await backwardHost.emit(600, 'B');
      const image = Buffer.alloc(24);
      image.write('C');
      image.writeUInt32BE(200, 16);
      image.writeUInt32BE(100, 20);
      await backwardHost.frame?.(image, 1000 + 50);
    },
  })).rejects.toThrow(/Compositor clock moved backwards/);

  const skewHost = new Compositor();
  await expect(recordTake({
    root,
    scene: 'smoke',
    host: skewHost,
    encoder,
    selectors: { command: '.command' },
    provenance,
    async perform() {
      const image = Buffer.alloc(24);
      image.write('B');
      image.writeUInt32BE(200, 16);
      image.writeUInt32BE(100, 20);
      await skewHost.frame?.(image, skewHost.now() + 15_000);
    },
  })).rejects.toThrow(/Compositor clock out of sync/);
});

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
