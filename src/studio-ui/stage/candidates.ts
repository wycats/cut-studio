import {
  boxAt, codePanes, codeSurfaceFor, describeTarget, formatLineTarget, parseLineTarget,
  project, resolveTarget, type Rect,
} from '../../core/index.ts';
import type { DerivedState } from '../state/derive.ts';

export function contains(rect: Rect, x: number, y: number) {
  return x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
}

function intersect(box: Rect, viewport: Rect): Rect | undefined {
  const x = Math.max(box.x, viewport.x);
  const y = Math.max(box.y, viewport.y);
  const width = Math.min(box.x + box.width, viewport.x + viewport.width) - x;
  const height = Math.min(box.y + box.height, viewport.y + viewport.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

export function evidenceAt({ activeClip: { take }, stageView: view, canEditSource }: DerivedState, start?: number) {
  const { bounds, code } = take;
  const current = canEditSource && bounds.findLast(row => row.tMs <= view.sourceMs);
  const regions = [];
  if (current) {
    for (const target of Object.keys(current.boxes)) {
      const box = boxAt(bounds, target, view.sourceMs);
      if (!box || box.width <= 0 || box.height <= 0 || (start !== undefined && !boxAt(bounds, target, start))) continue;
      regions.push({ target, rect: project(box, take, view), area: box.width * box.height });
    }
    regions.sort((a, b) => a.area - b.area);
  }
  const panes = code && canEditSource ? codePanes(code).filter(pane => pane.surface.lines.length) : [];
  const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
  const only = panes.length === 1 && !regions.length ? panes[0]?.surface : undefined;
  const summary = only ? `Code · ${only.file.split('/').at(-1)} · ${count(only.symbols.length, 'symbol')}`
    : [regions.length && count(regions.length, 'region'), panes.length && count(panes.length, 'code pane')]
      .filter(Boolean).join(' · ');
  const hasRecordedBounds = bounds.some(row => Object.keys(row.boxes).length > 0);
  const empty = view.chapter ? 'Opening card' : hasRecordedBounds || code
    ? 'No regions at playhead · Scrub to a tracked region' : 'Footage only · No recorded targets';
  return { regions, panes, summary: summary || empty };
}

export interface SurfaceEnrichment {
  kind: 'region' | 'code';
  title: string;
  subject: string;
  detail: string;
  limit?: string;
}

export function candidateFor({ activeClip: { take }, stageView: view }: DerivedState, target: string) {
  const resolved = resolveTarget(take, target, view.sourceMs);
  if (!resolved) return;
  const clipped = (box: Rect) => intersect(project(box, take, view), view.viewport);
  const boxes = resolved.regions.map(clipped).filter(box => box !== undefined);
  const range = parseLineTarget(target);
  const surface = range && codeSurfaceFor(take.code, range.pane);
  const symbol = range && surface && surface.symbols
    .filter(s => s.startLine <= range.startLine && s.endLine >= range.endLine)
    .sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0];
  const symbolTarget = symbol && formatLineTarget(symbol.startLine, symbol.endLine, undefined, undefined, range?.pane);
  const label = describeTarget(target, take.code);
  const fileName = surface ? surface.file.split('/').at(-1) ?? surface.file : undefined;
  const name = [surface && !range?.pane && fileName, label,
    symbol && !label.includes(symbol.name) && symbol.name].filter(Boolean).join(' · ');
  const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
  const enrichment: SurfaceEnrichment = surface
    ? {
      kind: 'code',
      title: 'Code surface',
      subject: fileName ?? surface.file,
      detail: surface.symbols.length
        ? `${count(surface.lines.length, 'line')} · ${count(surface.symbols.length, 'symbol')} recorded. Drag across lines or words on Stage, or snap to a symbol.`
        : `${count(surface.lines.length, 'line')} recorded. Drag across lines or words on Stage.`,
    }
    : {
      kind: 'region',
      title: 'Region box',
      subject: label,
      detail: 'Tracked as a bounding rectangle across recorded frames. Spotlight or punch in on the whole region.',
      limit: 'Line and text selection is not recorded for this surface.',
    };
  return { target, name, symbol, symbolTarget, boxes, bounds: clipped(resolved.bounds), enrichment };
}
