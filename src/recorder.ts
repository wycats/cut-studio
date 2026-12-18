import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@workspace/utils/expect';
import { sceneDriver, type SceneDriver } from './drivers.ts';
import { SceneManifestSchema, TakeSchema, type SceneManifest, type TakeCodeMap, type TakeEvent } from './schema.ts';
import { capture, ffmpeg, workbenchCapture, type CaptureHost, type Encoder } from './screencast.ts';
import type { DemoStage, DemoStageHandle } from './stage.ts';

interface Recording {
  root: string;
  scene: SceneManifest;
  handle: DemoStageHandle;
  driver: SceneDriver & {
    readonly codeMap?: () => Promise<TakeCodeMap | undefined>;
  };
  host: CaptureHost;
  encoder: Encoder;
}

function rows(data: unknown[]) {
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
    const events: TakeEvent[] = [];
    const { media, bounds } = await capture(host, encoder, directory, driver.trackedSelectors, clock =>
      driver.perform({
        ...clock,
        mark(event) {
          clock.check();
          events.push({ schemaVersion: 1, event, tMs: clock.elapsed(), meta: {} });
        },
        latency(kind, active) {
          clock.check();
          if (active) {
            events.push({ schemaVersion: 1, event: 'latency-start', tMs: clock.elapsed(), meta: { kind } });
          } else {
            events.push({ schemaVersion: 1, event: 'latency-end', tMs: clock.elapsed(), meta: {} });
          }
        },
        press(x, y, at) {
          const tMs = Math.max(events.at(-1)?.tMs ?? 0, Math.min(at, clock.elapsed()));
          events.push({ schemaVersion: 1, event: 'cdp-click', tMs, meta: { x, y } });
        },
      }));

    const code = await driver.codeMap?.();
    const take = TakeSchema.parse({
      events, bounds,
      ...(code ? { code } : {}),
      provenance: {
        schemaVersion: 1,
        buildTarget: scene.profile === 'internal' ? 'internal-preview' : 'marketplace',
        vsixSha256: handle.vsixSha256 ?? '0'.repeat(64),
        vscodeVersion: handle.vscodeVersion,
        copilotVersion: handle.copilotVersion,
        modelId: driver.modelId,
        ...media,
      },
    });
    const file = await stat(join(directory, take.provenance.media));
    if (!file.isFile() || !file.size) throw new Error('Missing encoded capture');

    await writeFile(join(directory, 'events.jsonl'), rows(take.events));
    await writeFile(join(directory, 'bounds.jsonl'), rows(take.bounds));
    await writeFile(join(directory, 'provenance.json'), JSON.stringify(take.provenance, null, 2) + '\n');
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
