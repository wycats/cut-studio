import { describe, expect, it } from 'vitest';
import {
  buildOverlayScene,
  compose,
  isCoreInitialized,
  measureGeistPx,
  overlayLayout,
  projectOverlaySvg,
  renderOverlay,
  renderOverlayWithLayout,
} from '../src/core/node.ts';
import { candidateFor, contains, evidenceAt } from '../src/studio-ui/stage/candidates.ts';
import { StudioStore } from '../src/studio-ui/state/store.ts';
import { loadSampleProject } from './helpers.ts';

describe('single WASM core and StudioStore lifetime', () => {
  it('auto-initializes synchronously in Node via src/core/node.ts', () => {
    expect(isCoreInitialized()).toBe(true);
  });

  it('renders SVG and layout metrics in a single WASM round-trip with real Geist HVAR metrics', async () => {
    const { cut, takes } = await loadSampleProject('wasm-single-call');
    const clip0 = cut.clips[0]!;
    clip0.chapter = {
      title: 'Shape pacing and focus',
      subtitle: 'Adjust spotlights, captions, and 4x idle compression without re-recording.',
      durationMs: 900,
    };
    const clip1 = structuredClone(clip0);
    clip1.chapter = { title: 'Export at 2x Retina', durationMs: 800 };
    cut.clips.push(clip1);

    const comp = compose(cut, takes);
    try {
      for (const t of [400, 1500, 2600, 3500]) {
        const frame = comp.frameAt(t);
        const combined = renderOverlayWithLayout(frame, { washId: 'w0', clipId: 'c0' });
        const scene = buildOverlayScene(frame);

        const projected = projectOverlaySvg(scene, { washId: 'w0', clipId: 'c0' });
        expect(combined.layout).toEqual(scene.layoutMetrics);
        expect(combined.layout).toEqual(overlayLayout(frame));
        expect(combined.svg).toBe(renderOverlay(frame, 'w0', 'c0'));
        expect(combined.svg).toContain('<svg ');
        expect(projected).toContain('<svg ');
        if (frame.chapter) {
          expect(combined.svg).toContain('id="w0"');
          expect(projected).toContain('id="w0"');
        }
      }

      // Real variable Geist HVAR metrics distinguish variable weights and proportional glyphs.
      expect(measureGeistPx('MMMM', 24, 500)).toBeGreaterThan(measureGeistPx('iiii', 24, 500));
      expect(measureGeistPx('Shape pacing', 24, 700)).toBeGreaterThan(
        measureGeistPx('Shape pacing', 24, 400),
      );
    } finally {
      comp.free();
      // Repeated free() is idempotent.
      comp.free();
    }
  });

  it('previews opening drafts without persisting them and restores the playhead on cancel or undo', async () => {
    const { project } = await loadSampleProject();
    const store = new StudioStore(project, 'rev');
    try {
      store.go(3200);
      const before = store.derived.frame.outputMs;
      expect(store.startText('chapter')).toBe(true);
      expect(store.derived.activeClip.clip.chapter).toEqual({ title: '', durationMs: 1400 });
      expect(store.derived.dirty).toBe(false);
      store.finishText(true);
      expect(store.derived.frame.outputMs).toBe(before);
      expect(store.derived.canUndo).toBe(false);

      store.startText('chapter');
      store.previewText('First look');
      expect(store.derived.stageView.chapter).toBe('First look');
      expect(store.doc.cut.clips[0]!.chapter).toBeUndefined();
      store.finishText(true);
      expect(store.derived.activeSelection?.track).toBe('opening');
      expect(store.derived.frame.chapter).toBe('First look');
      expect(store.startText('caption')).toBe(false);
      store.undo();
      expect(store.derived.frame.outputMs).toBe(before);
      expect(store.derived.dirty).toBe(false);
    } finally {
      store.dispose();
    }
  });

  it('trims and removes the opening without changing source-relative intervals', async () => {
    const { project, cut } = await loadSampleProject();
    cut.clips[0]!.chapter = { title: 'Intro', durationMs: 1400 };
    const store = new StudioStore(project, 'rev');
    try {
      store.select({ track: 'opening' });
      store.beginTransaction('trim');
      store.setOpeningDuration(800);
      store.setOpeningDuration(0);
      store.endTransaction();
      expect(store.derived.activeClip.clip.chapter?.durationMs).toBe(34);
      expect(store.derived.frame.outputMs).toBe(0);
      expect(store.derived.frame.chapterOpacity).toBe(1);
      store.undo();
      expect(store.derived.activeClip.clip.chapter?.durationMs).toBe(1400);
      store.removeSelection();
      expect(store.derived.frame.chapter).toBeNull();
      expect(store.derived.frame.sourceMs).toBe(0);
      expect(store.derived.activeClip.clip.captions).toEqual(cut.clips[0]!.captions);
    } finally {
      store.dispose();
    }
  });

  it('previews captions up to the next bar and keeps an existing caption when cleared', async () => {
    const { project, cut } = await loadSampleProject();
    cut.clips[0]!.captions = [{ startMs: 1200, endMs: 2700, text: 'Next' }];
    const store = new StudioStore(project, 'rev');
    try {
      store.go(500);
      store.startText('caption');
      store.previewText('Draft');
      expect(store.derived.activeClip.clip.captions[0]).toEqual({ startMs: 500, endMs: 1200, text: 'Draft' });
      expect(store.derived.dirty).toBe(false);
      store.finishText(false);
      expect(store.derived.activeClip.clip.captions).toHaveLength(1);
      store.go(1300);
      store.startText('caption');
      store.previewText('');
      store.finishText(true);
      expect(store.derived.frame.caption).toBe('Next');
      store.seek(store.derived.timeline.durationMs);
      expect(store.startText('caption')).toBe(false);
      expect(store.derived.canUndo).toBe(false);
    } finally {
      store.dispose();
    }
  });

  it('edits the caption at a fractional speed boundary instead of inserting just before it', async () => {
    const { project, cut } = await loadSampleProject();
    const clip = cut.clips[0]!;
    clip.chapter = { title: 'Preview', durationMs: 1400 };
    clip.compression = [{ startMs: 446, endMs: 2761, rate: 1.5 }];
    clip.captions = [{ startMs: 2761, endMs: 3884, text: 'Approval' }];
    const store = new StudioStore(project, 'rev');
    try {
      store.select({ track: 'captions', index: 0 });
      expect(store.derived.frame.caption).toBe('Approval');
      store.editClip(draft => { draft.compression[0]!.rate = 6; });
      expect(store.derived.frame.sourceMs).toBe(2761);
      store.startText('caption');
      expect(store.session.textDraft?.text).toBe('Approval');
      store.previewText('Review');
      store.finishText(true);
      expect(store.derived.activeClip.clip.captions).toEqual([{ startMs: 2761, endMs: 3884, text: 'Review' }]);
    } finally {
      store.dispose();
    }
  });

  it('discovers nested targets and code without changing the composed camera or history', async () => {
    const { project, cut } = await loadSampleProject();
    cut.clips[0]!.punches = [{ startMs: 500, endMs: 2400, target: 'confirm' }];
    const store = new StudioStore(project, 'rev');
    try {
      store.go(1200);
      const { regions, summary } = evidenceAt(store.derived);
      expect(summary).toBe('3 regions · 1 code pane');
      const box = candidateFor(store.derived, 'confirm')!.bounds!;
      expect(regions.filter(({ rect }) => contains(rect, box.x + box.width / 2, box.y + box.height / 2))
        .map(({ target }) => target)).toEqual(['confirm', 'review']);
      const crop = store.derived.frame.crop;
      expect(store.derived.stageView.crop).toEqual(crop);
      store.setMode({ kind: 'idle', fullTake: true });
      expect(store.derived.stageView.crop).not.toEqual(crop);
      expect(candidateFor(store.derived, 'lines:2')?.symbolTarget).toBe('lines:1-4');
      store.go(1200);
      expect(store.derived.stageView.crop).toEqual(crop);
      expect(store.derived.canUndo).toBe(false);
    } finally {
      store.dispose();
    }
  });

  it('adds independent Spotlights and keeps the edited interval selected through sorting and undo', async () => {
    const { project, cut } = await loadSampleProject();
    cut.clips[0]!.spotlights = [
      { startMs: 100, endMs: 2300, target: ['review', 'project'] },
      { startMs: 800, endMs: 1700, target: 'review' },
    ];
    const store = new StudioStore(project, 'rev');
    try {
      store.go(100);
      expect(store.applyTarget('spotlights', 'confirm')).toBe(true);
      const spans = () => store.derived.activeClip.clip.spotlights;
      expect(spans()[0]).toEqual({ startMs: 100, endMs: 1900, target: 'confirm' });
      expect(spans()[1]?.target).toEqual(['review', 'project']);
      const seen: unknown[] = [];
      const stop = store.subscribe(({ activeSelection: sel }) => {
        if (sel?.track === 'spotlights') seen.push(spans()[sel.index]?.target);
      });
      const selected = store.trim({ track: 'spotlights', index: 0 }, 'startMs', 900);
      expect(selected?.index).toBe(2);
      store.changeTarget();
      expect(store.applyTarget('punches', 'project')).toBe(false);
      expect(store.applyTarget('spotlights', 'project')).toBe(true);
      stop();
      expect(seen).toEqual(['confirm', 'confirm', 'project']);
      expect(spans()[2]).toEqual({ startMs: 900, endMs: 1900, target: 'project' });
      store.undo();
      expect(spans()[2]?.target).toBe('confirm');
      store.undo();
      expect(store.derived.activeSelection).toEqual({ track: 'spotlights', index: 0 });
      store.undo();
      expect(store.doc.cut).toEqual(cut);
    } finally {
      store.dispose();
    }
  });

  it('bounds new punches by the next camera and preserves legacy unions until Change target', async () => {
    const { project, cut } = await loadSampleProject();
    cut.clips[0]!.punches = [{ startMs: 1500, endMs: 3100, target: ['review', 'project'] }];
    const store = new StudioStore(project, 'rev');
    try {
      store.go(500);
      store.applyTarget('punches', 'confirm');
      store.go(600);
      store.applyTarget('punches', 'project');
      const cameras = () => store.derived.activeClip.clip.punches;
      expect(cameras()[0]).toEqual({ startMs: 500, endMs: 1500, target: 'project' });
      store.select({ track: 'punches', index: 1 });
      expect(store.applyTarget('punches', 'confirm')).toBe(false);
      expect(cameras()[1]?.target).toEqual(['review', 'project']);
      store.changeTarget();
      expect(store.applyTarget('punches', 'confirm')).toBe(true);
      expect(cameras()[1]).toEqual({ startMs: 1500, endMs: 3100, target: 'confirm' });
      store.undo();
      expect(cameras()[1]?.target).toEqual(['review', 'project']);
    } finally {
      store.dispose();
    }
  });

  it('isolates StudioStore WASM Composition handles across concurrent instances and dispose()', async () => {
    const projectA = await loadSampleProject('store-a');
    const projectB = await loadSampleProject('store-b');

    const storeA = new StudioStore(projectA.project, 'rev-a');
    const storeB = new StudioStore(projectB.project, 'rev-b');

    const durationA = storeA.derived.timeline.durationMs;
    const durationB = storeB.derived.timeline.durationMs;
    expect(durationA).toBeGreaterThan(0);
    expect(durationB).toBe(durationA);

    // Disposing storeA must free only storeA's CompositionCache without affecting storeB.
    storeA.dispose();

    storeB.seek(1200);
    expect(storeB.derived.stageView.outputMs).toBeCloseTo(1200, 1);
    expect(storeB.setInset(85)).toBe(true);
    expect(storeB.derived.stageView.inset).toBeCloseTo(0.85, 4);
    expect(storeB.undo()).toBe(true);
    expect(storeB.derived.timeline.durationMs).toBe(durationB);

    storeB.dispose();
    // Repeated dispose() is idempotent.
    storeB.dispose();
  });

  it('tracks undo/redo labels, keeps playhead on cut-global Inset undo, and notes cross-clip jumps', async () => {
    const sample = await loadSampleProject('undo-scope');
    const firstClip = sample.project.cut.clips[0]!;
    sample.project.cut.clips.push(structuredClone(firstClip));
    const store = new StudioStore(sample.project, 'rev-undo');

    try {
      const clip2Start = store.derived.timeline.clips[1]!.offset + 400;

      // Edit clip 1, then edit cut-global inset on clip 1, then move to clip 2.
      expect(store.applyTarget('spotlights', 'confirm')).toBe(true);
      expect(store.derived.undoLabel).toBe('Spotlight');

      expect(store.setInset(85)).toBe(true);
      expect(store.derived.undoLabel).toBe('Inset');

      store.seek(clip2Start);
      expect(store.derived.frame.clipIndex).toBe(1);

      // Undoing cut-global Inset stays on clip 2 at the same playhead.
      expect(store.undo()).toBe(true);
      expect(store.derived.frame.clipIndex).toBe(1);
      expect(store.derived.frame.outputMs).toBeCloseTo(clip2Start, 1);
      expect(store.derived.statusText).toBe('Undid Inset');
      expect(store.derived.redoLabel).toBe('Inset');
      expect(store.derived.undoLabel).toBe('Spotlight');

      // Redoing Inset also stays put.
      expect(store.redo()).toBe(true);
      expect(store.derived.frame.clipIndex).toBe(1);
      expect(store.derived.statusText).toBe('Redid Inset');

      // Undo Inset again, then undo Spotlight (which lives on clip 1) and verify cross-clip feedback.
      expect(store.undo()).toBe(true);
      expect(store.undo()).toBe(true);
      expect(store.derived.frame.clipIndex).toBe(0);
      expect(store.derived.statusText).toBe('Undid Spotlight · Clip 01');
      expect(store.derived.redoLabel).toBe('Spotlight');

      // Moving a punch-in shifts both endpoints by the same delta and undoes cleanly.
      expect(store.applyTarget('punches', 'confirm')).toBe(true);
      const before = store.derived.activeClip.clip.punches[0]!;
      const duration = before.endMs - before.startMs;
      const moved = store.move({ track: 'punches', index: 0 }, before.startMs + 500);
      expect(moved).toEqual({ track: 'punches', index: 0 });
      const after = store.derived.activeClip.clip.punches[0]!;
      expect(after.startMs).toBe(before.startMs + 500);
      expect(after.endMs - after.startMs).toBe(duration);
      expect(store.derived.undoLabel).toBe('Move punch-in');
      expect(store.undo()).toBe(true);
      expect(store.derived.activeClip.clip.punches[0]?.startMs).toBe(before.startMs);

      // Paused frames evaluate settled at startMs (zoom + spotlight + caption visible immediately),
      // while playing frames use the real fade-in/zoom-in playback envelopes.
      store.go(2500);
      expect(store.applyTarget('spotlights', 'confirm')).toBe(true);
      expect(store.applyTarget('spotlights', 'review')).toBe(true);
      expect(store.applyTarget('punches', 'confirm')).toBe(true);
      expect(store.derived.frame.sourceMs).toBe(2500);
      expect(store.derived.frame.spotlightOpacity).toBe(1);
      expect(store.derived.frame.activeSpotlights?.length).toBe(2);
      const settledCrop = store.derived.frame.crop;
      expect(settledCrop.width).toBeLessThan(store.derived.activeClip.take.media.width);

      store.setMode({ kind: 'playing' });
      expect(store.derived.frame.spotlightOpacity).toBe(0);
      expect(store.derived.frame.crop.width).toBe(store.derived.activeClip.take.media.width);
    } finally {
      store.dispose();
    }
  });
});
