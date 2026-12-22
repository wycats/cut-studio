import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  CutManifestSchema,
  compose,
  parseTakeFiles,
  type CutManifest,
  type Take,
} from '../../src/core/index.ts';
import {
  defineWebScene,
  defineWebSnapshot,
  extractMonacoCodeMap,
  trustedClick,
} from '../../src/capture/index.ts';
import { defineConfig, runScene } from '../../src/node/index.ts';

const execFileAsync = promisify(execFile);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '../..');
const demoDir = join(repoRoot, 'site', 'demo');
const tempRoot = join(repoRoot, '.demo-takes', 'recording');
const localMediaRoot = join(repoRoot, '.demo-takes', 'media');
const trackedTakesRoot = join(repoRoot, 'site', 'takes');
const manifestPath = join(trackedTakesRoot, 'media-manifest.json');

interface MediaEntry {
  readonly file: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly localPath: string;
  readonly blobUrl?: string;
}

type MediaManifest = Record<string, MediaEntry>;

const uploadRequested = process.argv.includes('--upload');

const mimeTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

async function startFixtureServer() {
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const rel = pathname === '/' ? 'deploy-app.html' : pathname.replace(/^\/+/, '');
    const target = resolve(demoDir, rel);
    if (!target.startsWith(demoDir)) {
      res.writeHead(403).end();
      return;
    }

    try {
      const body = await readFile(target);
      res.writeHead(200, { 'Content-Type': mimeTypes[extname(target)] ?? 'application/octet-stream' }).end(body);
    } catch {
      res.writeHead(404).end('Not found');
    }
  });

  await new Promise<void>(resolvePromise => server.listen(0, '127.0.0.1', resolvePromise));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind demo server');
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>(resolvePromise => server.close(() => resolvePromise())),
  };
}

async function optimizeVideoForScrubbing(inputPath: string, outputPath: string) {
  await mkdir(dirname(outputPath), { recursive: true });
  await execFileAsync('ffmpeg', [
    '-y',
    '-i', inputPath,
    '-an',
    '-c:v', 'libx264',
    '-preset', 'medium',
    '-crf', '18',
    '-g', '30',
    '-keyint_min', '30',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    outputPath,
  ]);
}

