import { expect } from '../expect.ts';
import type { Rect, Take, TakeBoundFrame, TakeCodeMap } from '../schema.ts';
import { project, type ProjectionView } from './geometry.ts';

export interface CodePosition {
  readonly line: number;
  readonly column?: number;
}

export type Target =
  | {
      readonly kind: 'region';
      readonly id: string;
    }
  | {
      readonly kind: 'code';
      readonly start: CodePosition;
      readonly end: CodePosition;
    };

export interface LineRangeTarget {
  startLine: number;
  startCol?: number;
  endLine: number;
  endCol?: number;
}

export interface ResolvedTarget {
  readonly regions: readonly Rect[];
  readonly bounds: Rect;
}

export interface CodeCursor {
  readonly line: number;
  readonly col?: number;
  readonly inText: boolean;
}

const regionPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const lineTargetPattern =
  /^lines:([1-9]\d{0,5})(?::([1-9]\d{0,4}))?(?:-([1-9]\d{0,5})(?::([1-9]\d{0,4}))?)?$/;

export function parseLineTarget(target: string): LineRangeTarget | undefined {
  const match = lineTargetPattern.exec(target);
  if (!match) return;

  const startLine = Number(match[1]);
  const startCol = match[2] ? Number(match[2]) : undefined;
  const endLine = match[3] ? Number(match[3]) : startLine;
  const endCol = match[4] ? Number(match[4]) : (match[3] ? undefined : startCol);
  if (endLine < startLine) return;
  if (endLine === startLine && startCol !== undefined && endCol !== undefined && endCol < startCol) return;

  return {
    startLine,
    endLine,
    ...(startCol !== undefined ? { startCol } : {}),
    ...(endCol !== undefined ? { endCol } : {}),
  };
}

export function parseTarget(raw: string): Target | undefined {
  const range = parseLineTarget(raw);
  if (range) {
    return {
      kind: 'code',
      start: {
        line: range.startLine,
        ...(range.startCol !== undefined ? { column: range.startCol } : {}),
      },
      end: {
        line: range.endLine,
        ...(range.endCol !== undefined ? { column: range.endCol } : {}),
      },
    };
  }

  if (regionPattern.test(raw)) {
    return { kind: 'region', id: raw };
  }

  return undefined;
}

export function formatLineTarget(
  startLine: number,
  endLine: number,
  startCol?: number,
  endCol?: number,
): string {
  if (startCol !== undefined && endCol !== undefined) {
    const forward = startLine < endLine || (startLine === endLine && startCol <= endCol);
    const aLine = forward ? startLine : endLine;
    const aCol = forward ? startCol : endCol;
    const bLine = forward ? endLine : startLine;
    const bCol = forward ? endCol : startCol;
    return `lines:${aLine}:${aCol}-${bLine}:${bCol}`;
  }

  const from = Math.min(startLine, endLine);
  const to = Math.max(startLine, endLine);
  return from === to ? `lines:${from}` : `lines:${from}-${to}`;
}

export function formatTarget(target: Target): string {
  if (target.kind === 'region') return target.id;

  return formatLineTarget(
    target.start.line,
    target.end.line,
    target.start.column,
    target.end.column,
  );
}

export function describeTarget(target: string | Target, code?: TakeCodeMap): string {
  const parsed = typeof target === 'string' ? parseTarget(target) : target;
  if (!parsed) return typeof target === 'string' ? target : '';
  if (parsed.kind === 'region') return parsed.id;

  const { start, end } = parsed;
  const hasCols = start.column !== undefined || end.column !== undefined;
  const symbol = !hasCols
    ? code?.symbols.find(s => s.startLine === start.line && s.endLine === end.line)
    : undefined;

  const startText = start.column !== undefined ? `L${start.line}:${start.column}` : `L${start.line}`;
  const endText = end.column !== undefined ? `${end.line}:${end.column}` : `${end.line}`;
  const lines = start.line === end.line && !hasCols
    ? startText
    : start.line === end.line && start.column !== undefined && end.column !== undefined
      ? `L${start.line}:${start.column}–${end.column}`
      : `${startText}–${endText}`;

  return symbol ? `${symbol.name} (${lines})` : lines;
}

function preceding(rows: readonly { tMs: number }[], t: number) {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const row = rows[mid];
    expect(row, 'Missing timeline row');

    if (row.tMs <= t) lo = mid + 1;
    else hi = mid;
  }

  return lo - 1;
}

export function boxAt(frames: readonly TakeBoundFrame[], target: string, t: number): Rect | undefined {
  const index = preceding(frames, t);
  const before = frames[index];
  if (!before || !Object.hasOwn(before.boxes, target)) return;

  const a = before.boxes[target];
  const after = frames[index + 1];
  if (!a || !after || !Object.hasOwn(after.boxes, target)) return a;

  const b = after.boxes[target];
  expect(b, 'Missing interpolation target');

  const ratio = (t - before.tMs) / (after.tMs - before.tMs);
  const mix = (key: keyof Rect) => a[key] + ratio * (b[key] - a[key]);

  return { x: mix('x'), y: mix('y'), width: mix('width'), height: mix('height') };
}

