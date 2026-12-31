import {
  boxAt, codeLinesBox, codePanes, codeSurfaceFor, describeTarget, formatLineTarget, parseLineTarget,
  project, resolveTarget, type CodeSurface, type Rect,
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

export interface SurfaceFact {
  label: string;
  value: string;
  muted?: boolean;
}

export interface SurfaceEnrichment {
  kind: 'region' | 'code';
  title: string;
  subject: string;
  facts: readonly SurfaceFact[];
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

export function enrichmentForCode(surface: CodeSurface): SurfaceEnrichment {
  const fileName = surface.file.split('/').at(-1) ?? surface.file;
  const tracked = surface.symbols.length
    ? `${plural(surface.lines.length, 'line')} · ${plural(surface.symbols.length, 'symbol')}`
    : plural(surface.lines.length, 'line');
  return {
    kind: 'code',
    title: 'Code',
    subject: fileName,
    facts: [
      { label: 'Tracked', value: tracked },
      { label: 'Select', value: 'Drag lines or words' },
      { label: 'Whole lines', value: '⌥ drag' },
      ...(surface.symbols.length ? [{ label: 'Symbols', value: 'Snap on Stage or picker' }] : []),
    ],
  };
}

function containedCodeFiles(take: DerivedState['activeClip']['take'], box: Rect | undefined): string[] {
  if (!box || !take.code) return [];
  const files: string[] = [];
  for (const { surface } of codePanes(take.code)) {
    const first = surface.lines[0];
    const last = surface.lines.at(-1);
    const codeBox = first && last && codeLinesBox(surface, first.line, last.line);
    if (!codeBox) continue;
    const cx = codeBox.x + codeBox.width / 2;
    const cy = codeBox.y + codeBox.height / 2;
    if (contains(box, cx, cy)) {
      files.push(surface.file.split('/').at(-1) ?? surface.file);
    }
  }
  return files;
}

export function candidateFor({ activeClip: { take }, stageView: view }: DerivedState, target: string) {
  const resolved = resolveTarget(take, target, view.sourceMs);
  if (!resolved) return;
  const clipped = (box: Rect) => intersect(project(box, take, view), view.viewport);
  const boxes = resolved.regions.map(clipped).filter(box => box !== undefined);
  const range = parseLineTarget(target);
  const surface = range && codeSurfaceFor(take.code, range.pane);
  const wholeLines = Boolean(range && range.startCol === undefined && range.endCol === undefined);
  const symbol = range && surface && surface.symbols
    .filter(s => s.startLine <= range.startLine && s.endLine >= range.endLine &&
      !(wholeLines && s.startLine === range.startLine && s.endLine === range.endLine))
    .sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0];
  const symbolTarget = symbol && formatLineTarget(symbol.startLine, symbol.endLine, undefined, undefined, range?.pane);
  const canExpandSymbol = Boolean(symbol && symbolTarget && symbolTarget !== target);
  const symbolResolved = canExpandSymbol && symbolTarget ? resolveTarget(take, symbolTarget, view.sourceMs) : undefined;
  const symbolBoxes = symbolResolved
    ? symbolResolved.regions.map(clipped).filter(box => box !== undefined)
    : [];
  const label = describeTarget(target, take.code);
  const fileName = surface ? surface.file.split('/').at(-1) ?? surface.file : undefined;
  const name = [surface && !range?.pane && fileName, label,
    symbol && !canExpandSymbol && !label.includes(symbol.name) && symbol.name].filter(Boolean).join(' · ');
  const nestedCode = surface ? [] : containedCodeFiles(take, boxAt(take.bounds, target, view.sourceMs));
  const enrichment: SurfaceEnrichment = surface
    ? enrichmentForCode(surface)
    : {
      kind: 'region',
      title: 'Region',
      subject: label,
      facts: nestedCode.length
        ? [
          { label: 'Tracked', value: 'Region bounds' },
          { label: 'Contains', value: `Code · ${nestedCode.join(', ')}` },
          { label: 'Select', value: 'Whole region · Drag code inside' },
        ]
        : [
          { label: 'Tracked', value: 'Region bounds' },
          { label: 'Select', value: 'Whole region' },
          { label: 'Text map', value: 'Not recorded', muted: true },
        ],
    };
  return { target, name, symbol, symbolTarget, symbolBoxes, boxes, bounds: clipped(resolved.bounds), enrichment };
}
