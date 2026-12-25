import { execFile, spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  NameSchema,
  StillMediaSchema,
  TakeManifestV2Schema,
  TakeSchema,
  fps,
  initialClip,
  parseTakeFiles,
  type BoundFrame,
  type CodeMap,
  type CutManifest,
  type EvidenceEvent,
  type JsonValue,
  type Provenance,
  type StudioProject,
  type Take,
  type Takes,
} from '../src/core/index.ts';
import type {
  CommitMessage,
  EvidenceMessage,
  RecordTransport,
  ResultMessage,
  SnapshotHeader,
  VideoStartMessage,
} from '../src/capture/ipc-client.ts';
import type { ProducerConfig } from '../src/capture/index.ts';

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

export interface MemoryRecordedTake {
  readonly pin: string;
  readonly take: Take;
  readonly frames: readonly { readonly seq: number; readonly elapsedMs: number; readonly bytes: Buffer }[];
  readonly image?: Buffer | undefined;
}

/**
 * In-memory `RecordTransport` mimicking the native Rust supervisor so unit tests
 * exercise the real `runVideoRecording` / `runSnapshotRecording` session logic
 * without launching a subprocess.
 */
export function createMemoryRecordTransport(options: {
  readonly sceneId: string;
  readonly producer?: ProducerConfig | undefined;
  readonly rehearse?: boolean | undefined;
}): {
  readonly transport: RecordTransport;
  readonly takes: Map<string, MemoryRecordedTake>;
} {
  const sceneId = NameSchema.parse(options.sceneId);
  const takes = new Map<string, MemoryRecordedTake>();
  let nextId = 1;

  let videoStart: VideoStartMessage | undefined;
  let snapshot: { header: SnapshotHeader; bytes: Buffer } | undefined;
  const frames: Array<{ seq: number; elapsedMs: number; bytes: Buffer }> = [];
  const events: EvidenceEvent[] = [];
  const bounds: BoundFrame[] = [];
  let code: CodeMap | undefined;
  let metadata: Record<string, JsonValue> = {};
  let build: NonNullable<Provenance['build']> | undefined;
  let pendingResult: ResultMessage | undefined;

  const transport: RecordTransport = {
    checkAbort() {},

    async sendVideoStart(msg: VideoStartMessage) {
      videoStart = msg;
    },

    async sendFrame(seq: number, elapsedMs: number, pngBytes: Buffer) {
      frames.push({ seq, elapsedMs, bytes: pngBytes });
    },

    async sendSnapshot(header: SnapshotHeader, bytes: Buffer) {
      snapshot = { header, bytes };
    },

    async sendEvidence(msg: EvidenceMessage) {
      if (msg.events) events.push(...msg.events);
      if (msg.bounds) bounds.push(...msg.bounds);
      if (msg.code) code = msg.code;
      if (msg.metadata) metadata = { ...metadata, ...msg.metadata };
      if (msg.build) build = msg.build;
    },

    async sendCommit(msg: CommitMessage) {
      const mergedMetadata: Record<string, JsonValue> = {
        ...metadata,
        ...(options.rehearse ? { rehearse: true } : {}),
      };
      const provenance: Provenance = {
        recordedAt: new Date().toISOString(),
        ...(options.producer ? {
          producer: {
            name: options.producer.name,
            ...(options.producer.version !== undefined ? { version: options.producer.version } : {}),
          },
        } : {}),
        ...(build ? { build } : {}),
        ...(Object.keys(mergedMetadata).length ? { metadata: mergedMetadata } : {}),
      };

      const media = msg.kind === 'video'
        ? (() => {
            if (!videoStart) throw new Error('Commit without VideoStart');
            const frameCount = Math.max(1, Math.ceil((msg.endMs + 1) * fps / 1000));
            return {
              kind: 'video' as const,
              file: 'capture.mp4' as const,
              width: Math.ceil(videoStart.width / 2) * 2,
              height: Math.ceil(videoStart.height / 2) * 2,
              scale: videoStart.scale,
              fps,
              frameCount,
            };
          })()
        : (() => {
            if (!snapshot) throw new Error('Commit without Snapshot');
            return StillMediaSchema.parse({
              kind: 'still',
              file: snapshot.header.file,
              width: snapshot.header.width,
              height: snapshot.header.height,
              scale: snapshot.header.scale,
              durationMs: snapshot.header.durationMs,
            });
          })();

      const manifest = TakeManifestV2Schema.parse({
        schemaVersion: 2,
        media,
        provenance,
      });
      const take = TakeSchema.parse({
        ...manifest,
        events,
        bounds,
        ...(code ? { code } : {}),
      });
      const pin = `${sceneId}@mem-${nextId++}`;
      takes.set(pin, {
        pin,
        take,
        frames: [...frames],
        ...(snapshot ? { image: snapshot.bytes } : {}),
      });
      pendingResult = { ok: true, pin };
    },

    async waitResult(): Promise<ResultMessage> {
      if (!pendingResult) {
        return { ok: false, message: 'No commit received' };
      }
      return pendingResult;
    },
  };

  return { transport, takes };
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
