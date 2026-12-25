import type { Page } from 'playwright-core';
import type { CodeObserver } from './code.ts';
import { NameSchema } from './fixtures.ts';
import {
  parseCodeMap,
  type CodeMap,
  type CodeSurface,
  type CodeSymbol,
} from '../core/node.ts';

export interface MonacoCodeMapOptions {
  /** Override the displayed file path for single-pane captures; defaults to the active editor tab label. */
  file?: string;
  /** CSS selector for target Monaco editor containers. */
  editorSelector?: string;
  /** Optional explicit pane names (ordered left-to-right, top-to-bottom) for multi-pane captures. */
  panes?: readonly string[];
  /** Alias for `panes` kept for backwards compatibility. */
  paneNames?: readonly string[];
  /** When false, omits source text from `lines` in `code.json`. Defaults to true. */
  includeText?: boolean;
  /** When true (default), infers top-level declaration symbol ranges even when `includeText` is false. */
  includeSymbols?: boolean;
  /** Explicit symbol ranges; if omitted and `includeSymbols` is true, top-level declarations are extracted. */
  symbols?: CodeSymbol[];
}

export interface PaneBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const declarationPatterns: readonly { kind: string; pattern: RegExp }[] = [
  { kind: 'function', pattern: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/ },
  { kind: 'class', pattern: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/ },
  { kind: 'interface', pattern: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/ },
  { kind: 'type', pattern: /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/ },
  { kind: 'variable', pattern: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/ },
  { kind: 'function', pattern: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)/ },
  { kind: 'struct', pattern: /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_][\w]*)/ },
  { kind: 'enum', pattern: /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_][\w]*)/ },
  { kind: 'trait', pattern: /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_][\w]*)/ },
  { kind: 'function', pattern: /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)/ },
];

/**
 * Derive coarse top-level symbol spans from extracted line text when no explicit
 * language-server symbol table is provided.
 */
export function inferSymbolsFromLines(
  lines: readonly { line: number; text?: string }[],
): CodeSymbol[] {
  const nonEmpty = lines.filter(entry => entry.text && entry.text.trim().length > 0);
  const minIndent = nonEmpty.reduce(
    (min, entry) => Math.min(min, entry.text?.match(/^(\s*)/)?.[1]?.length ?? 0),
    Number.POSITIVE_INFINITY,
  );
  const starts: { name: string; kind: string; line: number }[] = [];

  for (const entry of nonEmpty) {
    if (!entry.text) continue;
    const indent = entry.text.match(/^(\s*)/)?.[1]?.length ?? 0;
    if (indent > minIndent) continue;

    for (const { kind, pattern } of declarationPatterns) {
      const match = pattern.exec(entry.text);
      if (match?.[1]) {
        starts.push({ name: match[1], kind, line: entry.line });
        break;
      }
    }
  }

  const lastLine = lines.at(-1)?.line ?? 1;
  return starts.map((current, index) => {
    const next = starts[index + 1];
    const endLine = next ? Math.max(current.line, next.line - 1) : lastLine;
    return { name: current.name, kind: current.kind, startLine: current.line, endLine };
  });
}

/**
 * Order visible editor panes and assign stable layout keys:
 * - 2 side-by-side panes → `left`, `right`
 * - 2 stacked panes → `top`, `bottom`
 * - 3+ panes → `pane-1`, `pane-2`, ... (row-major order)
 *
 * When `paneNames` is provided, those validated identifiers override the default keys.
 */
export function orderAndKeyPanes<T extends PaneBox>(
  panes: readonly T[],
  paneNames?: readonly string[],
): readonly { readonly id: string; readonly pane: T }[] {
  if (panes.length === 0) return [];

  let ordered: T[];
  let defaultIds: string[];

  if (panes.length === 2) {
    const [a, b] = panes as [T, T];
    const dx = Math.abs((a.x + a.width / 2) - (b.x + b.width / 2));
    const dy = Math.abs((a.y + a.height / 2) - (b.y + b.height / 2));

    if (dx >= dy) {
      ordered = a.x <= b.x ? [a, b] : [b, a];
      defaultIds = ['left', 'right'];
    } else {
      ordered = a.y <= b.y ? [a, b] : [b, a];
      defaultIds = ['top', 'bottom'];
    }
  } else {
    ordered = [...panes].sort((a, b) => {
      const sameRow = Math.abs(a.y - b.y) < Math.min(a.height, b.height) * 0.5;
      return sameRow ? a.x - b.x : a.y - b.y;
    });
    defaultIds = ordered.map((_, index) => `pane-${index + 1}`);
  }

  if (paneNames !== undefined && paneNames.length !== ordered.length) {
    throw new Error(`paneNames length mismatch: expected ${ordered.length}, got ${paneNames.length}`);
  }

  const seen = new Set<string>();
  return ordered.map((pane, index) => {
    const rawId = paneNames?.[index] ?? defaultIds[index] ?? `pane-${index + 1}`;
    const id = NameSchema.parse(rawId);
    if (seen.has(id)) {
      throw new Error(`Duplicate code pane identifier: ${id}`);
    }
    seen.add(id);

    return { id, pane };
  });
}

