import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  NameSchema,
  TakeManifestV2Schema,
  TakeSchema,
  type CodeMap,
  type EvidenceEvent,
  type PresentationPolicy,
  type Provenance,
} from '../core/index.ts';
import { capture, type CaptureClock, type CaptureHost, type Selectors } from './cdp.ts';
import type { CodeObserver } from './code.ts';
import { ffmpeg, type Encoder } from './sequence.ts';

export interface EvidenceRecorder extends CaptureClock {
  mark(name: string, label?: string): void;
  waitStart(reason: string): void;
  waitEnd(): void;
  protectStart(reason: string): void;
  protectEnd(): void;
  press(x: number, y: number, at: number): void;
}

export interface RecordTakeOptions {
  root: string;
  scene: string;
  host: CaptureHost;
  encoder?: Encoder;
  selectors: Selectors;
  preflight?: () => Promise<void>;
  perform: (recorder: EvidenceRecorder) => Promise<void>;
  provenance: Omit<Provenance, 'recordedAt'> & { recordedAt?: string };
  policy?: PresentationPolicy;
  codeObserver?: CodeObserver | (() => Promise<CodeMap | undefined>);
}

function rows(data: readonly unknown[]) {
  return data.map(row => JSON.stringify(row) + '\n').join('');
}

async function resolveCodeMap(
  observer: RecordTakeOptions['codeObserver'],
): Promise<CodeMap | undefined> {
  if (!observer) return undefined;
  return typeof observer === 'function' ? observer() : observer.observe();
}

export async function recordTake(options: RecordTakeOptions): Promise<string> {
  const sceneId = NameSchema.parse(options.scene);
  await options.preflight?.();

  const id = randomUUID();
  const parent = join(options.root, 'takes', sceneId);
  await mkdir(parent, { recursive: true, mode: 0o700 });

  const directory = await mkdtemp(join(parent, '.recording-'));
  try {
    const events: EvidenceEvent[] = [];
    const encoder = options.encoder ?? ffmpeg;

    const { media, bounds } = await capture(
      options.host,
      encoder,
      directory,
      options.selectors,
      clock => options.perform({
        ...clock,
        mark(name, label) {
          clock.check();
          events.push({
            kind: 'marker',
            at: clock.elapsed(),
            name,
            ...(label !== undefined ? { label } : {}),
          });
        },
        waitStart(reason) {
          clock.check();
          events.push({ kind: 'wait-start', at: clock.elapsed(), reason });
        },
        waitEnd() {
          clock.check();
          events.push({ kind: 'wait-end', at: clock.elapsed() });
        },
        protectStart(reason) {
          clock.check();
          events.push({ kind: 'protect-start', at: clock.elapsed(), reason });
        },
        protectEnd() {
          clock.check();
          events.push({ kind: 'protect-end', at: clock.elapsed() });
        },
        press(x, y, at) {
          const clamped = Math.max(events.at(-1)?.at ?? 0, Math.min(at, clock.elapsed()));
          events.push({ kind: 'press', at: clamped, x, y });
        },
      }),
    );

    const code = await resolveCodeMap(options.codeObserver);
    const manifest = TakeManifestV2Schema.parse({
      schemaVersion: 2,
      media,
      provenance: {
        ...options.provenance,
        recordedAt: options.provenance.recordedAt ?? new Date().toISOString(),
      },
      ...(options.policy ? { policy: options.policy } : {}),
    });

    const take = TakeSchema.parse({
      ...manifest,
      events,
      bounds,
      ...(code ? { code } : {}),
    });

    const encodedFile = await stat(join(directory, take.media.file));
    if (!encodedFile.isFile() || !encodedFile.size) {
      throw new Error('Missing encoded capture');
    }

    await writeFile(join(directory, 'events.jsonl'), rows(take.events));
    await writeFile(join(directory, 'bounds.jsonl'), rows(take.bounds));
    await writeFile(join(directory, 'take.json'), JSON.stringify(manifest, null, 2) + '\n');
    if (take.code) {
      await writeFile(join(directory, 'code.json'), JSON.stringify(take.code, null, 2) + '\n');
    }

    await rename(directory, join(parent, id));
    return `${sceneId}@${id}`;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
