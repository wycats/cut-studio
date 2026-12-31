import { describe, expect, it } from 'vitest';
import { initialClip, takeFor } from '../src/core/node.ts';
import { buildSymbolTree, flattenSymbolTree } from '../src/studio-ui/symbol-tree.ts';
import { packSpotlights } from '../src/studio-ui/views/rail/spotlights.ts';
import { moveSnapCells, nearestSnapStop, snapCells } from '../src/studio-ui/views/rail/trim.ts';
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

  it('builds move snap stops across the full translated range beyond the original interval', async () => {
    const { takes } = await loadSampleProject();
    const take = takeFor(takes, 'studio@example');
    const clip = initialClip('studio@example', take);
    const boxes = take.bounds[0]!.boxes;
    take.bounds = [{ tMs: 0, boxes: { project: boxes.project! } }, { tMs: 1000, boxes }];
    take.events = [];
    clip.spotlights = [
      { target: 'review', ...span(1000, 2000) },
      { target: 'project', ...span(4000, 4500) },
    ];

    // Moving [1000, 2000] forward past its original endMs can snap its start to 4000 or 4500.
    const forwardStarts = moveSnapCells(clip, take, { track: 'spotlights', index: 0 }, 'startMs');
    expect(forwardStarts.filter(stop => stop.edge).map(stop => stop.at)).toEqual([4000, 4500]);

    // Moving [4000, 4500] earlier past its original startMs can snap its end to 1000 or 2000.
    const backwardEnds = moveSnapCells(clip, take, { track: 'spotlights', index: 1 }, 'endMs');
    expect(backwardEnds.filter(stop => stop.edge).map(stop => stop.at)).toEqual([1000, 2000]);

    // Moving [4000, 4500] (target: review, only tracked from 1000ms) excludes end snaps
    // whose translated start (at - 500) would land before 1000ms.
    clip.spotlights[1] = { target: 'review', ...span(4000, 4500) };
    const trackedBackwardEnds = moveSnapCells(clip, take, { track: 'spotlights', index: 1 }, 'endMs');
    expect(trackedBackwardEnds.filter(stop => stop.edge).map(stop => stop.at)).toEqual([2000]);
  });
});

describe('Nested symbol tree', () => {
  it('derives containment hierarchy across shared edges and keeps identical ranges as siblings', () => {
    const flat = buildSymbolTree([
      { name: 'alpha', kind: 'function', startLine: 1, endLine: 5 },
      { name: 'beta', kind: 'function', startLine: 6, endLine: 10 },
    ]);
    expect(flat.map(node => ({ name: node.symbol.name, depth: node.depth, children: node.children.length }))).toEqual([
      { name: 'alpha', depth: 0, children: 0 },
      { name: 'beta', depth: 0, children: 0 },
    ]);

    const nested = buildSymbolTree([
      { name: 'defineChange', kind: 'declaration', startLine: 33, endLine: 77 },
      { name: 'reads / write / target', kind: 'property', startLine: 36, endLine: 39 },
      { name: 'targetId', kind: 'property', startLine: 41, endLine: 45 },
      { name: 'plan', kind: 'method', startLine: 47, endLine: 77 },
      { name: 'refuse / done', kind: 'branch', startLine: 47, endLine: 59 },
      { name: 'propose', kind: 'call', startLine: 61, endLine: 76 },
      { name: 'description', kind: 'property', startLine: 69, endLine: 75 },
      { name: 'descriptionAlias', kind: 'property', startLine: 69, endLine: 75 },
    ]);

    expect(flattenSymbolTree(nested).map(node => ({
      name: node.symbol.name,
      depth: node.depth,
      path: node.path.join(' › '),
    }))).toEqual([
      { name: 'defineChange', depth: 0, path: 'defineChange' },
      { name: 'reads / write / target', depth: 1, path: 'defineChange › reads / write / target' },
      { name: 'targetId', depth: 1, path: 'defineChange › targetId' },
      { name: 'plan', depth: 1, path: 'defineChange › plan' },
      { name: 'refuse / done', depth: 2, path: 'defineChange › plan › refuse / done' },
      { name: 'propose', depth: 2, path: 'defineChange › plan › propose' },
      { name: 'description', depth: 3, path: 'defineChange › plan › propose › description' },
      { name: 'descriptionAlias', depth: 3, path: 'defineChange › plan › propose › descriptionAlias' },
    ]);
  });
});