/**
 * Extract a v2 `CodeMap` from all visible Monaco editors in `page`.
 *
 * Returns a classic single-pane `CodeMap` (`mode: 'static'`) when one editor is visible
 * (unless explicit `paneNames` are given), or a multi-pane `CodeMap` (`mode: 'multi'`)
 * when multiple visible editors are present.
 */
export async function extractMonacoCodeMap(
  page: Page,
  options: MonacoCodeMapOptions = {},
): Promise<CodeMap | undefined> {
  const includeText = options.includeText ?? true;
  const includeSymbols = options.includeSymbols ?? true;
  const needsText = includeText || (includeSymbols && options.symbols === undefined);
  const paneNames = options.panes ?? options.paneNames;

  const rawPanes = await page.evaluate(({ editorSelector, fileOverride, needsText }) => {
    const visible = (element: Element) => {
      if (typeof element.checkVisibility === 'function') {
        if (!element.checkVisibility({ checkVisibilityCSS: true })) return false;
      }
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const candidates = editorSelector
      ? [editorSelector]
      : ['.editor-instance .monaco-editor', '.monaco-editor'];

    let editors: Element[] = [];
    for (const selector of candidates) {
      const found = Array.from(document.querySelectorAll(selector)).filter(node =>
        visible(node) && !node.closest('.interactive-input-part'));
      if (found.length) {
        editors = found;
        break;
      }
    }

    if (!editors.length || innerWidth <= 0 || innerHeight <= 0) return [];

    const extracted: {
      file: string;
      x: number;
      y: number;
      width: number;
      height: number;
      textX: number;
      charWidth?: number;
      lines: { line: number; y: number; height: number; text?: string }[];
    }[] = [];

    for (const editor of editors) {
      const viewLines = editor.querySelector('.view-lines');
      if (!viewLines) continue;

      const lineElements = Array.from(viewLines.querySelectorAll('.view-line')).filter(visible);
      if (!lineElements.length) continue;

      const editorRect = editor.getBoundingClientRect();
      const viewRect = viewLines.getBoundingClientRect();
      if (editorRect.width <= 0 || editorRect.height <= 0) continue;

      const gutterNodes = Array.from(editor.querySelectorAll('.margin-view-overlays .line-numbers'))
        .filter(visible)
        .map(node => {
          const number = Number(node.textContent?.trim());
          const rect = node.getBoundingClientRect();
          return Number.isInteger(number) && number > 0
            ? { line: number, midY: rect.top + rect.height / 2, height: rect.height }
            : null;
        })
        .filter((item): item is { line: number; midY: number; height: number } => item !== null);

      const probe = document.createElement('span');
      probe.textContent = 'MMMMMMMMMMMMMMMMMMMM';
      probe.style.position = 'absolute';
      probe.style.visibility = 'hidden';
      probe.style.whiteSpace = 'pre';
      probe.style.pointerEvents = 'none';
      viewLines.appendChild(probe);
      const probeWidth = probe.getBoundingClientRect().width;
      probe.remove();

      const charWidthPx = probeWidth > 0 ? probeWidth / 20 : 0;
      const charWidth = charWidthPx > 0 ? charWidthPx / innerWidth : undefined;

      const sortedLines = lineElements
        .map(node => ({ node, rect: node.getBoundingClientRect() }))
        .filter(({ rect }) => rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight)
        .sort((a, b) => a.rect.top - b.rect.top);

      const byLineNumber = new Map<number, { line: number; y: number; height: number; text?: string }>();
      for (const [index, { node, rect }] of sortedLines.entries()) {
        const midY = rect.top + rect.height / 2;
        let matchedLine = index + 1;
        let bestDistance = Number.POSITIVE_INFINITY;

        for (const gutter of gutterNodes) {
          const distance = Math.abs(gutter.midY - midY);
          if (distance < bestDistance && distance <= Math.max(rect.height, gutter.height)) {
            bestDistance = distance;
            matchedLine = gutter.line;
          }
        }

        const y = Math.max(0, Math.min(1, rect.top / innerHeight));
        const bottom = Math.max(0, Math.min(1, rect.bottom / innerHeight));
        const height = bottom - y;
        if (height <= 0) continue;

        const text = needsText
          ? (node.textContent ?? '').replace(/\u00a0/g, ' ')
          : undefined;

        byLineNumber.set(matchedLine, {
          line: matchedLine,
          y,
          height,
          ...(text !== undefined ? { text } : {}),
        });
      }

      const lines = Array.from(byLineNumber.values()).sort((a, b) => a.line - b.line);
      if (!lines.length) continue;

      const group = editor.closest('.editor-group-container');
      const activeTab = (group ?? document).querySelector('[role="tab"][aria-selected="true"], .tab.active');
      const singleTabLabel = activeTab
        ? null
        : (group ?? document).querySelector('.title-label .label-name, .title .label-name');
      const fallbackTab = activeTab
        ?? singleTabLabel
        ?? document.querySelector('[role="tab"][aria-selected="true"], .tab.active');
      const inferredFile = fallbackTab?.getAttribute('aria-label')?.split(',')[0]?.trim()
        || fallbackTab?.textContent?.trim()
        || 'editor';

      const x = Math.max(0, Math.min(1, editorRect.left / innerWidth));
      const right = Math.max(0, Math.min(1, editorRect.right / innerWidth));
      const width = right - x;
      const y = Math.max(0, Math.min(1, editorRect.top / innerHeight));
      const bottom = Math.max(0, Math.min(1, editorRect.bottom / innerHeight));
      const height = bottom - y;
      if (width <= 0 || height <= 0) continue;

      const textX = Math.max(0, Math.min(1, viewRect.left / innerWidth));

      extracted.push({
        file: fileOverride ?? inferredFile,
        x,
        y,
        width,
        height,
        textX,
        ...(charWidth !== undefined && charWidth > 0 && charWidth < 1 ? { charWidth } : {}),
        lines,
      });
    }

    return extracted;
  }, {
    editorSelector: options.editorSelector ?? null,
    fileOverride: options.file ?? null,
    needsText,
  });

  if (!rawPanes.length) return undefined;

  const stripText = (lines: readonly { line: number; y: number; height: number; text?: string }[]) =>
    includeText
      ? [...lines]
      : lines.map(({ line, y, height }) => ({ line, y, height }));

  if (rawPanes.length === 1 && !paneNames?.length) {
    const sole = rawPanes[0]!;
    const symbols = options.symbols ?? (includeSymbols ? inferSymbolsFromLines(sole.lines) : []);
    return parseCodeMap({
      mode: 'static',
      file: sole.file,
      x: sole.x,
      width: sole.width,
      textX: sole.textX,
      ...(sole.charWidth !== undefined ? { charWidth: sole.charWidth } : {}),
      lines: stripText(sole.lines),
      symbols,
    });
  }

  const keyed = orderAndKeyPanes(rawPanes, paneNames);
  const panes: Record<string, CodeSurface> = {};

  for (const { id, pane } of keyed) {
    const symbols = includeSymbols ? inferSymbolsFromLines(pane.lines) : [];
    panes[id] = {
      file: pane.file,
      x: pane.x,
      width: pane.width,
      textX: pane.textX,
      ...(pane.charWidth !== undefined ? { charWidth: pane.charWidth } : {}),
      lines: stripText(pane.lines),
      symbols,
    };
  }

  const parsed = parseCodeMap({
    mode: 'multi',
    panes,
  });
  if (parsed.mode !== 'multi') return parsed;

  // Preserve visual left-to-right pane key order (Rust BTreeMap sorts keys alphabetically).
  const orderedPanes: Record<string, CodeSurface> = {};
  for (const { id } of keyed) {
    const surface = parsed.panes[id];
    if (surface) orderedPanes[id] = surface;
  }
  return {
    mode: 'multi',
    panes: orderedPanes,
  };
}

export function monacoCodeObserver(page: Page, options: MonacoCodeMapOptions = {}): CodeObserver {
  return {
    observe: () => extractMonacoCodeMap(page, options),
  };
}
