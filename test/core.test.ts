import { describe, expect, it } from 'vitest';
import { expect as requireValue } from '../src/expect.ts';
import { openProject } from '../src/project.ts';
import { previewLabel } from '../src/schema.ts';
import {
  availableLatency,
  compose,
  describeTarget,
  editableTrimLimits,
  evaluateCutAt,
  formatTarget,
  hitTestCodeCursor,
  intervalAtPlayhead,
  parseTarget,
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
    take.code = {
      schemaVersion: 1,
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

    const region = parseTarget('review');
    expect(region).toEqual({ kind: 'region', id: 'review' });
    expect(formatTarget(region!)).toBe('review');
    expect(describeTarget(region!, take.code)).toBe('review');

    const lines = parseTarget('lines:10-12');
    expect(lines).toEqual({ kind: 'code', start: { line: 10 }, end: { line: 12 } });
    expect(formatTarget(lines!)).toBe('lines:10-12');
    expect(describeTarget(lines!, take.code)).toBe('alpha (L10–12)');

    const cols = parseTarget('lines:10:8-10:15');
    expect(cols).toEqual({ kind: 'code', start: { line: 10, column: 8 }, end: { line: 10, column: 15 } });
    expect(formatTarget(cols!)).toBe('lines:10:8-10:15');
    expect(describeTarget(cols!, take.code)).toBe('L10:8–15');

    // Hit test in gutter selects whole lines; hit test inside text selects column.
    const view = {
      crop: { x: 0, y: 0, width: take.provenance.width, height: take.provenance.height },
      viewport: { x: 0, y: 0, width: 1280, height: 720 },
    };
    const gutterHit = hitTestCodeCursor(take.code, take, view, 0.205 * 1280, 0.225 * 720);
    expect(gutterHit).toEqual({ line: 10, inText: false });

    const textHit = hitTestCodeCursor(take.code, take, view, 0.255 * 1280, 0.225 * 720);
    expect(textHit).toEqual({ line: 10, col: 4, inText: true });
  });

  it('builds one validated Composition with OutputSpec, captions, source/output mapping, and diagnostics', async () => {
    const { project: { cut, takes } } = await openProject(import.meta.dirname, 'compose-test');
    const takeA = takeFor(takes, 'studio@example');
    const takeB = structuredClone(takeA);
    takeB.provenance.vsixSha256 = 'f'.repeat(64);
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

    take.provenance.buildTarget = 'internal-preview';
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

    expect(editableTrimLimits(clip, take, 'compression', 0)).toEqual({ min: 900, max: 2900 });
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
});
