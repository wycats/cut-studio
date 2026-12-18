import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect } from './expect.ts';
import { CutManifestSchema, type CutManifest, type Rect, type Takes } from './schema.ts';
import { compose, takeFor, type Composition } from './core/composition.ts';
import { formatWebVtt } from './core/captions.ts';
import { canvas, fps } from './core/constants.ts';
import { renderOverlay } from './core/overlay.ts';

export interface ExportHost {
  rasterize(svg: string): Promise<Uint8Array>;
  prepareSource(pin: string, directory: string): Promise<string>;
  ffmpeg(args: string[], expectedFrames: number): Promise<void>;
}

export interface FrameRun {
  take: string;
  startFrame: number;
  frames: number;
  stride: 0 | 1 | 4;
  crop: Rect;
  viewport: Rect;
}

function sameRect(a: Rect, b: Rect) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

// Group output samples rather than rounding each edit to a whole frame independently.
export function planFrames(composition: Composition): { count: number; runs: FrameRun[] };
export function planFrames(cut: CutManifest, takes: Takes): { count: number; runs: FrameRun[] };
export function planFrames(first: Composition | CutManifest, takes?: Takes) {
  const composition = takes ? compose(first as CutManifest, takes) : (first as Composition);
  const count = Math.ceil(composition.durationMs * fps / 1000);
  const runs: FrameRun[] = [];
  for (let i = 0; i < count; i++) {
    const state = composition.frameAtIndex(i);
    const { take, crop, viewport } = state;
    const { provenance } = takeFor(composition.takes, take);
    const rawFrame = Math.floor(state.sourceMs * fps / 1000 + 1e-8);
    // A CFR video's duration rounded to integer ms (e.g. 10 frames = 333 or 334 ms at 30 fps)
    // must never request a nonexistent frame past the last available source frame nor drop the last valid frame.
    const maxFrame = provenance.media === 'capture.mp4'
      ? Math.max(0, Math.round(provenance.durationMs * fps / 1000) - 1)
      : rawFrame;
    const startFrame = Math.min(rawFrame, maxFrame);
    const stride = state.chapter ? 0 : state.rate;
    const previous = runs.at(-1);
    if (previous && previous.take === take && previous.stride === stride &&
        previous.startFrame + previous.frames * stride === startFrame && sameRect(previous.crop, crop)) {
      previous.frames++;
    } else {
      runs.push({ take, crop, viewport, startFrame, frames: 1, stride });
    }
  }

  return { count, runs };
}

export function ffmpegArgs(
  runs: FrameRun[],
  takes: Takes,
  paths: ReadonlyMap<string, string>,
  overlays: string,
  destination: string,
) {
  const args = ['-nostdin', '-loglevel', 'error', '-xerror'];
  const filters: string[] = [];
  const first = runs[0];
  expect(first, 'No frames');

  const d = takeFor(takes, first.take).provenance.deviceScaleFactor;
  const width = canvas.width * d;
  const height = canvas.height * d;
  const rate = String(fps);
  for (const [index, run] of runs.entries()) {
    const { crop, viewport, take, frames, startFrame, stride } = run;
    const path = paths.get(take);
    expect(path, 'Missing prepared capture');

    const video = takeFor(takes, take).provenance.media === 'capture.mp4';
    if (!stride) {
      args.push('-f', 'lavfi', '-i', `color=black:s=${width}x${height}:r=${fps}`);
      filters.push(`[${index}:v]trim=end_frame=${frames},format=rgb24,setsar=1[v${index}]`);
      continue;
    }

    if (video) {
      const micros = Math.floor(startFrame * 1_000_000 / fps);
      args.push('-ss', `${micros}us`);

      // Each distinct transition crop opens an input. Avoid a decoder pool per single frame.
      if (frames === 1) args.push('-threads', '1');
    } else {
      args.push('-loop', '1', '-framerate', rate);
    }

    args.push('-i', path);
    const selection = video && stride === 4 ? "select='not(mod(n,4))'," : '';
    filters.push(`[${index}:v]${selection}trim=end_frame=${frames},setpts=N/(${fps}*TB),` +
      `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1,` +
      `scale=${viewport.width * d}:${viewport.height * d}:flags=lanczos,format=rgb24,` +
      `pad=${width}:${height}:${viewport.x * d}:${viewport.y * d},setsar=1[v${index}]`);
  }

  args.push('-framerate', rate, '-start_number', '0', '-i', overlays);
  const streams = runs.map((_, index) => `[v${index}]`).join('');
  filters.push(`${streams}concat=n=${runs.length}:v=1:a=0,settb=1/${fps},setpts=N[base]`);
  filters.push(`[${runs.length}:v]crop=${width}:${height}:0:0[overlay]`);
  filters.push(`[base][overlay]overlay=0:0:format=rgb:shortest=1,` +
    `scale=${width}:${height}:flags=lanczos,format=yuv420p[out]`);

  return [...args, '-filter_complex', filters.join(';'), '-map', '[out]', '-an', '-r', rate,
    '-c:v', 'libx264', '-crf', '16', '-movflags', '+faststart', destination];
}

export async function exportComposition(host: ExportHost, composition: Composition, output: string) {
  if (!output.endsWith('.mp4')) throw new Error('Expected MP4 destination');

  const { count, runs } = planFrames(composition);
  const work = await mkdtemp(join(dirname(output), '.render-'));
  try {
    const paths = new Map<string, string>();
    for (const pin of new Set(runs.map(run => run.take))) {
      paths.set(pin, await host.prepareSource(pin, work));
    }

    for (let i = 0; i < count; i++) {
      const svg = renderOverlay(composition.frameAtIndex(i));
      const png = await host.rasterize(svg);
      await writeFile(join(work, `${i}.png`), png);
    }

    const movie = join(work, 'cut.mp4');
    const captions = join(work, 'cut.vtt');
    await host.ffmpeg(ffmpegArgs(runs, composition.takes, paths, join(work, '%d.png'), movie), count);
    await writeFile(captions, formatWebVtt(composition.captions()));
    await rename(movie, output);
    await rename(captions, output.slice(0, -4) + '.vtt');
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function exportCut(host: ExportHost, cut: CutManifest, takes: Takes, output: string) {
  const parsed = CutManifestSchema.parse(cut);
  const composition = compose(parsed, takes);
  await exportComposition(host, composition, output);
}
