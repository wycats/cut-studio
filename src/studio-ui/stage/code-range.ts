import {
  canvas,
  codeLinesBox,
  codePanes,
  codeRangeBoxes,
  codeSurfaceFor,
  describeTarget,
  formatLineTarget,
  hitTestCodeCursor,
  parseLineTarget,
  project,
  type CodeCursor,
  type CodeSurface,
  type LineRangeTarget,
  type Rect,
  type Take,
  type TimelineFrameState,
} from '../../core/index.ts';
import { place } from '../dom.ts';
import { selectedItem, type DerivedState } from '../state/derive.ts';
import type { IntervalSelection } from '../state/history.ts';
import { activeTool } from '../state/mode.ts';
import type { StudioStore } from '../state/store.ts';

function renderBandRects(
  container: HTMLElement,
  code: CodeSurface,
  take: Take,
  view: TimelineFrameState,
  gridRegion: Rect,
  range: LineRangeTarget,
  label: string,
) {
  const boxes = codeRangeBoxes(code, range);
  container.replaceChildren();
  if (!boxes?.length) return;

  boxes.forEach((box, index) => {
    const projected = project(box, take, view);
    const piece = document.createElement('div');
    piece.className = 'code-band';
    piece.style.left = `${(projected.x - gridRegion.x) / gridRegion.width * 100}%`;
    piece.style.width = `${projected.width / gridRegion.width * 100}%`;
    piece.style.top = `${(projected.y - gridRegion.y) / gridRegion.height * 100}%`;
    piece.style.height = `${projected.height / gridRegion.height * 100}%`;
    if (index === 0) {
      const badge = document.createElement('span');
      badge.className = 'code-badge';
      badge.textContent = label;
      piece.append(badge);
    }
    container.append(piece);
  });
}

