import type { Page } from 'playwright-core';
import type { CodeObserver } from '../capture/index.ts';
import { CodeMapSchema, type CodeMap, type CodeSymbol } from '../core/index.ts';

export interface MonacoCodeMapOptions {
  /** Override the displayed file path; defaults to the active editor tab label. */
  file?: string;
  /** CSS selector for the target Monaco editor container. */
  editorSelector?: string;
  /** When false, emits geometry-only line entries without source text. Defaults to true. */
  includeText?: boolean;
  /** Explicit symbol ranges; if omitted and text is available, simple top-level declarations are extracted. */
  symbols?: CodeSymbol[];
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
 * Extract a static v2 `CodeMap` from the currently visible Monaco editor in `page`.
 *
 * Returns `undefined` if no visible Monaco editor with rendered lines is present.
 */
export async function extractMonacoCodeMap(
  page: Page,
  options: MonacoCodeMapOptions = {},
): Promise<CodeMap | undefined> {
  const includeText = options.includeText ?? true;

  const raw = await page.evaluate(({ editorSelector, fileOverride, includeText }) => {
    const visible = (element: Element) => {
      if (typeof element.checkVisibility === 'function') {
        return element.checkVisibility({ checkVisibilityCSS: true });
      }
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const candidates = editorSelector
      ? [editorSelector]
      : ['.editor-instance .monaco-editor', '.monaco-editor'];

    let editor: Element | undefined;
    for (const selector of candidates) {
      editor = Array.from(document.querySelectorAll(selector)).find(node =>
        visible(node) && !node.closest('.interactive-input-part'));
      if (editor) break;
    }

    if (!editor) return null;

    const viewLines = editor.querySelector('.view-lines');
    if (!viewLines) return null;

    const lineElements = Array.from(viewLines.querySelectorAll('.view-line')).filter(visible);
    if (!lineElements.length) return null;

    const editorRect = editor.getBoundingClientRect();
    const viewRect = viewLines.getBoundingClientRect();
    if (editorRect.width <= 0 || editorRect.height <= 0 || innerWidth <= 0 || innerHeight <= 0) {
      return null;
    }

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

    // Measure monospace character advance using the editor's live rendered font.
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

      const text = includeText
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
    if (!lines.length) return null;

    const activeTab = document.querySelector('[role="tab"][aria-selected="true"], .tab.active');
    const inferredFile = activeTab?.getAttribute('aria-label')?.split(',')[0]?.trim()
      || activeTab?.textContent?.trim()
      || 'editor';

    const x = Math.max(0, Math.min(1, editorRect.left / innerWidth));
    const right = Math.max(0, Math.min(1, editorRect.right / innerWidth));
    const width = right - x;
    if (width <= 0) return null;

    const textX = Math.max(0, Math.min(1, viewRect.left / innerWidth));

    return {
      mode: 'static' as const,
      file: fileOverride ?? inferredFile,
      x,
      width,
      textX,
      ...(charWidth !== undefined && charWidth > 0 && charWidth < 1 ? { charWidth } : {}),
      lines,
    };
  }, {
    editorSelector: options.editorSelector ?? null,
    fileOverride: options.file ?? null,
    includeText,
  });

  if (!raw) return undefined;

  const symbols = options.symbols ?? (includeText ? inferSymbolsFromLines(raw.lines) : []);
  return CodeMapSchema.parse({
    ...raw,
    symbols,
  });
}

export function monacoCodeObserver(page: Page, options: MonacoCodeMapOptions = {}): CodeObserver {
  return {
    observe: () => extractMonacoCodeMap(page, options),
  };
}
