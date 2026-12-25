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
