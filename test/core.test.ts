import { describe, expect, it } from 'vitest';
import { expect as requireValue } from '../src/expect.ts';
import { openProject, planFrames } from '../src/node/index.ts';
import {
  CutManifestSchema,
  availableLatency,
  compose,
  describeTarget,
  editableTrimLimits,
  evaluateCutAt,
  formatTarget,
  hitTestCodeCursor,
  initialClip,
  intervalAtPlayhead,
  parseTakeFiles,
  parseTarget,
  previewLabel,
  protectedWindows,
  renderOverlay,
  resolvePresentation,
  settledOpeningTime,
  takeFor,
  takeMarkers,
  webVtt,
} from '../src/core/index.ts';

describe('core composition and targets', () => {
  it('parses, formats, describes, and hit-tests targets through one canonical codec', async () => {
    const { project: { takes } } = await openProject(import.meta.dirname, 'target-test');
    const take = takeFor(takes, 'studio@example');
    const code = {
      mode: 'static' as const,
      file: 'src/demo.ts',
      x: 0.2,
      width: 0.6,
      textX: 0.22,
      charWidth: 0.01,
      lines: [
        { line: 10, y: 0.20, height: 0.05, text: 'export function alpha() {' },
        { line: 11, y: 0.25, height: 0.05, text: '  return 42;' },
        { line: 12, y: 0.30, height: 0.05, text: '}' },
      ],
      symbols: [{ name: 'alpha', kind: 'function', startLine: 10, endLine: 12 }],
    };
    take.code = code;

    const region = parseTarget('review');
    expect(region).toEqual({ kind: 'region', id: 'review' });
    expect(formatTarget(region!)).toBe('review');
    expect(describeTarget(region!, code)).toBe('review');

    const lines = parseTarget('lines:10-12');
    expect(lines).toEqual({ kind: 'code', start: { line: 10 }, end: { line: 12 } });
    expect(formatTarget(lines!)).toBe('lines:10-12');
    expect(describeTarget(lines!, code)).toBe('alpha (L10–12)');

    const cols = parseTarget('lines:10:8-10:15');
    expect(cols).toEqual({ kind: 'code', start: { line: 10, column: 8 }, end: { line: 10, column: 15 } });
    expect(formatTarget(cols!)).toBe('lines:10:8-10:15');
    expect(describeTarget(cols!, code)).toBe('L10:8–15');

    // Hit test in gutter selects whole lines; hit test inside text selects column.
    const view = {
      crop: { x: 0, y: 0, width: take.media.width, height: take.media.height },
      viewport: { x: 0, y: 0, width: 1280, height: 720 },
    };
    const gutterHit = hitTestCodeCursor(code, take, view, 0.205 * 1280, 0.225 * 720);
    expect(gutterHit).toEqual({ line: 10, inText: false });

    const textHit = hitTestCodeCursor(code, take, view, 0.255 * 1280, 0.225 * 720);
    expect(textHit).toEqual({ line: 10, col: 4, inText: true });
  });

  it('builds one validated Composition with OutputSpec, captions, source/output mapping, and diagnostics', async () => {
    const { project: { cut, takes } } = await openProject(import.meta.dirname, 'compose-test');
    const takeA = takeFor(takes, 'studio@example');
    takeA.provenance.build = { scope: 'marketplace', fingerprint: 'a'.repeat(64) };
    const takeB = structuredClone(takeA);
    takeB.provenance.build = { scope: 'marketplace', fingerprint: 'f'.repeat(64) };
    const allTakes = { ...takes, 'studio@second': takeB };
    const clipA = cut.clips[0];
    requireValue(clipA, 'Missing sample clip');
    cut.clips.push({ ...structuredClone(clipA), take: 'studio@second' });

    const comp = compose(cut, allTakes);
    expect(comp.output).toEqual({
      logicalWidth: 1280,
      logicalHeight: 720,
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
      fps: 30,
      frameCount: 330,
    });
    expect(comp.diagnostics).toHaveLength(1);
    expect(comp.diagnostics[0]).toMatchObject({ code: 'mixed-build', scope: 'marketplace', clipIndices: [0, 1] });
    expect(comp.sourceAt(comp.outputAt(1, 500))).toMatchObject({ clipIndex: 1, take: 'studio@second', sourceMs: 500 });
    expect(webVtt(comp)).toBe(webVtt(cut, allTakes));
  });

  it('enforces mandatory disclosure structurally even if evaluateCutAt is called directly', async () => {
    const { project: { cut, takes } } = await openProject(import.meta.dirname, 'policy-test');
    const take = takeFor(takes, 'studio@example');
    const clip = cut.clips[0];
    requireValue(clip, 'Missing sample clip');

    take.policy = { disclosure: { text: previewLabel, tint: 'preview' } };
    clip.boundary = 'Attempted override';
    clip.tint = 'light';

    expect(resolvePresentation(clip, take)).toEqual({
      boundary: previewLabel,
      tint: 'preview',
      editable: { boundary: false, tint: false },
    });
    // Structural enforcement: evaluating directly still resolves mandatory disclosure and tint.
    const frame = evaluateCutAt(cut, takes, 0);
    expect(frame.boundary).toBe(previewLabel);
    expect(frame.tint).toBe('preview');
  });

  it('exports editorial constraint helpers for trim limits, latency gaps, playhead intervals, and markers', async () => {
    const { project: { cut, takes } } = await openProject(import.meta.dirname, 'helpers-test');
    const take = takeFor(takes, 'studio@example');
    const clip = cut.clips[0];
    requireValue(clip, 'Missing sample clip');

    expect(editableTrimLimits(clip, take, 'compression', 0)).toEqual({ min: 0, max: 7000 });
    expect(
      editableTrimLimits(clip, { ...take, policy: { pacing: 'strict' } }, 'compression', 0),
    ).toEqual({ min: 900, max: 2900 });
    expect(availableLatency([{ startMs: 900, endMs: 2900 }], [{ startMs: 1200, endMs: 2000 }])).toEqual([
      { startMs: 900, endMs: 1200 },
      { startMs: 2000, endMs: 2900 },
    ]);
    expect(intervalAtPlayhead(clip.captions, 500)).toMatchObject({ index: 0 });
    expect(intervalAtPlayhead(clip.captions, 3000)).toBeUndefined();
    expect(settledOpeningTime({ chapter: { title: 'Intro', durationMs: 1400 } })).toBe(250);
    expect(settledOpeningTime({ chapter: { title: 'Short', durationMs: 200 } })).toBe(100);
    expect(settledOpeningTime({})).toBe(0);
    expect(takeMarkers(take).map(m => m.label)).toEqual(['Prompt', 'Approval', 'Verified']);
  });

  it('seeds initialClip compression from latencyWindows, reports realtime overrides, and keeps 4x output badges unconditional', async () => {
    const { project: { takes } } = await openProject(import.meta.dirname, 'pacing-defaults');
    const take = structuredClone(takeFor(takes, 'studio@example'));
    take.events = [
      { kind: 'wait-start', at: 1000, reason: 'deploy' },
      { kind: 'wait-end', at: 3000 },
      { kind: 'protect-start', at: 3500, reason: 'approval' },
      { kind: 'protect-start', at: 4500, reason: 'verification' },
      { kind: 'protect-end', at: 5500 },
      { kind: 'protect-start', at: 6000, reason: 'outro' },
    ];

    expect(protectedWindows(take.events, 7000)).toEqual([
      { startMs: 3500, endMs: 4500, reason: 'approval' },
      { startMs: 4500, endMs: 5500, reason: 'verification' },
      { startMs: 6000, endMs: 7000, reason: 'outro' },
    ]);

    const seeded = initialClip('deploy@take1', take);
    expect(seeded.compression).toEqual([{ startMs: 1000, endMs: 3000, rate: 4 }]);

    // Compressing an unmarked lead-in (0..900ms) succeeds with zero diagnostics and renders a 4× badge.
    seeded.compression = [
      { startMs: 0, endMs: 900, rate: 4 },
      { startMs: 1000, endMs: 3000, rate: 4 },
    ];
    const cleanComp = compose(CutManifestSchema.parse({ schemaVersion: 1, clips: [seeded] }), {
      'deploy@take1': take,
    });
    expect(cleanComp.diagnostics).toEqual([]);
    expect(renderOverlay(cleanComp.frameAt(100))).toContain('4×');

    // Compressing across sequential realtime beats succeeds in advisory mode with a structured diagnostic.
    seeded.compression = [{ startMs: 3400, endMs: 5000, rate: 4 }];
    const overrideComp = compose(CutManifestSchema.parse({ schemaVersion: 1, clips: [seeded] }), {
      'deploy@take1': take,
    });
    expect(overrideComp.diagnostics).toHaveLength(1);
    expect(overrideComp.diagnostics[0]).toMatchObject({
      code: 'realtime-override',
      clipIndex: 0,
      take: 'deploy@take1',
      span: { startMs: 3400, endMs: 5000 },
      reasons: ['approval', 'verification'],
    });
  });

  it('translates legacy v1 takes read-only into Evidence v2 preserving policy, build scope, and protection', () => {
    const translated = parseTakeFiles({
      manifest: {
        schemaVersion: 1,
        buildTarget: 'internal-preview',
        vsixSha256: 'b'.repeat(64),
        vscodeVersion: '1.150.0',
        copilotVersion: '0.78',
        modelId: 'example-model',
        media: 'capture.mp4',
        width: 2560,
        height: 1440,
        deviceScaleFactor: 2,
        durationMs: 333,
        fps: 30,
      },
      events: [
        { schemaVersion: 1, tMs: 50, event: 'latency-start', meta: { kind: 'model' } },
        { schemaVersion: 1, tMs: 150, event: 'latency-end' },
        { schemaVersion: 1, tMs: 200, event: 'approval-visible' },
        { schemaVersion: 1, tMs: 250, event: 'cdp-click', meta: { x: 0.5, y: 0.5 } },
        { schemaVersion: 1, tMs: 300, event: 'verified' },
      ],
      bounds: [{ schemaVersion: 1, tMs: 0, boxes: {} }],
      recordedAt: '2026-12-18T00:00:00.000Z',
    });

    expect(translated.schemaVersion).toBe(2);
    expect(translated.media).toEqual({
      kind: 'video',
      file: 'capture.mp4',
      width: 2560,
      height: 1440,
      scale: 2,
      fps: 30,
      frameCount: 10,
    });
    expect(translated.policy).toEqual({
      disclosure: { text: previewLabel, tint: 'preview' },
    });
    expect(translated.provenance.build).toEqual({
      scope: 'internal-preview',
      fingerprint: 'b'.repeat(64),
    });
    expect(takeMarkers(translated).map(m => m.label)).toEqual(['Approval', 'Verified']);
  });

  it('plans exact frame counts with zero drift across 101 repeated 10-frame 30fps videos', async () => {
    const { project: { takes } } = await openProject(import.meta.dirname, 'exact-ticks');
    const take = structuredClone(takeFor(takes, 'studio@example'));
    take.media = {
      kind: 'video',
      file: 'capture.mp4',
      width: 1280,
      height: 720,
      scale: 1,
      fps: 30,
      frameCount: 10,
    };
    take.events = [];

    const cut = CutManifestSchema.parse({
      schemaVersion: 1,
      clips: Array.from({ length: 101 }, () => ({ take: 'short@one' })),
    });
    const { count } = planFrames(cut, { 'short@one': take });
    expect(count).toBe(1010);
  });
});
