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
      expect(store.derived.frame.outputMs).toBe(17);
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
});
