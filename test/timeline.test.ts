import { expect as requireValue } from '../src/expect.ts';
import { describe, expect, it } from 'vitest';
import {
  boxAt,
  codeRangeBoxes,
  compose,
  evaluateCutAt,
  layout,
  parseBoundFrame,
  parseCut,
  parseEvidenceEvent,
  parseLineTarget,
  parseTake,
  parseTakeFiles,
  parseTakeManifest,
  previewLabel,
  renderOverlay,
  sourceToOutput,
  takeFor,
  validateCut,
  webVtt,
} from '../src/core/node.ts';
import { loadSampleProject } from './helpers.ts';

async function fixture() {
  const { cut, takes } = await loadSampleProject('test');
  const take = takeFor(takes, 'studio@example');
  const clip = cut.clips[0];
  requireValue(clip, 'Missing example clip');

  return { cut, takes, clip, take, at: (t: number) => evaluateCutAt(cut, takes, t) };
}

describe('versioned evidence', () => {
  it('keeps immutable take manifests separate from editorial data', () => {
    const manifest = {
      schemaVersion: 2 as const,
      media: {
        kind: 'still' as const,
        file: 'capture.svg' as const,
        width: 1280,
        height: 720,
        scale: 1 as const,
        durationMs: 3000,
      },
      provenance: {
        recordedAt: '2026-01-01T00:00:00.000Z',
        producer: { name: 'test-producer' },
      },
    };

    expect(parseTakeManifest(manifest)).toEqual(manifest);
    expect(() => parseTakeManifest({ ...manifest, captions: [] })).toThrow();
    expect(() =>
      parseTakeFiles({
        manifest: {
          schemaVersion: 1,
          buildTarget: 'marketplace',
          vsixSha256: 'a'.repeat(64),
          vscodeVersion: '1.150.0',
          copilotVersion: '0.78',
          modelId: 'example-model',
          media: 'capture.mp4',
          width: 1280,
          height: 720,
          deviceScaleFactor: 1,
          durationMs: 1000,
          fps: 30,
        },
        events: [{ schemaVersion: 2, event: 'verified', tMs: 1 }],
        bounds: [],
        recordedAt: '2026-01-01T00:00:00.000Z',
      }),
    ).toThrow();
  });

  it('rejects unbounded rectangles, unordered frames and invalid time tracks', async () => {
    const { cut, clip, take } = await fixture();
    const frame = take.bounds[0];
    requireValue(frame, 'Missing example bounds');
    const badBox = { x: 0.9, width: 0.2, y: 0, height: 1 };

    expect(() => parseBoundFrame({ ...frame, boxes: { button: badBox } })).toThrow();
    expect(() => parseTake({ ...take, bounds: [frame, frame] })).toThrow();
    expect(parseCut({ ...cut, clips: [clip, clip] }).clips).toHaveLength(2);

    clip.compression.push({ startMs: 2500, endMs: 3000, rate: 4 });
    expect(() => parseCut(cut)).toThrow(/disjoint/);
  });

  it('advises on realtime overrides by default and enforces latency evidence under strict pacing', async () => {
    const { cut, clip, takes, take } = await fixture();
    take.events.splice(5, 0,
      { kind: 'wait-start', at: 3100, reason: 'model' },
      { kind: 'wait-end', at: 4000 },
    );
    clip.compression = [{ startMs: 3100, endMs: 4000, rate: 4 }];

    // Default advisory pacing permits post-recording compression and flags realtime overrides.
    const advisory = compose(cut, takes);
    expect(advisory.diagnostics).toEqual([
      expect.objectContaining({
        code: 'realtime-override',
        clipIndex: 0,
        span: { startMs: 3100, endMs: 4000 },
        reasons: ['approval'],
      }),
    ]);
    advisory.free();

    // Strict pacing policy restores the hard evidence gate.
    take.policy = { pacing: 'strict' };
    expect(() => validateCut(cut, takes)).toThrow(/latency/);

    clip.compression = [{ startMs: 900, endMs: 2000, rate: 4 }];
    take.events.splice(2, 0, parseEvidenceEvent({ kind: 'marker', name: 'retry', at: 1700 }));
    expect(() => validateCut(cut, takes)).toThrow(/latency/);
  });
});

