import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from './expect.ts';
import { sceneDriver, type SceneDriver } from './drivers.ts';
import {
  TakeSchema,
  previewLabel,
  type CodeMap,
  type EvidenceEvent,
} from './core/index.ts';
import { SceneManifestSchema, type SceneManifest } from './schema.ts';
import { capture, ffmpeg, workbenchCapture, type CaptureHost, type Encoder } from './screencast.ts';
import type { DemoStage, DemoStageHandle } from './stage.ts';

interface Recording {
  root: string;
  scene: SceneManifest;
  handle: DemoStageHandle;
  driver: SceneDriver & {
    readonly codeMap?: () => Promise<CodeMap | undefined>;
  };
  host: CaptureHost;
  encoder: Encoder;
}

function rows(data: readonly unknown[]) {
  return data.map(row => JSON.stringify(row) + '\n').join('');
}

export async function writeTake({ root, scene, handle, driver, host, encoder }: Recording) {
  if (handle.profile !== scene.profile) throw new Error('Scene and stage profile differ');
  await driver.preflight();

  const id = randomUUID();
  const parent = join(root, 'takes', SceneManifestSchema.shape.id.parse(scene.id));
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(parent, '.recording-'));
  try {
    const events: EvidenceEvent[] = [];
    const { media, bounds } = await capture(host, encoder, directory, driver.trackedSelectors, clock =>
      driver.perform({
        ...clock,
        mark(event) {
          clock.check();
          const at = clock.elapsed();
          switch (event) {
            case 'prompt-submitted':
              events.push({ kind: 'marker', at, name: event, label: 'Prompt' });
              break;
            case 'approval-visible':
              events.push(
                { kind: 'marker', at, name: event, label: 'Approval' },
                { kind: 'protect-start', at, reason: 'approval' },
              );
              break;
            case 'approved':
              events.push(
                { kind: 'marker', at, name: event },
                { kind: 'protect-start', at, reason: 'approval' },
              );
              break;
            case 'verification-started':
              events.push(
                { kind: 'marker', at, name: event },
                { kind: 'protect-start', at, reason: 'verification' },
              );
              break;
            case 'verified':
              events.push(
                { kind: 'protect-end', at },
                { kind: 'marker', at, name: event, label: 'Verified' },
              );
              break;
            default:
              events.push({ kind: 'marker', at, name: event });
              break;
          }
        },
        latency(kind, active) {
          clock.check();
          const at = clock.elapsed();
          if (active) {
            events.push({ kind: 'wait-start', at, reason: kind });
          } else {
            events.push({ kind: 'wait-end', at });
          }
        },
        press(x, y, at) {
          const clamped = Math.max(events.at(-1)?.at ?? 0, Math.min(at, clock.elapsed()));
          events.push({ kind: 'press', at: clamped, x, y });
        },
      }));

    const code = await driver.codeMap?.();
    const buildTarget = scene.profile === 'internal' ? 'internal-preview' : 'marketplace';
    const recordedAt = new Date().toISOString();
    const manifest = {
      schemaVersion: 2 as const,
      media,
      provenance: {
        recordedAt,
        producer: { name: 'vscode-vercel' },
        ...(handle.vsixSha256 ? { build: { scope: buildTarget, fingerprint: handle.vsixSha256 } } : {}),
        metadata: {
          'vscode-vercel': {
            buildTarget,
            vscodeVersion: handle.vscodeVersion,
            copilotVersion: handle.copilotVersion,
            modelId: driver.modelId,
          },
        },
      },
      ...(scene.profile === 'internal'
        ? { policy: { disclosure: { text: previewLabel, tint: 'preview' as const } } }
        : {}),
    };

    const take = TakeSchema.parse({
      ...manifest,
      events,
      bounds: bounds.map(({ tMs, boxes }) => ({ tMs, boxes })),
      ...(code ? { code } : {}),
    });

    const file = await stat(join(directory, take.media.file));
    if (!file.isFile() || !file.size) throw new Error('Missing encoded capture');

    await writeFile(join(directory, 'events.jsonl'), rows(take.events));
    await writeFile(join(directory, 'bounds.jsonl'), rows(take.bounds));
    await writeFile(join(directory, 'take.json'), JSON.stringify(manifest, null, 2) + '\n');
    if (take.code) {
      await writeFile(join(directory, 'code.json'), JSON.stringify(take.code, null, 2) + '\n');
    }
    await rename(directory, join(parent, id));
    return `${scene.id}@${id}`;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function record(
  stage: DemoStage,
  root: string,
  scenePath: string,
  options: { cdp?: string; rehearse?: boolean } = {},
) {
  const scene = SceneManifestSchema.parse(JSON.parse(await readFile(scenePath, 'utf8')));
  const handle = await stage.status(scene.profile);
  expect(handle, `Open the ${scene.profile} stage first`);
  if (options.cdp !== undefined && options.cdp !== handle.cdpUrl) throw new Error('Wrong stage endpoint');

  const session = await stage.attach(handle.cdpUrl);
  try {
    const driver = await sceneDriver({
      page: session.page, root, scene, handle, rehearse: options.rehearse ?? false,
    });
    return await writeTake({ root, scene, handle, driver, host: workbenchCapture(session), encoder: ffmpeg });
  } finally {
    await session.close();
  }
}