export function createCodeRangeController(targets: HTMLElement, store: StudioStore) {
  let inlineGrid: HTMLDivElement | null = null;
  let inlineDragEdge: 'start' | 'end' | null = null;
  let inlineFixedLine = 1;
  let inlinePane: string | undefined;
  let inlineSelection: IntervalSelection | null = null;

  function hitTest(
    surface: CodeSurface,
    take: Take,
    view: TimelineFrameState,
    clientX: number,
    clientY: number,
  ): CodeCursor | undefined {
    const rect = targets.getBoundingClientRect();
    const canvasX = (clientX - rect.left) / rect.width * canvas.width;
    const canvasY = (clientY - rect.top) / rect.height * canvas.height;
    return hitTestCodeCursor(surface, take, view, canvasX, canvasY);
  }

  function clear() {
    inlineDragEdge = null;
    inlineSelection = null;
    inlinePane = undefined;
    inlineGrid = null;
    for (const grid of Array.from(targets.querySelectorAll('.code-grid'))) {
      grid.remove();
    }
  }

  function renderToolGrid(
    derived: DerivedState,
    commitTarget: (target: string, append: boolean) => void,
  ): boolean {
    for (const existing of Array.from(targets.querySelectorAll('.code-grid'))) {
      existing.remove();
    }
    inlineGrid = null;

    const { take } = derived.activeClip;
    const { code } = take;
    if (!code) return false;

    const view = derived.stageView;
    let rendered = false;

    for (const { id: paneId, surface } of codePanes(code)) {
      const firstLine = surface.lines[0];
      const lastLine = surface.lines.at(-1);
      const fullBox = firstLine && lastLine ? codeLinesBox(surface, firstLine.line, lastLine.line) : undefined;
      if (!fullBox) continue;

      const grid = document.createElement('div');
      grid.className = 'code-grid';
      if (paneId) grid.dataset.pane = paneId;
      const gridRegion = project(fullBox, take, view);
      place(grid, gridRegion, canvas);

      const previewLayer = document.createElement('div');
      previewLayer.className = 'code-preview-layer';
      grid.append(previewLayer);

      let anchor: CodeCursor | undefined;
      let head: CodeCursor | undefined;
      let wholeLineMode = false;
      let appendMode = false;

      function showSelection(from: CodeCursor, to: CodeCursor, asLines: boolean) {
        const target = !asLines && from.col !== undefined && to.col !== undefined
          ? formatLineTarget(from.line, to.line, from.col, to.col, paneId)
          : formatLineTarget(from.line, to.line, undefined, undefined, paneId);
        const parsed = parseLineTarget(target);
        if (!parsed) return;

        renderBandRects(previewLayer, surface, take, view, gridRegion, parsed, describeTarget(target, code));
      }

      grid.onpointermove = event => {
        const hit = hitTest(surface, take, view, event.clientX, event.clientY);
        if (!hit) return;

        head = hit;
        if (anchor) {
          showSelection(anchor, hit, wholeLineMode);
        } else {
          showSelection(hit, hit, true);
        }
      };

      grid.onpointerleave = () => {
        if (!anchor) previewLayer.replaceChildren();
      };

      grid.onpointerdown = event => {
        if (!event.isPrimary || event.button !== 0) return;

        event.preventDefault();
        event.stopPropagation();
        const hit = hitTest(surface, take, view, event.clientX, event.clientY);
        if (!hit) return;

        anchor = hit;
        head = hit;
        appendMode = event.shiftKey;
        wholeLineMode = !hit.inText || hit.col === undefined || event.altKey;
        grid.setPointerCapture(event.pointerId);
        showSelection(anchor, head, wholeLineMode);
      };

      grid.onpointerup = event => {
        if (!anchor) return;

        const end = hitTest(surface, take, view, event.clientX, event.clientY) ?? head ?? anchor;
        const target = !wholeLineMode && anchor.col !== undefined && end.col !== undefined
          ? formatLineTarget(anchor.line, end.line, anchor.col, end.col, paneId)
          : formatLineTarget(anchor.line, end.line, undefined, undefined, paneId);
        const append = appendMode || event.shiftKey;
        anchor = undefined;
        head = undefined;
        appendMode = false;
        if (grid.hasPointerCapture(event.pointerId)) grid.releasePointerCapture(event.pointerId);
        commitTarget(target, append);
      };

      grid.onpointercancel = () => {
        anchor = undefined;
        head = undefined;
        appendMode = false;
        previewLayer.replaceChildren();
      };

      targets.append(grid);
      rendered = true;
    }

    return rendered;
  }

  function renderInlineHandles(derived: DerivedState) {
    const mode = store.session.mode;
    const isCodeDrag = mode.kind === 'dragging' && mode.source === 'code';

    if (activeTool(mode) || mode.kind === 'playing' || mode.kind === 'editingText' || derived.frame.chapter) {
      clear();
      return;
    }

    const sel = derived.activeSelection;
    if (!sel || (sel.track !== 'spotlights' && sel.track !== 'punches')) {
      clear();
      return;
    }

    const { take, clip } = derived.activeClip;
    const { code } = take;
    if (!code) {
      clear();
      return;
    }

    const item = clip[sel.track][sel.index];
    if (!item || !('target' in item) || typeof item.target !== 'string') {
      clear();
      return;
    }
    if (derived.frame.sourceMs < item.startMs || derived.frame.sourceMs >= item.endMs) {
      clear();
      return;
    }

    const range = parseLineTarget(item.target);
    if (!range) {
      clear();
      return;
    }

    const surface = codeSurfaceFor(code, range.pane);
    if (!surface) {
      clear();
      return;
    }

    const firstLine = surface.lines[0];
    const lastLine = surface.lines.at(-1);
    if (!firstLine || !lastLine) {
      clear();
      return;
    }

    const fullBox = codeLinesBox(surface, firstLine.line, lastLine.line);
    if (!fullBox) {
      clear();
      return;
    }

    const view = derived.stageView;
    const gridRegion = project(fullBox, take, view);
    const isWholeLines = range.startCol === undefined && range.endCol === undefined;

    if (!inlineGrid || !inlineGrid.isConnected || !isCodeDrag) {
      targets.replaceChildren();
      const grid = document.createElement('div');
      grid.className = 'code-grid inline-code-grid';
      if (range.pane) grid.dataset.pane = range.pane;

      const band = document.createElement('div');
      band.className = 'code-band inline-code-band';
      grid.append(band);

      const badge = document.createElement('span');
      badge.className = 'code-badge';
      band.append(badge);

      const topHandle = document.createElement('div');
      topHandle.className = 'code-handle';
      topHandle.dataset.edge = 'start';
      topHandle.title = 'Drag top edge to adjust start line';
      band.append(topHandle);

      const bottomHandle = document.createElement('div');
      bottomHandle.className = 'code-handle';
      bottomHandle.dataset.edge = 'end';
      bottomHandle.title = 'Drag bottom edge to adjust end line';
      band.append(bottomHandle);

      const previewLayer = document.createElement('div');
      previewLayer.className = 'code-preview-layer';
      grid.append(previewLayer);

      function startEdgeDrag(edge: 'start' | 'end', event: PointerEvent) {
        if (!event.isPrimary || event.button !== 0) return;

        const currentDerived = store.derived;
        const currentSel = currentDerived.activeSelection;
        if (!currentSel || currentSel.track === 'opening') return;

        const currentTake = currentDerived.activeClip.take;
        const currentCode = currentTake.code;
        const currentItem = currentDerived.activeClip.clip[currentSel.track][currentSel.index];
        if (!currentCode || !currentItem || !('target' in currentItem) || typeof currentItem.target !== 'string') return;

        const currentRange = parseLineTarget(currentItem.target);
        if (!currentRange) return;

        const currentSurface = codeSurfaceFor(currentCode, currentRange.pane);
        if (!currentSurface) return;

        event.preventDefault();
        event.stopPropagation();
        const hit = hitTest(currentSurface, currentTake, currentDerived.stageView, event.clientX, event.clientY);
        if (!hit) return;

        inlineDragEdge = edge;
        inlineSelection = currentSel;
        inlinePane = currentRange.pane;
        inlineFixedLine = edge === 'start' ? currentRange.endLine : currentRange.startLine;
        store.beginTransaction('code');
        grid.setPointerCapture(event.pointerId);
        applyLineEdge(hit.line);
      }

      function applyLineEdge(line: number) {
        if (!inlineSelection) return;

        const nextTarget = formatLineTarget(inlineFixedLine, line, undefined, undefined, inlinePane);
        const currentItem = store.derived.activeClip.clip[inlineSelection.track][inlineSelection.index];
        if (!currentItem || !('target' in currentItem) || currentItem.target === nextTarget) return;

        const selCopy = inlineSelection;
        store.editClip(
          draft => {
            const draftItem = selectedItem(draft, selCopy);
            if ('target' in draftItem) draftItem.target = nextTarget;
          },
          { selection: selCopy },
        );
      }

      topHandle.onpointerdown = event => startEdgeDrag('start', event);
      bottomHandle.onpointerdown = event => startEdgeDrag('end', event);

      grid.onpointermove = event => {
        if (!inlineDragEdge) return;

        const currentDerived = store.derived;
        const currentTake = currentDerived.activeClip.take;
        const currentSurface = codeSurfaceFor(currentTake.code, inlinePane);
        if (!currentSurface) return;

        const hit = hitTest(currentSurface, currentTake, currentDerived.stageView, event.clientX, event.clientY);
        if (hit) applyLineEdge(hit.line);
      };

      function finishDrag(event: PointerEvent) {
        if (!inlineDragEdge) return;

        inlineDragEdge = null;
        inlineSelection = null;
        inlinePane = undefined;
        if (grid.hasPointerCapture(event.pointerId)) grid.releasePointerCapture(event.pointerId);
        store.endTransaction();
      }

      grid.onpointerup = finishDrag;
      grid.onpointercancel = finishDrag;

      targets.append(grid);
      inlineGrid = grid;
    }

    place(inlineGrid, gridRegion, canvas);
    const band = inlineGrid.querySelector<HTMLElement>('.inline-code-band');
    const badge = inlineGrid.querySelector<HTMLElement>('.inline-code-band .code-badge');
    const previewLayer = inlineGrid.querySelector<HTMLElement>('.code-preview-layer');
    if (!band || !badge || !previewLayer) return;

    if (isWholeLines) {
      previewLayer.replaceChildren();
      const box = codeLinesBox(surface, range.startLine, range.endLine);
      if (box) {
        const projected = project(box, take, view);
        band.hidden = false;
        band.style.left = '0%';
        band.style.width = '100%';
        band.style.top = `${(projected.y - gridRegion.y) / gridRegion.height * 100}%`;
        band.style.height = `${projected.height / gridRegion.height * 100}%`;
        badge.textContent = describeTarget(item.target, code);
      }
    } else {
      band.hidden = true;
      renderBandRects(previewLayer, surface, take, view, gridRegion, range, describeTarget(item.target, code));
    }
  }

  return {
    renderToolGrid,
    renderInlineHandles,
    clear,
  };
}
