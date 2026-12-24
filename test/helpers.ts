import { execFile, spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  MediaScaleSchema,
  NameSchema,
  StillMediaSchema,
  TakeManifestV2Schema,
  TakeSchema,
  VideoMediaSchema,
  fps,
  initialClip,
  parseTakeFiles,
  type BoundFrame,
  type CodeMap,
  type CutManifest,
  type EvidenceEvent,
  type StudioProject,
  type Take,
  type Takes,
} from '../src/core/index.ts';
import {
  samplePageBounds,
  type EvidenceRecorder,
  type RecordSnapshotOptions,
  type RecordTakeOptions,
} from '../src/capture/index.ts';
import type { IpcRecordSink } from '../src/capture/ipc-client.ts';

const execFileAsync = promisify(execFile);
const helpersDir = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(helpersDir, '..');
export const sampleRoot = join(repoRoot, 'sample');

function parseJsonl(text: string): unknown[] {
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => JSON.parse(line) as unknown);
}

export async function loadTakeFromDirectory(dir: string): Promise<Take> {
  const [manifestText, eventsText, boundsText] = await Promise.all([
    readFile(join(dir, 'take.json'), 'utf8'),
    readFile(join(dir, 'events.jsonl'), 'utf8'),
    readFile(join(dir, 'bounds.jsonl'), 'utf8'),
  ]);
  const manifest = JSON.parse(manifestText) as { provenance?: { recordedAt?: string } };
  let code: unknown;
  try {
    code = JSON.parse(await readFile(join(dir, 'code.json'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  return parseTakeFiles({
    manifest,
    events: parseJsonl(eventsText),
    bounds: parseJsonl(boundsText),
    ...(code !== undefined ? { code } : {}),
    recordedAt: manifest.provenance?.recordedAt ?? new Date().toISOString(),
  });
}

export async function loadTakeFromRoot(root: string, pin: string): Promise<{ take: Take; dir: string }> {
  const [scene, id] = pin.split('@');
  if (!scene || !id) throw new Error(`Invalid pin: ${pin}`);
  const dir = join(root, 'takes', scene, id);
  return { take: await loadTakeFromDirectory(dir), dir };
}

export async function loadSampleProject(cutName = 'example'): Promise<{
  project: StudioProject;
  cut: CutManifest;
  takes: Takes;
}> {
  const exampleDir = join(sampleRoot, 'studio', 'example');
  const take = await loadTakeFromDirectory(exampleDir);
  const pin = 'studio@example';
  const takes: Takes = { [pin]: take };
  const cut: CutManifest = {
    schemaVersion: 1,
    inset: 0.9,
    clips: [initialClip(pin, take)],
  };
  return {
    project: {
      name: cutName,
      cut,
      takes,
    },
    cut,
    takes,
  };
}

function readPngDimensions(png: Buffer): { width: number; height: number } | undefined {
  if (png.length < 24) return undefined;
  if (png[0] !== 0x89 || png[1] !== 0x50 || png[2] !== 0x4e || png[3] !== 0x47) return undefined;
  return {
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
  };
}

async function resolveCodeMap(
  observer: RecordTakeOptions['codeObserver'],
): Promise<CodeMap | undefined> {
  if (!observer) return undefined;
  return typeof observer === 'function' ? observer() : observer.observe();
}

export interface MemoryRecordedTake {
  readonly pin: string;
  readonly take: Take;
  readonly image?: Buffer | undefined;
}

/**
 * In-memory `IpcRecordSink` for unit-testing scene factories, pacing modifiers,
 * and capabilities without launching a native CLI subprocess.
 */
export function createMemoryRecordSink(): {
  readonly sink: IpcRecordSink;
  readonly takes: Map<string, MemoryRecordedTake>;
} {
  const takes = new Map<string, MemoryRecordedTake>();
  let nextId = 1;

  const sink: IpcRecordSink = {
    async recordVideo(options: RecordTakeOptions): Promise<string> {
      const sceneId = NameSchema.parse(options.scene);
      await options.preflight?.();

      const initial = await options.host.sample(options.selectors);
      const { width, height, scale } = initial;
      const deviceScaleFactor = MediaScaleSchema.parse(scale);
      const nativeWidth = VideoMediaSchema.shape.width.parse(width * scale);
      const nativeHeight = VideoMediaSchema.shape.height.parse(height * scale);

      const events: EvidenceEvent[] = [];
      const bounds: BoundFrame[] = [{ tMs: 0, boxes: initial.boxes }];
      let origin: number | undefined;
      let previous = -1;
      let failure: unknown;
      let activeProtectReason: string | undefined;
      let lastClosedProtectReason: string | undefined;

      const fail = (err: unknown) => {
        failure ??= err;
      };

      const clock = {
        elapsed(): number {
          if (origin === undefined) throw new Error('No compositor frame');
          return Math.max(0, Math.floor(options.host.now() - origin));
        },
        check(): void {
          if (failure) throw failure;
        },
      };

      const recorder: EvidenceRecorder = {
        ...clock,
        mark(name, label) {
          clock.check();
          lastClosedProtectReason = undefined;
          events.push({
            kind: 'marker',
            at: clock.elapsed(),
            name,
            ...(label !== undefined ? { label } : {}),
          });
        },
        waitStart(reason) {
          clock.check();
          lastClosedProtectReason = undefined;
          events.push({ kind: 'wait-start', at: clock.elapsed(), reason });
        },
        waitEnd() {
          clock.check();
          lastClosedProtectReason = undefined;
          events.push({ kind: 'wait-end', at: clock.elapsed() });
        },
        protectStart(reason) {
          clock.check();
          const at = clock.elapsed();
          const prev = events.at(-1);
          if (prev?.kind === 'protect-end' && lastClosedProtectReason === reason && at - prev.at <= 25) {
            events.pop();
            activeProtectReason = reason;
            lastClosedProtectReason = undefined;
            return;
          }
          activeProtectReason = reason;
          lastClosedProtectReason = undefined;
          events.push({ kind: 'protect-start', at, reason });
        },
        protectEnd() {
          clock.check();
          lastClosedProtectReason = activeProtectReason;
          activeProtectReason = undefined;
          events.push({ kind: 'protect-end', at: clock.elapsed() });
        },
        press(x, y, at) {
          lastClosedProtectReason = undefined;
          const clamped = Math.max(events.at(-1)?.at ?? 0, Math.min(at, clock.elapsed()));
          events.push({ kind: 'press', at: clamped, x, y });
        },
      };

      let endMs = 0;
      try {
        await options.host.start(async (_png, timestamp) => {
          const monotonic = Math.max(timestamp, previous);
          origin ??= monotonic;
          previous = monotonic;
        }, fail);

        const deadline = performance.now() + 5000;
        while (origin === undefined) {
          clock.check();
          if (performance.now() > deadline) throw new Error('Timed out waiting for first frame');
          await new Promise(resolveDelay => setTimeout(resolveDelay, 5));
        }

        await options.perform(recorder);
        endMs = clock.elapsed();
        const finalSample = await options.host.sample(options.selectors);
        if (endMs > 0) {
          bounds.push({ tMs: endMs, boxes: finalSample.boxes });
        }
      } finally {
        await options.host.stop();
      }

      clock.check();
      const code = await resolveCodeMap(options.codeObserver);
      const frameCount = Math.max(1, Math.ceil((Math.max(endMs, previous - (origin ?? 0)) + 1) * fps / 1000));
      const manifest = TakeManifestV2Schema.parse({
        schemaVersion: 2,
        media: {
          kind: 'video',
          file: 'capture.mp4',
          width: Math.ceil(nativeWidth / 2) * 2,
          height: Math.ceil(nativeHeight / 2) * 2,
          scale: deviceScaleFactor,
          fps,
          frameCount,
        },
        provenance: {
          ...options.provenance,
          recordedAt: options.provenance.recordedAt ?? new Date().toISOString(),
        },
      });
      const take = TakeSchema.parse({
        ...manifest,
        events,
        bounds,
        ...(code ? { code } : {}),
      });
      const pin = `${sceneId}@mem-${nextId++}`;
      takes.set(pin, { pin, take });
      return pin;
    },

    async recordSnapshot(options: RecordSnapshotOptions): Promise<string> {
      const sceneId = NameSchema.parse(options.scene);
      if (!options.page && !options.capture) {
        throw new Error('recordSnapshot requires either a Playwright page or a custom capture callback.');
      }

      await options.preflight?.();
      await options.prepare?.();

      let image: Buffer;
      let file: 'capture.png' | 'capture.svg';
      let width: number;
      let height: number;
      let scale: 1 | 2;
      let boxes: BoundFrame['boxes'];

      if (options.capture) {
        const captured = await options.capture();
        image = captured.image;
        file = captured.file ?? 'capture.png';
        width = captured.width;
        height = captured.height;
        scale = MediaScaleSchema.parse(captured.scale);
        boxes = captured.boxes ?? {};
      } else {
        const page = options.page!;
        const sampled = await samplePageBounds(page, {
          selectors: options.selectors,
          dataRegions: options.dataRegions,
          extraBounds: options.extraBounds,
          disabledRegions: options.disabledRegions,
        });
        image = await page.screenshot({ type: 'png' });
        file = 'capture.png';
        scale = MediaScaleSchema.parse(sampled.scale);
        const dims = readPngDimensions(image);
        width = dims?.width ?? Math.round(sampled.width * scale);
        height = dims?.height ?? Math.round(sampled.height * scale);
        boxes = sampled.boxes;
      }

      const media = StillMediaSchema.parse({
        kind: 'still',
        file,
        width,
        height,
        scale,
        durationMs: options.durationMs ?? 5000,
      });
      const code = await resolveCodeMap(options.codeObserver);
      const manifest = TakeManifestV2Schema.parse({
        schemaVersion: 2,
        media,
        provenance: {
          ...options.provenance,
          recordedAt: options.provenance.recordedAt ?? new Date().toISOString(),
        },
      });
      const take = TakeSchema.parse({
        ...manifest,
        events: [],
        bounds: [{ tMs: 0, boxes }],
        ...(code ? { code } : {}),
      });
      const pin = `${sceneId}@mem-${nextId++}`;
      takes.set(pin, { pin, take, image });
      return pin;
    },
  };

  return { sink, takes };
}

let cachedBinaryPath: Promise<string> | undefined;

export function resolveCutStudioBin(): Promise<string> {
  cachedBinaryPath ??= (async () => {
    if (process.env.CUT_STUDIO_BIN) {
      return process.env.CUT_STUDIO_BIN;
    }

    const { stdout } = await execFileAsync('cargo', ['metadata', '--format-version', '1', '--no-deps'], {
      cwd: repoRoot,
    });
    const { target_directory: targetDirectory } = JSON.parse(stdout) as { target_directory: string };
    const ext = process.platform === 'win32' ? '.exe' : '';
    const debugBin = join(targetDirectory, 'debug', `cut-studio${ext}`);
    try {
      if ((await stat(debugBin)).isFile()) return debugBin;
    } catch {
      // Build debug binary if not present yet.
    }

    await execFileAsync('cargo', ['build', '-p', 'cut-studio-cli'], { cwd: repoRoot });
    return debugBin;
  })();

  return cachedBinaryPath;
}

export async function runCutStudio(
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ stdout: string; stderr: string }> {
  const bin = await resolveCutStudioBin();
  return execFileAsync(bin, [...args], {
    cwd: options.cwd ?? repoRoot,
    env: options.env ?? process.env,
    maxBuffer: 16 * 1024 * 1024,
  });
}

async function findFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolvePromise());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise<void>(resolvePromise => server.close(() => resolvePromise()));
  if (!port) throw new Error('Failed to allocate loopback port');
  return port;
}

export async function startNativeStudio(
  root: string,
  cut: string,
  pins: readonly string[] = [],
): Promise<{ origin: string; close(): Promise<void> }> {
  const bin = await resolveCutStudioBin();
  const port = await findFreePort();
  const args = ['studio', cut, ...pins, '--root', root, '--port', String(port)];
  const child = spawn(bin, args, {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';

  const origin = await new Promise<string>((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`Timed out starting native Studio server.\nstdout: ${stdoutBuf}\nstderr: ${stderrBuf}`));
    }, 15_000);

    child.stdout.on('data', (chunk: Buffer | string) => {
      stdoutBuf += chunk.toString();
      const match = /Cut Studio:\s*(http:\/\/127\.0\.0\.1:\d+)/.exec(stdoutBuf);
      if (match?.[1]) {
        clearTimeout(timer);
        resolvePromise(match[1]);
      }
    });

    child.stderr.on('data', (chunk: Buffer | string) => {
      stderrBuf += chunk.toString();
    });

    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Native Studio server exited early (code=${code}, signal=${signal}).\nstderr: ${stderrBuf}`));
    });
  });

  return {
    origin,
    async close() {
      if (child.exitCode !== null || child.killed) return;
      child.kill('SIGINT');
      await new Promise<void>(resolvePromise => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolvePromise();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolvePromise();
        });
      });
    },
  };
}
