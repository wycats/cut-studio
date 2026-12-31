import {
  canvas,
  codeLinesBox,
  codePanes,
  codeSurfaceFor,
  describeTarget,
  formatLineTarget,
  hitTestCodeCursor,
  parseLineTarget,
  project,
  resolveTarget,
  type CodeCursor,
  type CodeSurface,
  type Take,
  type TimelineFrameState,
} from '../../core/index.ts';
import { place } from '../dom.ts';
import { selectedItem, type DerivedState } from '../state/derive.ts';
import type { IntervalSelection } from '../state/history.ts';
import type { StudioStore } from '../state/store.ts';
import { enrichmentForCode, type SurfaceEnrichment } from './candidates.ts';

export function createCodeRangeController(targets: HTMLElement, store: StudioStore) {
  let inlineGrid: HTMLDivElement | null = null;
  let selectionFrame: HTMLDivElement | null = null;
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
    inlineGrid?.remove();
    inlineGrid = null;
    selectionFrame?.remove();
    selectionFrame = null;
  }

  let drag: { grid: HTMLElement; pointerId: number } | undefined;

  function cancelDrag() {
    if (!drag) return;
    const { grid, pointerId } = drag;
    drag = undefined;
    if (grid.hasPointerCapture(pointerId)) grid.releasePointerCapture(pointerId);
  }

  function renderSurfaces(
    derived: DerivedState,
    hover: (target: string, event: PointerEvent) => void,
    show: (target: string, intent: 'selecting' | 'pin') => void,
    cancel: () => void,
    inspectSurface: (anchor: HTMLButtonElement, enrichment: SurfaceEnrichment) => void,
  ) {
    const { take } = derived.activeClip;
    if (!take.code) return;
    const view = derived.stageView;
    for (const { id, surface } of codePanes(take.code)) {
      const first = surface.lines[0];
      const last = surface.lines.at(-1);
      const box = first && last && codeLinesBox(surface, first.line, last.line);
      if (!box) continue;
      const grid = document.createElement('div');
      grid.className = 'code-grid';
      if (id) grid.dataset.pane = id;
      place(grid, project(box, take, view), canvas);

      const enrichment = enrichmentForCode(surface);
      const badge = document.createElement('button');
      badge.type = 'button';
      badge.className = 'surface-kind';
      badge.dataset.kind = 'code';
      badge.setAttribute('aria-label', `${enrichment.title} · ${enrichment.subject}`);
      badge.title = `${enrichment.title} · ${enrichment.subject}`;
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('aria-hidden', 'true');
      const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', '#surface-code');
      svg.append(use);
      badge.append(svg);
      badge.onclick = event => {
        event.stopPropagation();
        inspectSurface(badge, enrichment);
      };
      grid.append(badge);
      targets.append(grid);

      let anchor: CodeCursor;
      let wholeLines: boolean;
      const hit = (event: PointerEvent) => hitTest(surface, take, view, event.clientX, event.clientY);
      const line = (n: number) => formatLineTarget(n, n, undefined, undefined, id);
      function selection(end: CodeCursor, alt: boolean) {
        const precise = !wholeLines && !alt && anchor.col !== undefined && end.col !== undefined &&
          (anchor.line !== end.line || anchor.col !== end.col);
        return precise ? formatLineTarget(anchor.line, end.line, anchor.col, end.col, id)
          : formatLineTarget(anchor.line, end.line, undefined, undefined, id);
      }

      grid.onpointerdown = event => {
        if (!event.isPrimary || event.button !== 0) return;
        if (event.target instanceof Element && event.target.closest('button')) return;
        const cursor = hit(event);
        if (!cursor) return;
        anchor = cursor;
        wholeLines = !cursor.inText || cursor.col === undefined || event.altKey;
        grid.setPointerCapture(event.pointerId);
        drag = { grid, pointerId: event.pointerId };
        show(line(cursor.line), 'selecting');
      };
      grid.onpointermove = event => {
        if (!event.isPrimary) return;
        if (!drag && event.target instanceof Element && event.target.closest('button')) return;
        const cursor = hit(event);
        if (!cursor) return;
        if (drag?.pointerId === event.pointerId) show(selection(cursor, event.altKey), 'selecting');
        else if (!drag && !event.buttons && event.pointerType !== 'touch') hover(line(cursor.line), event);
      };
      grid.onpointerup = event => {
        if (drag?.pointerId !== event.pointerId) return;
        cancelDrag();
        show(selection(hit(event) ?? anchor, event.altKey), 'pin');
      };
      grid.onlostpointercapture = () => {
        if (drag?.grid !== grid) return;
        drag = undefined;
        cancel();
      };
    }
  }

  function renderInlineHandles(derived: DerivedState) {
    const mode = store.session.mode;
    const isCodeDrag = mode.kind === 'dragging' && mode.source === 'code';

    if ((mode.kind !== 'idle' && !isCodeDrag) || derived.frame.chapter) {
      clear();
      return;
    }

    const sel = derived.activeSelection;
    if (!sel || (sel.track !== 'spotlights' && sel.track !== 'punches')) {
      clear();
      return;
    }

    const { take, clip } = derived.activeClip;
    const item = clip[sel.track][sel.index];
    if (!item || !('target' in item)) {
      clear();
      return;
    }
    if (derived.frame.sourceMs < item.startMs || derived.frame.sourceMs >= item.endMs) {
      clear();
      return;
    }

    const view = derived.stageView;
    const fullTake = mode.kind === 'idle' && Boolean(mode.fullTake);
    const { code } = take;
    const range = typeof item.target === 'string' ? parseLineTarget(item.target) : null;
    const canInlineLines = Boolean(
      code && range && range.startCol === undefined && range.endCol === undefined && codeSurfaceFor(code, range.pane),
    );
    if (!canInlineLines) {
      inlineGrid?.remove();
      inlineGrid = null;
      // Paused Punch-ins already render zoomed to zoom = 1 on #viewport; only show a
      // crop frame over the unzoomed Full take view so the user can see the crop target.
      if (sel.track === 'punches' && !fullTake) {
        selectionFrame?.remove();
        selectionFrame = null;
        return;
      }
      const resolved = resolveTarget(take, item.target, view.sourceMs);
      if (!resolved) {
        selectionFrame?.remove();
        selectionFrame = null;
        return;
      }
      if (!selectionFrame || !selectionFrame.isConnected) {
        selectionFrame = document.createElement('div');
        selectionFrame.className = 'selection-frame';
        const badge = document.createElement('span');
        badge.className = 'code-badge';
        selectionFrame.append(badge);
        targets.append(selectionFrame);
      }
      selectionFrame.dataset.track = sel.track;
      place(selectionFrame, project(resolved.bounds, take, view), canvas);
      const badge = selectionFrame.querySelector<HTMLElement>('.code-badge');
      const prefix = sel.track === 'punches' ? 'Punch in' : 'Spotlight';
      if (badge) badge.textContent = `${prefix} · ${describeTarget(item.target, code)}`;
      return;
    }

    selectionFrame?.remove();
    selectionFrame = null;
    const surface = codeSurfaceFor(code!, range!.pane)!;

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

    const gridRegion = project(fullBox, take, view);

    if (!inlineGrid || !inlineGrid.isConnected || !isCodeDrag) {
      inlineGrid?.remove();
      const grid = document.createElement('div');
      grid.className = 'code-grid inline-code-grid';
      grid.dataset.track = sel.track;
      if (range!.pane) grid.dataset.pane = range!.pane;

      const band = document.createElement('div');
      band.className = 'inline-code-band';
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
        store.beginTransaction('code', { label: 'Code lines' });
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
          { selection: selCopy, label: 'Code lines' },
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
    const box = codeLinesBox(surface, range!.startLine, range!.endLine);
    if (!band || !badge || !box) return;
    const projected = project(box, take, view);
    band.style.top = `${(projected.y - gridRegion.y) / gridRegion.height * 100}%`;
    band.style.height = `${projected.height / gridRegion.height * 100}%`;
    const targetText = describeTarget(item.target, code);
    const prefix = sel.track === 'punches' ? 'Punch in' : 'Spotlight';
    badge.textContent = `${prefix} · ${targetText}`;
  }

  return {
    renderSurfaces,
    cancelDrag,
    renderInlineHandles,
    get selecting() { return Boolean(drag); },
  };
}
