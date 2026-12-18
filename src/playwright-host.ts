import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { z } from 'zod';
import { expect } from '@workspace/utils/expect';
import type { ExportHost } from './exporter.ts';
import { renderOverlay, typography } from './overlay-svg.ts';
import { geist, type ProjectStore } from './project.ts';
import { canvas, evaluateCutAt, fps, takeFor } from './timeline.ts';

const run = promisify(execFile);

const probeSchema = z.object({
  streams: z.tuple([z.object({
    width: z.int(),
    height: z.int(),
    avg_frame_rate: z.string(),
    nb_frames: z.string().optional(),
  })]),
});

async function probe(path: string) {
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-of', 'json',
    '-show_entries', 'stream=width,height,avg_frame_rate,nb_frames', path,
  ]);

  return probeSchema.parse(JSON.parse(stdout)).streams[0];
}

export async function openExportHost(store: ProjectStore): Promise<ExportHost & { close(): Promise<void> }> {
  const { cut, takes } = store.project;
  const first = cut.clips[0];
  expect(first, 'Missing first clip');

  const { deviceScaleFactor } = takeFor(takes, first.take).provenance;
  const browser = await chromium.launch();
  try {
    // A transparent guard row keeps even opaque chapter PNGs RGBA. Switching pixel
    // formats mid-stream reinitializes FFmpeg's entire concat graph.
    const viewport = { ...canvas, height: canvas.height + 1 };
    const page = await browser.newPage({ viewport, deviceScaleFactor });
    const font = await readFile(geist, 'base64');
    const css = typography.replace('/geist.woff2', `data:font/woff2;base64,${font}`);
    await page.setContent(`<style>${css}body{margin:0;height:${canvas.height}px}svg{display:block}</style>`);
    await page.evaluate(async () => { await document.fonts.load('550 18px Geist'); });

    let lastSvg = '';
    let lastPng: Uint8Array | undefined;

    return {
      async seek(outputTimeMs) {
        const svg = renderOverlay(evaluateCutAt(cut, takes, outputTimeMs));
        if (svg === lastSvg && lastPng) return lastPng;

        await page.evaluate(html => { document.body.innerHTML = html; }, svg);
        lastSvg = svg;
        lastPng = await page.screenshot({ omitBackground: true, type: 'png' });
        return lastPng;
      },
      async prepareSource(pin, directory) {
        const path = store.mediaPath(pin);
        const { width, height, media, durationMs } = takeFor(takes, pin).provenance;
        if (media !== 'capture.svg') {
          const info = await probe(path);
          const expectedFrames = Math.round(durationMs * fps / 1000);
          if (info.width !== width || info.height !== height) {
            throw new Error(`Capture size differs from provenance: ${pin}`);
          }

          if (media === 'capture.mp4' && (
            info.avg_frame_rate !== `${fps}/1` || Number(info.nb_frames) !== expectedFrames
          )) {
            throw new Error(`Capture timing differs from provenance: ${pin}`);
          }

          return path;
        }

        const still = await browser.newPage({ viewport: { width, height } });
        try {
          const source = await readFile(path, 'base64');
          await still.setContent(`<body style="margin:0"><img width="${width}" height="${height}" src="data:image/svg+xml;base64,${source}"></body>`);
          await still.evaluate(() => document.images.item(0)?.decode());

          const png = join(directory, `${pin}.png`);
          await still.screenshot({ path: png });
          return png;
        } finally {
          await still.close();
        }
      },
      async ffmpeg(args, expectedFrames) {
        const output = args.at(-1);
        expect(output, 'Missing FFmpeg destination');

        await run('ffmpeg', args, { timeout: 30 * 60 * 1000 });
        const info = await probe(output);
        if (Number(info.nb_frames) !== expectedFrames) throw new Error('Incomplete export');
      },
      close: () => browser.close(),
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}
