import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { performBlob, type Evidence, type SceneDriver } from '../src/drivers.ts';
import { openProject } from '../src/project.ts';
import { record, writeTake } from '../src/recorder.ts';
import type { SceneManifest } from '../src/schema.ts';
import type { CaptureHost, Encoder } from '../src/screencast.ts';
import type { DemoStageHandle } from '../src/stage.ts';
import { macStage } from '../src/stage.ts';
import { takeFor, validateCut } from '../src/timeline.ts';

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
      width: 100, height: 50, scale: 2,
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

const scene: SceneManifest = {
  schemaVersion: 1,
  id: 'smoke',
  driver: 'workbench.smoke',
  profile: 'internal',
  fixture: 'empty-folder',
  requires: ['workbench-ready'],
  until: 'quick-input-closed',
};

const handle: DemoStageHandle = {
  profile: 'internal',
  pid: 42,
  workspace: '/private-workspace',
  cdpUrl: 'http://127.0.0.1:9323',
  browserPath: '/devtools/browser/demo',
  vscodeVersion: '1.150',
  copilotVersion: '0.78',
  vsixSha256: 'a'.repeat(64),
};

let root: string;
let host: Compositor;
let driver: SceneDriver;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'demo-record-'));
  host = new Compositor();
  driver = {
    modelId: 'none',
    trackedSelectors: { command: '.command' },
    async preflight() {},
    async perform(evidence) {
      await host.emit(5, 'B');
      await host.emit(25, 'C');
      evidence.press(0.5, 0.2, 22);
      await host.emit(68, 'D');
      await host.emit(149, 'E');
      evidence.mark('verified');
      host.time = 1190;
    },
  };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('resamples bursts and idle gaps on one clock and opens immutable evidence directly', async () => {
  const options = { root, scene, driver, host, handle, encoder };
  const pin = await writeTake(options);
  const store = await openProject(root, 'recorded', [pin]);
  const { cut, takes } = store.project;
  const take = takeFor(takes, pin);
  expect(await readFile(store.mediaPath(pin), 'utf8')).toBe('ACCDDE');
  expect(take.media).toMatchObject({ kind: 'video', frameCount: 6, width: 200, height: 100, scale: 2 });
  expect(JSON.stringify(take)).not.toContain(handle.workspace);
  expect(take.events.filter(e => e.kind === 'press' || (e.kind === 'marker' && e.name === 'verified')).map(event => event.at)).toEqual([22, 149]);
  expect(take.bounds[0]?.boxes.command).toBeDefined();
  expect(host.stopped).toBe(true);
  validateCut(cut, takes);

  const next = await writeTake({ ...options, host: new Compositor(), driver: {
    ...driver, async perform(evidence) { evidence.mark('verified'); },
  } });
  expect(next).not.toBe(pin);
  expect(await readFile(store.mediaPath(pin), 'utf8')).toBe('ACCDDE');
});

it('discards unfinished evidence on driver, geometry, encoder and schema failures', async () => {
  const options = { root, scene, driver, host, handle, encoder };
  const parent = join(root, 'takes', scene.id);
  driver.perform = async () => { throw new Error('Unexpected dialog'); };
  await expect(writeTake(options)).rejects.toThrow(/dialog/);
  expect(host.stopped).toBe(true);
  expect(await readdir(parent)).toEqual([]);

  driver.perform = () => host.emit(30, 'B', 400);
  await expect(writeTake(options)).rejects.toThrow(/resolution/);
  expect(await readdir(parent)).toEqual([]);

  driver.perform = async () => {};
  const broken: Encoder = { async encode() { throw new Error('disk full'); } };
  await expect(writeTake({ ...options, encoder: broken })).rejects.toThrow(/disk full/);
  expect(await readdir(parent)).toEqual([]);

  driver.perform = async evidence => evidence.press(-1, 0, 0);
  await expect(writeTake(options)).rejects.toThrow();
  expect(await readdir(parent)).toEqual([]);
});

it('declines rehearsals even with authorization and never resubmits an unverified write', async () => {
  const calls: string[] = [];
  const evidence: Evidence = {
    check() {},
    elapsed: () => 0,
    latency() {},
    press() {},
    mark(event) { calls.push(event); },
  };
  const controls: Parameters<typeof performBlob>[0] = {
    async request() { calls.push('submit'); },
    async review() { calls.push('review'); },
    async decide(action) { calls.push(action); },
    async result() { return { kind: 'connected', environment: 'development', store: 'other' }; },
  };
  const target = { store: 'demo', authorizeDevelopmentWrite: false };
  await expect(performBlob(controls, evidence, target, false)).rejects.toThrow(/not authorized/);
  expect(calls).toEqual([]);

  target.authorizeDevelopmentWrite = true;
  await performBlob(controls, evidence, target, true);
  expect(calls).toEqual(['submit', 'review', 'Decline', 'declined']);

  calls.length = 0;
  await expect(performBlob(controls, evidence, target, false)).rejects.toThrow(/reconcile/);
  expect(calls).toEqual(['submit', 'review', 'Allow', 'approved', 'verification-started']);
});

it('validates scenes before attachment and never launches a stage implicitly', async () => {
  const path = join(root, 'scene.json');
  const stage = macStage(root);
  await writeFile(path, JSON.stringify({ ...scene, id: '../escape' }));
  await expect(record(stage, root, path)).rejects.toThrow(/id/);

  await writeFile(path, JSON.stringify(scene));
  await expect(record(stage, root, path)).rejects.toThrow(/Open the internal stage/);
  expect(await readdir(root)).toEqual(['scene.json']);
});

it('clamps small backwards compositor jitter and rejects large backward jumps or clock disparity', async () => {
  const jitterHost = new Compositor();
  const options = {
    root,
    scene,
    handle,
    encoder,
    host: jitterHost,
    driver: {
      ...driver,
      async perform(evidence: Evidence) {
        await jitterHost.emit(100, 'B');
        // 120ms backwards jitter is within the 500ms tolerance and clamps monotonically.
        const image = Buffer.alloc(24);
        image.write('C');
        image.writeUInt32BE(200, 16);
        image.writeUInt32BE(100, 20);
        await jitterHost.frame?.(image, 1000 + 100 - 120);
        await jitterHost.emit(160, 'D');
        evidence.mark('verified');
        jitterHost.time = 1190;
      },
    },
  };

  const pin = await writeTake(options);
  expect(pin).toMatch(/^smoke@/);

  const backwardHost = new Compositor();
  await expect(writeTake({
    ...options,
    host: backwardHost,
    driver: {
      ...driver,
      async perform() {
        await backwardHost.emit(600, 'B');
        const image = Buffer.alloc(24);
        image.write('C');
        image.writeUInt32BE(200, 16);
        image.writeUInt32BE(100, 20);
        await backwardHost.frame?.(image, 1000 + 50);
      },
    },
  })).rejects.toThrow(/Compositor clock moved backwards/);

  const skewHost = new Compositor();
  await expect(writeTake({
    ...options,
    host: skewHost,
    driver: {
      ...driver,
      async perform() {
        const image = Buffer.alloc(24);
        image.write('B');
        image.writeUInt32BE(200, 16);
        image.writeUInt32BE(100, 20);
        await skewHost.frame?.(image, skewHost.now() + 15_000);
      },
    },
  })).rejects.toThrow(/Compositor clock out of sync/);
});
