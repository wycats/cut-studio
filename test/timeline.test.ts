import { expect as requireValue } from '@workspace/utils/expect';
import { describe, expect, it } from 'vitest';
import { renderOverlay } from '../src/overlay-svg.ts';
import { openProject } from '../src/project.ts';
import {
  CutManifestSchema,
  SceneManifestSchema,
  TakeBoundFrameSchema,
  TakeEventSchema,
  TakeSchema,
  previewLabel,
} from '../src/schema.ts';
import {
  boxAt,
  evaluateCutAt,
  layout,
  sourceToOutput,
  takeFor,
  validateCut,
  webVtt,
} from '../src/timeline.ts';

async function fixture() {
  const { project } = await openProject(import.meta.dirname, 'test');
  const { cut, takes } = project;
  const take = takeFor(takes, 'studio@example');
  const clip = cut.clips[0];
  requireValue(clip, 'Missing example clip');

  return { cut, takes, clip, take, at: (t: number) => evaluateCutAt(cut, takes, t) };
}

describe('versioned evidence', () => {
  it('keeps scene identity separate from editorial data', () => {
    const scene = {
      schemaVersion: 1,
      id: 'blob-connect',
      profile: 'internal',
      fixture: 'linked-app-unused-store',
      driver: 'blob.connect',
      requires: ['kit-ready'],
      until: 'development-verified',
    };

    expect(SceneManifestSchema.parse(scene)).toEqual(scene);
    expect(SceneManifestSchema.safeParse({ ...scene, captions: [] }).success).toBe(false);
    expect(TakeEventSchema.safeParse({ schemaVersion: 2, event: 'verified', tMs: 1 }).success).toBe(false);
  });

  it('rejects unbounded rectangles, unordered frames and invalid time tracks', async () => {
    const { cut, clip, take } = await fixture();
    const frame = take.bounds[0];
    requireValue(frame, 'Missing example bounds');
    const badBox = { x: 0.9, width: 0.2, y: 0, height: 1 };

    expect(() => TakeBoundFrameSchema.parse({ ...frame, boxes: { button: badBox } })).toThrow();
    expect(() => TakeSchema.parse({ ...take, bounds: [frame, frame] })).toThrow();
    expect(() => CutManifestSchema.parse({ ...cut, clips: [clip, clip] })).toThrow(/chapter/);

    clip.compression.push({ startMs: 2500, endMs: 3000, rate: 4 });
    expect(() => CutManifestSchema.parse(cut)).toThrow(/disjoint/);
  });

  it('requires latency evidence and preserves confirmation through verification', async () => {
    const { cut, clip, takes, take } = await fixture();
    const wait = take.events.slice(1, 3);
    take.events.splice(4, 0, ...wait.map((event, i) => ({ ...event, tMs: 3100 + i * 900 })));
    clip.compression = [{ startMs: 3100, endMs: 4000, rate: 4 }];

    expect(() => validateCut(cut, takes)).toThrow(/latency/);

    clip.compression = [{ startMs: 900, endMs: 2000, rate: 4 }];
    take.events.splice(2, 0, TakeEventSchema.parse({ schemaVersion: 1, event: 'retry', tMs: 1700 }));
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
    take.provenance.deviceScaleFactor = 2;
    take.provenance.width = 2560;
    take.provenance.height = 1440;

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
    take.provenance.buildTarget = 'internal-preview';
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
});