async function uploadToVercelBlob(
  pathname: string,
  body: Buffer,
  contentType: string,
): Promise<string> {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) {
    throw new Error('BLOB_READ_WRITE_TOKEN is required when running with --upload');
  }

  const response = await fetch(`https://blob.vercel-storage.com/${pathname}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'x-api-version': '7',
      'x-content-type': contentType,
      'x-add-random-suffix': '0',
      'x-allow-overwrite': '1',
      'x-cache-control-max-age': '31536000',
    },
    body: new Uint8Array(body),
  });

  if (!response.ok) {
    throw new Error(`Vercel Blob upload failed (${response.status}): ${await response.text()}`);
  }

  const payload = await response.json() as { url?: string };
  if (!payload.url) throw new Error('Vercel Blob response missing url');
  return payload.url;
}

async function readExistingManifest(): Promise<MediaManifest> {
  try {
    return JSON.parse(await readFile(manifestPath, 'utf8')) as MediaManifest;
  } catch {
    return {};
  }
}

async function copyTrackedEvidence(takeDir: string, scene: string) {
  const dest = join(trackedTakesRoot, scene);
  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });

  for (const file of ['take.json', 'events.jsonl', 'bounds.jsonl', 'code.json']) {
    try {
      await copyFile(join(takeDir, file), join(dest, file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

const server = await startFixtureServer();
try {
  await rm(tempRoot, { recursive: true, force: true });
  await mkdir(tempRoot, { recursive: true });

  const config = defineConfig({
    root: tempRoot,
    defaultCut: 'site-demo',
    producer: { name: 'cut-studio-site', version: '0.2.0' },
    scenes: {
      'deploy-preview': defineWebScene({
        url: `${server.origin}/deploy-app.html`,
        viewport: { width: 1280, height: 720 },
        deviceScaleFactor: 1,
        selectors: {
          pipeline: '#controls',
          status: '#status',
          approval: '#confirm-card',
          approve: '#approve',
          editor: '[data-cut-region="editor"]',
        },
        codeObserver: page => extractMonacoCodeMap(page, { file: 'src/deploy.ts' }),
        async run({ page, recorder }) {
          await delay(350);
          recorder.mark('start', 'Start');
          await trustedClick(page.locator('#run-build'), recorder);
          recorder.mark('checks-started', 'Checks');
          recorder.waitStart('verification');

          await page.locator('#confirm-card[data-state="ready"]').waitFor({ state: 'visible' });
          recorder.waitEnd();
          recorder.mark('approval-ready', 'Gate');

          recorder.protectStart('approval');
          await delay(550);
          await trustedClick(page.locator('#approve'), recorder);
          await page.locator('#confirm-card[data-state="published"]').waitFor({ state: 'visible' });
          await delay(550);
          recorder.protectEnd();

          recorder.mark('verified', 'Live');
          await delay(650);
        },
      }),
      'evidence-split': defineWebSnapshot({
        url: `${server.origin}/split-pane.html`,
        viewport: { width: 1280, height: 720 },
        deviceScaleFactor: 1,
        durationMs: 6000,
        codeObserver: page => extractMonacoCodeMap(page, { paneNames: ['left', 'right'] }),
      }),
    },
  });

  const existingManifest = await readExistingManifest();
  const nextManifest: MediaManifest = { ...existingManifest };

  for (const scene of ['deploy-preview', 'evidence-split'] as const) {
    console.log(`Recording ${scene}...`);
    const recordedPin = await runScene(config, scene);
    const takeDir = join(tempRoot, 'takes', ...recordedPin.split('@'));
    const pin = `${scene}@demo`;
    await copyTrackedEvidence(takeDir, scene);

    const takeJson = JSON.parse(await readFile(join(takeDir, 'take.json'), 'utf8')) as {
      media: { kind: 'video' | 'still'; file: string };
    };
    const mediaFile = takeJson.media.file;
    const rawMediaPath = join(takeDir, mediaFile);
    const localMediaDir = join(localMediaRoot, scene);
    const localMediaPath = join(localMediaDir, mediaFile);
    await mkdir(localMediaDir, { recursive: true });

    if (mediaFile.endsWith('.mp4')) {
      await optimizeVideoForScrubbing(rawMediaPath, localMediaPath);
    } else {
      await copyFile(rawMediaPath, localMediaPath);
    }

    const bytes = await readFile(localMediaPath);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const info = await stat(localMediaPath);

    let blobUrl = existingManifest[pin]?.sha256 === sha256 ? existingManifest[pin]?.blobUrl : undefined;
    if (uploadRequested) {
      const ext = extname(mediaFile);
      const blobPath = `cut-studio-site/takes/${scene}/${sha256.slice(0, 12)}${ext}`;
      blobUrl = await uploadToVercelBlob(
        blobPath,
        bytes,
        mimeTypes[ext] ?? 'application/octet-stream',
      );
      console.log(`Uploaded ${pin} -> ${blobUrl}`);
    }

    nextManifest[pin] = {
      file: mediaFile,
      sha256,
      bytes: info.size,
      localPath: `_demo-media/${scene}/${mediaFile}`,
      ...(blobUrl ? { blobUrl } : {}),
    };
    console.log(`Prepared ${pin}: ${mediaFile} (${(info.size / 1024).toFixed(1)} KiB, sha256:${sha256.slice(0, 12)})`);
  }

  await writeFile(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`, 'utf8');
  console.log(`Updated ${manifestPath}`);

  // Derive and validate demo-cut.json directly from the recorded evidence timestamps so it never drifts.
  async function loadTrackedTake(scene: string): Promise<Take> {
    const dir = join(trackedTakesRoot, scene);
    const readJsonl = async (name: string) =>
      (await readFile(join(dir, name), 'utf8'))
        .split(/\r?\n/)
        .filter(Boolean)
        .map(line => JSON.parse(line) as unknown);
    const manifest = JSON.parse(await readFile(join(dir, 'take.json'), 'utf8')) as {
      provenance?: { recordedAt?: string };
    };
    let code: unknown;
    try {
      code = JSON.parse(await readFile(join(dir, 'code.json'), 'utf8'));
    } catch {
      // Optional code map.
    }
    return parseTakeFiles({
      manifest,
      events: await readJsonl('events.jsonl'),
      bounds: await readJsonl('bounds.jsonl'),
      ...(code !== undefined ? { code } : {}),
      recordedAt: manifest.provenance?.recordedAt ?? new Date().toISOString(),
    });
  }

  const deployTake = await loadTrackedTake('deploy-preview');
  const splitTake = await loadTrackedTake('evidence-split');
  const waitStart = deployTake.events.find(e => e.kind === 'wait-start')?.at ?? 450;
  const waitEnd = deployTake.events.find(e => e.kind === 'wait-end')?.at ?? 2700;
  const protectStart = deployTake.events.find(e => e.kind === 'protect-start')?.at ?? waitEnd;
  const protectEnd = deployTake.events.find(e => e.kind === 'protect-end')?.at ?? protectStart + 1000;
  const deployEnd = Math.floor((deployTake.media.kind === 'video' ? (deployTake.media.frameCount / deployTake.media.fps) * 1000 : deployTake.media.durationMs) - 30);

  const demoCut: CutManifest = CutManifestSchema.parse({
    schemaVersion: 1,
    inset: 0.9,
    clips: [
      {
        take: 'deploy-preview@demo',
        tint: 'dark',
        pressRings: true,
        chapter: {
          title: 'Preview Deploy Gate',
          subtitle: 'Live capture · evidence-gated 4× wait acceleration',
          durationMs: 1400,
        },
        captions: [
          {
            startMs: Math.max(0, waitStart - 80),
            endMs: waitEnd - 20,
            text: 'Unprotected wait windows compress 4× without skipping frames.',
          },
          {
            startMs: protectStart,
            endMs: protectEnd,
            text: 'Protected approval beats stay at 1× with tracked spotlight and press rings.',
          },
          {
            startMs: protectEnd + 10,
            endMs: deployEnd,
            text: 'Code maps spotlight exact function lines right over recorded video.',
          },
        ],
        spotlights: [
          { startMs: waitStart, endMs: waitEnd, target: 'pipeline' },
          { startMs: protectStart, endMs: protectEnd, target: 'approval' },
          { startMs: protectEnd + 10, endMs: deployEnd, target: 'lines:7-14' },
        ],
        punches: [
          { startMs: protectStart + 40, endMs: Math.max(protectStart + 200, protectEnd - 30), target: 'approval' },
        ],
        compression: [
          { startMs: waitStart, endMs: waitEnd, rate: 4 },
        ],
      },
      {
        take: 'evidence-split@demo',
        tint: 'dark',
        pressRings: false,
        durationMs: 6000,
        chapter: {
          title: 'Immutable Evidence, Non-Destructive Cut',
          subtitle: 'Snapshot · multi-pane code maps & multi-target intervals',
          durationMs: 1300,
        },
        captions: [
          { startMs: 0, endMs: 2000, text: 'One pure Composition engine drives both browser preview and FFmpeg export.' },
          { startMs: 2100, endMs: 4200, text: 'Highlight related lines across left and right code panes simultaneously.' },
          { startMs: 4300, endMs: 6000, text: 'Adjust still clip pacing and targets anytime without re-recording.' },
        ],
        spotlights: [
          { startMs: 100, endMs: 2000, target: ['evidence-node', 'composition-node', 'outputs-node'] },
          { startMs: 2100, endMs: 4200, target: ['left:lines:2-8', 'right:lines:2-8'] },
          { startMs: 4300, endMs: 5950, target: ['left:lines:10-14', 'right:lines:10-14'] },
        ],
        punches: [
          { startMs: 4350, endMs: 5900, target: ['left:lines:10-14', 'right:lines:10-14'] },
        ],
        compression: [],
      },
    ],
  });

  compose(demoCut, {
    'deploy-preview@demo': deployTake,
    'evidence-split@demo': splitTake,
  });

  const demoCutPath = join(trackedTakesRoot, 'demo-cut.json');
  await writeFile(demoCutPath, `${JSON.stringify(demoCut, null, 2)}\n`, 'utf8');
  console.log(`Validated and updated ${demoCutPath}`);
} finally {
  await server.close();
}
