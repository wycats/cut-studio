import type { CodeSymbol } from '../core/index.ts';

export interface SymbolNode {
  readonly symbol: CodeSymbol;
  readonly depth: number;
  readonly path: readonly string[];
  readonly children: readonly SymbolNode[];
}

interface MutableSymbolNode {
  readonly symbol: CodeSymbol;
  depth: number;
  path: string[];
  readonly children: MutableSymbolNode[];
}

/**
 * Derive a containment hierarchy from a pane's symbols using each symbol's
 * smallest strictly enclosing line range. Shared start or end lines count as
 * containment; identical ranges remain siblings rather than inventing nesting.
 */
export function buildSymbolTree(symbols: readonly CodeSymbol[]): readonly SymbolNode[] {
  const nodes: MutableSymbolNode[] = symbols.map(symbol => ({
    symbol,
    depth: 0,
    path: [symbol.name],
    children: [],
  }));

  const roots: MutableSymbolNode[] = [];

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    const { startLine, endLine } = node.symbol;
    const span = endLine - startLine;

    let bestParent: MutableSymbolNode | undefined;
    let bestSpan = Number.POSITIVE_INFINITY;

    for (let j = 0; j < nodes.length; j += 1) {
      if (i === j) continue;
      const candidate = nodes[j]!;
      const cStart = candidate.symbol.startLine;
      const cEnd = candidate.symbol.endLine;
      const cSpan = cEnd - cStart;
      if (cStart <= startLine && cEnd >= endLine && cSpan > span && cSpan < bestSpan) {
        bestParent = candidate;
        bestSpan = cSpan;
      }
    }

    if (bestParent) {
      bestParent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  function assignDepth(list: MutableSymbolNode[], depth: number, prefix: readonly string[]) {
    for (const node of list) {
      node.depth = depth;
      node.path = [...prefix, node.symbol.name];
      assignDepth(node.children, depth + 1, node.path);
    }
  }

  assignDepth(roots, 0, []);
  return roots;
}

export function flattenSymbolTree(roots: readonly SymbolNode[]): readonly SymbolNode[] {
  const ordered: SymbolNode[] = [];

  function walk(list: readonly SymbolNode[]) {
    for (const node of list) {
      ordered.push(node);
      walk(node.children);
    }
  }

  walk(roots);
  return ordered;
}
