import { describe, expect, it } from 'vitest';
import { initialClip, takeFor } from '../src/core/node.ts';
import { packSpotlights } from '../src/studio-ui/views/rail/spotlights.ts';
import { nearestSnapStop, snapCells } from '../src/studio-ui/views/rail/trim.ts';
import { loadSampleProject } from './helpers.ts';

const span = (startMs: number, endMs: number) => ({ startMs, endMs });

describe('Spotlight sub-rows', () => {
  it('preserves equal-start order and reuses the first free row at touching endpoints', () => {
    expect(packSpotlights([]).depth).toBe(1);
    const spans = [span(40, 50), span(10, 40), span(10, 20), span(15, 30), span(20, 40)];
    expect(packSpotlights(spans)).toEqual({ rows: [0, 0, 1, 2, 1], depth: 3 });
  });

  it('reserves a dragged row even across earlier siblings and compacts on release', () => {
    const spans = [span(0, 20), span(10, 30), span(30, 40)];
    expect(packSpotlights(spans, { index: 1, row: 0 }).rows).toEqual([1, 0, 0]);
    expect(packSpotlights(spans, { index: 1, row: 3 })).toEqual({ rows: [0, 3, 0], depth: 4 });
    expect(packSpotlights(spans)).toEqual({ rows: [0, 1, 0], depth: 2 });
  });
});

describe('Magnetic trims', () => {
  it('chooses the nearest stop in range and breaks ties by matching edge', () => {
    const marker = { at: 100, name: 'marker', label: 'Marker' };
    const start = { ...marker, edge: 'startMs' as const };
    const end = { ...marker, at: 116, edge: 'endMs' as const };
    const stops = [marker, start, end];
    expect(nearestSnapStop(stops, 'startMs', 108, 8)).toBe(start);
    expect(nearestSnapStop(stops, 'endMs', 108, 8)).toBe(end);
    expect(nearestSnapStop(stops, 'startMs', 109, 8)).toBe(end);
    expect(nearestSnapStop(stops, 'endMs', 125, 8)).toBeUndefined();
  });

  it('filters untracked starts and excludes the selected interval and non-Spotlight tracks', async () => {
    const { takes } = await loadSampleProject();
    const take = takeFor(takes, 'studio@example');
    const clip = initialClip('studio@example', take);
    const boxes = take.bounds[0]!.boxes;
    take.bounds = [{ tMs: 0, boxes: { project: boxes.project! } }, { tMs: 1000, boxes }];
    take.events = [
      { kind: 'marker', name: 'early', label: 'Early', at: 500 },
      { kind: 'marker', name: 'late', label: 'Late', at: 1500 },
    ];
    clip.spotlights = [
      { target: 'project', ...span(200, 1200) },
      { target: 'review', ...span(1100, 2000) },
      { target: ['review', 'project'], ...span(1900, 2500) },
    ];
    const selected = { track: 'spotlights', index: 1 } as const;
    const starts = snapCells(clip, take, selected, 'startMs');
    expect(starts[0]).toMatchObject({ at: 500, disabled: true });
    expect(nearestSnapStop(starts, 'startMs', 500, 8)).toBeUndefined();
    expect(starts.filter(stop => stop.edge).map(stop => stop.at)).toEqual([1200, 1900]);
    const ends = snapCells(clip, take, selected, 'endMs');
    expect(ends.filter(stop => stop.edge).map(stop => stop.at)).toEqual([1200, 1900, 2500]);
    clip.punches = [clip.spotlights[1]!];
    const camera = snapCells(clip, take, { track: 'punches', index: 0 }, 'startMs');
    expect(camera.filter(stop => !stop.disabled).map(stop => stop.at)).toEqual([1500]);
  });
});