export function codeLinesBox(code: TakeCodeMap, startLine: number, endLine: number): Rect | undefined {
  const matched = code.lines.filter(entry => entry.line >= startLine && entry.line <= endLine);
  if (!matched.length) return;

  const top = Math.min(...matched.map(entry => entry.y));
  const bottom = Math.max(...matched.map(entry => entry.y + entry.height));
  if (bottom <= top) return;

  return { x: code.x, y: top, width: code.width, height: bottom - top };
}

export function codeRangeBoxes(code: TakeCodeMap, range: LineRangeTarget): Rect[] | undefined {
  const matched = code.lines.filter(entry => entry.line >= range.startLine && entry.line <= range.endLine);
  if (!matched.length) return;

  const hasCols = (range.startCol !== undefined || range.endCol !== undefined) && code.charWidth !== undefined;
  if (!hasCols) {
    const whole = codeLinesBox(code, range.startLine, range.endLine);
    return whole ? [whole] : undefined;
  }

  const originX = code.textX ?? code.x;
  const cw = code.charWidth!;
  const maxX = code.x + code.width;
  const boxes: Rect[] = [];

  for (const entry of matched) {
    const text = entry.text ?? '';
    const lineLen = Math.max(1, text.length);
    const leadingSpaces = text.length - text.trimStart().length;
    const isStart = entry.line === range.startLine;
    const isEnd = entry.line === range.endLine;

    const fromCol = isStart && range.startCol !== undefined
      ? range.startCol
      : Math.min(lineLen, leadingSpaces + 1);
    const toCol = isEnd && range.endCol !== undefined
      ? range.endCol
      : lineLen;

    const clampedFrom = Math.max(1, fromCol);
    const clampedTo = Math.max(clampedFrom, toCol);
    const x = Math.max(code.x, Math.min(maxX - cw, originX + (clampedFrom - 1) * cw));
    const right = Math.min(maxX, originX + clampedTo * cw);
    const width = Math.max(cw, right - x);
    boxes.push({ x, y: entry.y, width, height: entry.height });
  }

  return boxes.length ? boxes : undefined;
}

export function unionRects(rects: readonly Rect[]): Rect | undefined {
  if (!rects.length) return;

  const left = Math.min(...rects.map(r => r.x));
  const top = Math.min(...rects.map(r => r.y));
  const right = Math.max(...rects.map(r => r.x + r.width));
  const bottom = Math.max(...rects.map(r => r.y + r.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function resolveTarget(take: Take, target: string | Target, t: number): ResolvedTarget | undefined {
  const parsed = typeof target === 'string' ? parseTarget(target) : target;
  if (!parsed) return;

  if (parsed.kind === 'code') {
    if (!take.code) return;

    const regions = codeRangeBoxes(take.code, {
      startLine: parsed.start.line,
      endLine: parsed.end.line,
      ...(parsed.start.column !== undefined ? { startCol: parsed.start.column } : {}),
      ...(parsed.end.column !== undefined ? { endCol: parsed.end.column } : {}),
    });
    const bounds = regions ? unionRects(regions) : undefined;
    return regions && bounds ? { regions, bounds } : undefined;
  }

  const single = boxAt(take.bounds, parsed.id, t);
  return single ? { regions: [single], bounds: single } : undefined;
}

export function targetBoxesAt(take: Take, target: string, t: number): Rect[] | undefined {
  const resolved = resolveTarget(take, target, t);
  return resolved ? [...resolved.regions] : undefined;
}

export function targetBoxAt(take: Take, target: string, t: number): Rect | undefined {
  return resolveTarget(take, target, t)?.bounds;
}

export function hitTestCodeCursor(
  code: TakeCodeMap,
  take: Take,
  view: ProjectionView,
  canvasX: number,
  canvasY: number,
): CodeCursor | undefined {
  let best = code.lines[0];
  let bestDist = Infinity;
  for (const entryLine of code.lines) {
    const projected = project(
      { x: code.x, y: entryLine.y, width: code.width, height: entryLine.height },
      take,
      view,
    );
    const center = projected.y + projected.height / 2;
    const dist = Math.abs(canvasY - center);
    if (dist < bestDist) {
      bestDist = dist;
      best = entryLine;
    }
  }

  if (!best) return;
  if (!code.charWidth) return { line: best.line, inText: false };

  const originX = code.textX ?? code.x;
  const originProjected = project(
    { x: originX, y: best.y, width: code.charWidth, height: best.height },
    take,
    view,
  );
  const cellWidth = originProjected.width;
  const text = best.text ?? '';
  const maxCol = Math.max(1, text.length);

  // Dragging in the left gutter margin (left of column 1) selects whole lines;
  // dragging inside the text itself selects exact character columns.
  const offset = (canvasX - originProjected.x) / Math.max(0.5, cellWidth);
  if (offset < -0.5) return { line: best.line, inText: false };

  const col = Math.max(1, Math.min(maxCol, Math.floor(offset) + 1));
  return { line: best.line, col, inText: true };
}