describe('deterministic timeline', () => {
  it('maps both directions across multiple waits, cards and exact cut boundaries', async () => {
    const { cut, takes, clip, at } = await fixture();
    clip.chapter = { title: 'One', durationMs: 500 };
    clip.compression = [
      { startMs: 900, endMs: 1300, rate: 4 },
      { startMs: 1700, endMs: 2900, rate: 4 },
    ];
    cut.clips.push({ ...clip, chapter: { title: 'Two', durationMs: 800 } });
    validateCut(cut, takes);

    expect(at(499).chapter).toBe('One');
    expect(at(1400)).toMatchObject({ sourceMs: 900, accelerated: true });
    expect(at(1500)).toMatchObject({ sourceMs: 1300, accelerated: false });
    for (const source of [0, 900, 1003, 1500, 1700, 2100.25, 2900, 4200, 6999]) {
      expect(at(sourceToOutput(clip, source)).sourceMs).toBeCloseTo(source);
    }

    expect(at(6300)).toMatchObject({ chapter: 'Two', clipIndex: 1, caption: null });
    expect(at(7100).sourceMs).toBe(0);
    expect(layout(cut, takes).durationMs).toBe(12900);
    expect(() => at(-1)).toThrow(RangeError);
  });

  it('counts chapters rather than takes and keeps a lone opening centered', async () => {
    const { cut, takes, clip, at } = await fixture();
    const chapter = { title: 'Review', durationMs: 600 };
    const offset = layout(cut, takes).durationMs;
    cut.clips.push({ ...clip, chapter });

    expect(at(offset)).toMatchObject({ chapter: 'Review', chapterSubtitle: null, toc: null });
    expect(renderOverlay(at(offset + 200))).toContain('x="640" y="360"');
    expect(renderOverlay(at(offset + 200))).not.toContain('data-field="subtitle"');

    const subtitle = 'Check <changes> & approve.';
    cut.clips[1] = { ...clip, chapter: { ...chapter, subtitle } };
    expect(at(offset + 200)).toMatchObject({ chapterSubtitle: subtitle, toc: null });
    expect(renderOverlay(at(offset + 200))).toContain('Check &lt;changes&gt; &amp; approve.');
    expect(at(offset + 600)).toMatchObject({ chapter: null, chapterSubtitle: null, toc: null });
  });

  it('resolves lines:start-end spotlight and punch targets from take.code geometry', async () => {
    const { cut, clip, takes, take, at } = await fixture();
    take.code = {
      mode: 'static',
      file: 'packages/blob-setup/src/connection-work.ts',
      x: 0.25,
      width: 0.65,
      textX: 0.26,
      charWidth: 0.005,
      lines: [
        { line: 40, y: 0.20, height: 0.04, text: 'plan({ team, project, stores }, { storeId }) {' },
        { line: 41, y: 0.24, height: 0.04, text: '  const store = stores.find(...);' },
        { line: 42, y: 0.28, height: 0.04, text: '  if (!store) return refuse("store-not-in-list");' },
      ],
      symbols: [{ name: 'plan', kind: 'method', startLine: 40, endLine: 42 }],
    };
    clip.spotlights = [{ startMs: 100, endMs: 1000, target: 'lines:40-42' }];
    validateCut(cut, takes);

    const frame = at(500);
    expect(frame.spotlight).not.toBeNull();
    expect(frame.spotlight!.height).toBeGreaterThan(0);

    // Character-level multi-line text range resolves per-line spotlight cutouts.
    clip.spotlights = [{ startMs: 100, endMs: 1000, target: 'lines:40:6-42:20' }];
    validateCut(cut, takes);
    const textFrame = at(500);
    expect(textFrame.spotlightRects).toHaveLength(3);
    expect(textFrame.spotlightRects![0]!.x).toBeGreaterThan(frame.spotlight!.x);
    expect(renderOverlay(textFrame)).toContain('fill-rule="evenodd"');

    clip.spotlights = [{ startMs: 100, endMs: 1000, target: 'lines:99-100' }];
    expect(() => validateCut(cut, takes)).toThrow(/Missing target at start: lines:99-100/);
  });

  it('allows continuation clips without opening cards inside a multi-clip chapter outline', async () => {
    const { cut, clip, takes, at } = await fixture();
    cut.clips = [
      { ...clip, chapter: { title: 'Part 1', durationMs: 500 } },
      { ...clip, chapter: undefined },
      { ...clip, chapter: { title: 'Part 2', durationMs: 600 } },
    ];
    validateCut(cut, takes);

    const parts = layout(cut, takes).clips;
    const continuation = parts[1];
    const partTwo = parts[2];
    requireValue(continuation, 'Missing continuation clip');
    requireValue(partTwo, 'Missing second chapter clip');

    expect(at(200)).toMatchObject({
      clipIndex: 0,
      chapter: 'Part 1',
      toc: [
        { clipIndex: 0, title: 'Part 1', state: 'current' },
        { clipIndex: 2, title: 'Part 2', state: 'upcoming' },
      ],
    });
    expect(at(continuation.offset)).toMatchObject({
      clipIndex: 1,
      sourceMs: 0,
      chapter: null,
      toc: null,
    });
    expect(at(partTwo.offset + 200)).toMatchObject({
      clipIndex: 2,
      chapter: 'Part 2',
      toc: [
        { clipIndex: 0, title: 'Part 1', state: 'done' },
        { clipIndex: 2, title: 'Part 2', state: 'current' },
      ],
    });
  });

  it('marks progress by clip position even with repeated titles and an unchaptered intro', async () => {
    const { cut, takes, clip, at } = await fixture();
    const chapter = { title: 'Setup', durationMs: 600 };
    cut.clips.push(
      { ...clip, chapter },
      { ...clip, chapter: { ...chapter, subtitle: 'Choose the second project.' } },
      { ...clip, chapter: { ...chapter, title: 'Deploy & verify' } },
    );
    const { clips } = layout(cut, takes);
    const middle = clips[2];
    requireValue(middle, 'Missing second chapter');

    expect(at(0).toc).toBeNull();
    const card = at(middle.offset + 100);
    expect(card.toc).toEqual([
      { clipIndex: 1, title: 'Setup', state: 'done' },
      { clipIndex: 2, title: 'Setup', state: 'current' },
      { clipIndex: 3, title: 'Deploy & verify', state: 'upcoming' },
    ]);
    expect(card.chapterOpacity).toBeCloseTo(0.875);
    expect(renderOverlay(card)).toContain('Deploy &amp; verify');
    expect(at(middle.offset + 600)).toMatchObject({ toc: null, chapterSubtitle: null });
    expect(at(middle.end)).toMatchObject({ chapter: 'Deploy & verify', chapterSubtitle: null });
    expect(at(middle.end).toc?.map(item => item.state)).toEqual(['done', 'done', 'current']);
  });

  it('accepts one trimmed subtitle line of at most 120 characters', async () => {
    const { clip, cut } = await fixture();
    const chapter = { title: 'Intro', durationMs: 600, subtitle: ` ${'a'.repeat(120)} ` };
    clip.chapter = chapter;
    expect(parseCut(cut).clips[0]?.chapter?.subtitle).toBe('a'.repeat(120));

    for (const subtitle of ['  ', 'two\nlines', 'a'.repeat(121)]) {
      chapter.subtitle = subtitle;
      expect(() => parseCut(cut)).toThrow();
    }
  });

  it('eases from full frame to a pinned crop and back on the even pixel grid', async () => {
    const { clip, at } = await fixture();
    clip.punches = [...clip.spotlights];

    const full = at(0).crop;
    const hold = at(1920).crop;
    expect(at(1500).crop).toEqual(full);
    const entryWidth = (full.width + hold.width) / 2;
    expect(Math.abs(at(1710).crop.width - entryWidth)).toBeLessThanOrEqual(1);
    expect(hold.width).toBeLessThan(full.width);
    expect(at(2840).crop).toEqual(hold);
    const exitWidth = (full.width + hold.width) / 2;
    expect(Math.abs(at(3020).crop.width - exitWidth)).toBeLessThanOrEqual(1);
    expect(at(3200).crop).toEqual(full);

    for (let t = 1500; t <= 3200; t += 10) {
      const crop = at(t).crop;
      for (const n of Object.values(crop)) {
        expect(n % 2).toBe(0);
        expect(n).toBeGreaterThanOrEqual(0);
      }

      expect(crop.x + crop.width).toBeLessThanOrEqual(full.width);
      expect(crop.y + crop.height).toBeLessThanOrEqual(full.height);
    }
  });

  it('reaches full strength halfway through a short 4× interval without overshooting', async () => {
    const { clip, at } = await fixture();
    const short = { startMs: 900, endMs: 1300, target: 'confirm' };
    clip.punches = [short, { ...short, startMs: 3000, endMs: 4700 }];
    clip.spotlights = [short];
    clip.captions = [{ startMs: 900, endMs: 1300, text: 'Brief' }];

    const full = at(900).crop;
    const hold = at(2000).crop;
    expect(at(925).crop.width).toBeLessThan(full.width);
    expect(at(950)).toMatchObject({ crop: hold, spotlightOpacity: 1, captionOpacity: 1 });
    expect(at(975).crop.width).toBeGreaterThan(hold.width);
    expect(at(1000)).toMatchObject({ crop: full, spotlightOpacity: 0, captionOpacity: 0 });
  });

  it('fades the title, tracked spotlight and gliding caption in output milliseconds', async () => {
    const { clip, at } = await fixture();
    clip.chapter = { title: 'Review', durationMs: 600 };
    clip.spotlights = [{ startMs: 900, endMs: 2900, target: 'review' }];
    clip.captions = [{ startMs: 900, endMs: 2900, text: 'Check the details.' }];

    expect(at(0).chapterOpacity).toBe(0);
    expect(at(100).chapterOpacity).toBeCloseTo(0.875);
    expect(at(200).chapterOpacity).toBe(1);
    expect(at(510).chapterOpacity).toBeCloseTo(0.125);
    expect(at(600).chapter).toBeNull();

    expect(at(1500)).toMatchObject({ spotlightOpacity: 0, captionOpacity: 0, captionOffsetY: 4 });
    expect(at(1580)).toMatchObject({ captionOpacity: 0.875, captionOffsetY: 0.5 });
    expect(at(1590).spotlightOpacity).toBeCloseTo(0.875);
    expect(at(1680)).toMatchObject({ spotlightOpacity: 1, captionOpacity: 1, captionOffsetY: 0 });
    expect(at(1920).spotlightOpacity).toBeCloseTo(0.125);
    expect(at(1930)).toMatchObject({ captionOpacity: 0.125, captionOffsetY: 3.5 });
    expect(at(2000)).toMatchObject({ spotlight: null, caption: null });
  });

  it('tracks scrolling without drifting the crop or magnifying past native pixels', async () => {
    const { clip, take, at } = await fixture();
    const first = take.bounds[0];
    requireValue(first, 'Missing example bounds');

    const review = first.boxes.review;
    requireValue(review, 'Missing example review target');

    take.bounds.push(
      { ...first, tMs: 4000, boxes: { review: { ...review, y: 0.16 } } },
      { ...first, tMs: 4500, boxes: {} },
    );
    clip.punches = [...clip.spotlights];
    take.media.scale = 2;
    take.media.width = 2560;
    take.media.height = 1440;

    const start = at(1920);
    const end = at(2500);
    expect(boxAt(take.bounds, 'review', 2000)?.y).toBeCloseTo(0.26);
    requireValue(start.spotlight, 'Missing start spotlight');
    requireValue(end.spotlight, 'Missing end spotlight');
    expect(start.spotlight.y).toBeGreaterThan(end.spotlight.y);
    expect(start.crop).toEqual(end.crop);
    expect(start.crop.width).toBeGreaterThanOrEqual(start.viewport.width * 2);
    expect(start.crop.width).toBeLessThan(2560);
    expect(at(3000).spotlight).toBeNull();
  });

  it('expands a ripple while its tap dot fades faster, only for enabled CDP clicks', async () => {
    const { clip, at } = await fixture();
    expect(at(2699).ring).toBeNull();
    expect(at(2700).ring).toMatchObject({ progress: 0, radius: 9, opacity: 1 });

    const ripple = at(2880).ring;
    requireValue(ripple, 'Missing press ring');
    expect(ripple.radius).toBeCloseTo(26.5);
    expect(ripple.dotOpacity).toBeLessThan(ripple.opacity);
    expect(at(3060).ring).toBeNull();

    clip.pressRings = false;
    expect(at(2880).ring).toBeNull();
  });

  it('renders the preview disclosure through opening cards and escapes both caption formats', async () => {
    const { clip, cut, takes, take, at } = await fixture();
    take.policy = { disclosure: { text: previewLabel, tint: 'preview' } };
    expect(() => validateCut(cut, takes)).toThrow(/disclosure/);

    clip.boundary = previewLabel;
    clip.tint = 'preview';
    clip.chapter = { durationMs: 500, title: 'First' };
    clip.captions = [{ startMs: 0, endMs: 2500, text: '<tag> & notes' }];
    validateCut(cut, takes);

    expect(renderOverlay(at(0))).toContain(previewLabel);
    const overlay = renderOverlay(at(1500));
    expect(overlay).toContain('4×');
    expect(overlay).toContain('&lt;tag&gt; &amp; notes');
    expect(overlay).toEqual(renderOverlay(at(1500)));
    expect(webVtt(cut, takes)).toBe('WEBVTT\n\n00:00:00.500 --> 00:00:01.800\n&lt;tag&gt; &amp; notes\n\n');
    expect(at(1800).caption).toBeNull();
  });

  it('rejects reversed line or column targets and handles partial visibility and missing metrics', () => {
    expect(parseLineTarget('lines:42-40')).toBeUndefined();
    expect(parseLineTarget('lines:40:20-40:6')).toBeUndefined();
    expect(parseLineTarget('lines:40:6-40:20')).toEqual({
      startLine: 40,
      endLine: 40,
      startCol: 6,
      endCol: 20,
    });

    const partial = codeRangeBoxes({
      file: 'src/a.ts',
      x: 0.2,
      width: 0.6,
      lines: [
        { line: 40, y: 0.2, height: 0.05 },
        { line: 41, y: 0.25, height: 0.05 },
      ],
      symbols: [],
    }, { startLine: 38, endLine: 41 });
    expect(partial).toHaveLength(1);
    expect(partial![0]!.x).toBeCloseTo(0.2);
    expect(partial![0]!.y).toBeCloseTo(0.2);
    expect(partial![0]!.width).toBeCloseTo(0.6);
    expect(partial![0]!.height).toBeCloseTo(0.1);

    // Without charWidth, column selections fall back to whole-line boxes.
    const noCharWidth = codeRangeBoxes({
      file: 'src/a.ts',
      x: 0.2,
      width: 0.6,
      lines: [{ line: 40, y: 0.2, height: 0.05, text: 'hello world' }],
      symbols: [],
    }, { startLine: 40, endLine: 40, startCol: 2, endCol: 5 });
    expect(noCharWidth).toHaveLength(1);
    expect(noCharWidth![0]!.x).toBeCloseTo(0.2);
    expect(noCharWidth![0]!.y).toBeCloseTo(0.2);
    expect(noCharWidth![0]!.width).toBeCloseTo(0.6);
    expect(noCharWidth![0]!.height).toBeCloseTo(0.05);

    // Without text, charWidth still resolves safely on explicit columns.
    const noText = codeRangeBoxes({
      file: 'src/a.ts',
      x: 0.2,
      width: 0.6,
      textX: 0.22,
      charWidth: 0.01,
      lines: [{ line: 40, y: 0.2, height: 0.05 }],
      symbols: [],
    }, { startLine: 40, endLine: 40, startCol: 2, endCol: 5 });
    expect(noText).toHaveLength(1);
    expect(noText![0]!.x).toBeCloseTo(0.23);
    expect(noText![0]!.width).toBeCloseTo(0.04);
  });
});
