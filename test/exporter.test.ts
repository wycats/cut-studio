import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect as requireValue } from '../src/expect.ts';
import { expect, it } from 'vitest';
import { exportCut, ffmpegArgs, planFrames, type ExportHost } from '../src/exporter.ts';
import { openProject } from '../src/project.ts';
import { evaluateCutAt, fps, takeFor } from '../src/timeline.ts';

it('selects exactly the preview frames across off-grid 4× edits and native punch-ins', async () => {
  const { project: { cut, takes } } = await openProject(import.meta.dirname, 'video');
  const clip = cut.clips[0];
  requireValue(clip, 'Missing sample clip');

  const take = takeFor(takes, clip.take);
  take.media = {
    kind: 'video',
    file: 'capture.mp4',
    width: take.media.width,
    height: take.media.height,
    scale: take.media.scale,
    fps: 30,
    frameCount: 210,
  };
  clip.chapter = { title: 'Test', durationMs: 150 };
  clip.compression = [{ startMs: 927, endMs: 2875, rate: 4 }];
  clip.punches = [...clip.spotlights];

  const { runs, count } = planFrames(cut, takes);
  expect(count).toBe(171);
  const frames = runs.flatMap(run => Array.from({ length: run.frames }, (_, i) => ({
    source: run.stride ? run.startFrame + i * run.stride : null,
    crop: run.crop,
  })));
  expect(frames).toEqual(Array.from({ length: count }, (_, index) => {
    const state = evaluateCutAt(cut, takes, index * 1000 / fps);
    return {
      source: state.chapter ? null : Math.floor(state.sourceMs * fps / 1000),
      crop: state.crop,
    };
  }));

  const punch = runs.filter(run => run.crop.width < take.media.width);
  const hold = punch.filter(run => run.frames > 1);
  expect(hold).toHaveLength(1);
  expect(hold[0]?.frames).toBeGreaterThanOrEqual(24);
  const transitions = punch.filter(run => run.frames === 1);
  expect(transitions.length).toBeGreaterThanOrEqual(18);
  expect(transitions.length).toBeLessThanOrEqual(26);

  const paths = new Map([[clip.take, '/two words/capture.mp4']]);
  const args = ffmpegArgs(runs, takes, paths, '%d.png', 'out.mp4');
  const graph = args[args.indexOf('-filter_complex') + 1];
  expect(args).toContain('/two words/capture.mp4');
  expect(graph).toMatch(/select='not\(mod\(n,4\)\)'/);
  expect(graph).toMatch(/crop=\d+:\d+:\d+:\d+:exact=1,scale=/);
  expect(graph).toMatch(/concat=.*overlay=0:0.*scale=1280:720/);
  expect(graph).not.toMatch(/drawtext|zoompan/);

  take.media.scale = 2;
  const retinaArgs = ffmpegArgs(runs, takes, paths, '%d.png', 'out.mp4');
  const retinaGraph = retinaArgs[retinaArgs.indexOf('-filter_complex') + 1];
  expect(retinaGraph).toMatch(/concat=.*overlay=0:0.*scale=2560:1440/);
});

it('handles exact 10-frame CFR video counts without dropping or overrunning the final frame', async () => {
  const { project: { cut, takes } } = await openProject(import.meta.dirname, 'exact-10-frames');
  const clip = cut.clips[0];
  requireValue(clip, 'Missing sample clip');

  const take = takeFor(takes, clip.take);
  take.media = {
    kind: 'video',
    file: 'capture.mp4',
    width: take.media.width,
    height: take.media.height,
    scale: take.media.scale,
    fps: 30,
    frameCount: 10,
  };
  take.events = [];
  clip.compression = [];
  clip.spotlights = [];
  clip.punches = [];
  clip.captions = [];

  const { runs, count } = planFrames(cut, takes);
  expect(count).toBe(10);
  const sourceFrames = runs.flatMap(run => Array.from({ length: run.frames }, (_, i) =>
    run.stride ? run.startFrame + i * run.stride : null)).filter((n): n is number => n !== null);
  expect(sourceFrames).toHaveLength(10);
  expect(Math.max(...sourceFrames)).toBe(9);
});

it('steps from zero, emits synchronized WebVTT, and cleans up after an encoder failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-export-'));
  const { project: { cut, takes } } = await openProject(root, 'example');
  const take = takeFor(takes, 'studio@example');
  take.media = { ...take.media, kind: 'still', file: 'capture.svg', durationMs: 100 };
  take.events = [];

  const clip = cut.clips[0];
  requireValue(clip, 'Missing sample clip');

  clip.compression = [];
  clip.spotlights = [];
  clip.captions = [{ startMs: 20, endMs: 90, text: 'Tiny take' }];

  const overlays: string[] = [];
  const host: ExportHost = {
    async prepareSource() {
      return 'still.png';
    },
    async rasterize(svg) {
      overlays.push(svg);
      return Buffer.from('frame');
    },
    async ffmpeg(args) {
      const pattern = args.find(arg => arg.endsWith('%d.png'));
      requireValue(pattern, 'Missing overlay input');
      expect(await readFile(pattern.replace('%d', '2'), 'utf8')).toBe('frame');

      const output = args.at(-1);
      requireValue(output, 'Missing movie output');
      await writeFile(output, 'encoded');
    },
  };

  try {
    const output = join(root, 'result.mp4');
    await exportCut(host, cut, takes, output);
    expect(overlays).toHaveLength(3);
    expect(overlays[0]).not.toContain('Tiny take');
    expect(overlays[1]).toContain('Tiny take');
    expect(overlays[2]).toContain('Tiny take');
    expect(await readFile(join(root, 'result.vtt'), 'utf8')).toContain('00:00:00.020 --> 00:00:00.090\nTiny take');

    host.ffmpeg = async () => { throw new Error('Encoding failed'); };
    await expect(exportCut(host, cut, takes, output)).rejects.toThrow('Encoding failed');
    expect(await readFile(output, 'utf8')).toBe('encoded');
    expect((await readdir(root)).sort()).toEqual(['result.mp4', 'result.vtt']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
