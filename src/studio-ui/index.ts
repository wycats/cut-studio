import './browser-validation.ts';
import { expect } from '@workspace/utils/expect';
import { initialClip, sceneTitle } from '../clips.ts';
import { overlayLayout, palettes, renderOverlay, subtitleLeading, typography } from '../overlay-svg.ts';
import { CutManifestSchema, StudioProjectSchema, type Clip, type Interval, type Rect, type Take } from '../schema.ts';
import {
  boxAt,
  canvas,
  chapterOutline,
  codeLinesBox,
  codeRangeBoxes,
  evaluateCutAt,
  fps,
  layout,
  parseLineTarget,
  project,
  sourceToOutput,
  takeFor,
  validateCut,
  type LineRangeTarget,
} from '../timeline.ts';
import { setupLibrary, setupSequence } from './sequence.ts';
import {
  anchorNames,
  anchors,
  button,
  drawTracks,
  limits,
  seconds,
  selectedItem,
  time,
  trackNames,
  type Edge,
  type Selection,
} from './tracks.ts';

function element<T extends HTMLElement = HTMLElement>(id: string) {
  const node = document.getElementById(id);
  expect(node, `Missing control: ${id}`);

  return node as T;
}

const input = (id: string) => element<HTMLInputElement>(id);
const status = element('status');
const scrub = input('scrub');
const rail = element('rail');
const play = element('play');
const viewport = element('viewport');
const targets = element('targets');
const stage = element('stage');
const overlay = element('overlay');
const editor = element<HTMLTextAreaElement>('stage-text');
const addOnStage = element('add-on-stage');
const addSubtitle = element('add-subtitle');
const font = document.createElement('style');
font.textContent = typography;
document.head.append(font);

const response = await fetch('/api/project');
let revision = response.headers.get('etag')?.replace(/^"|"$/g, '') ?? '';
const projectData = StudioProjectSchema.parse(await response.json());
const { name, takes } = projectData;
let cut = projectData.cut;
validateCut(cut, takes);
element('name').textContent = name;

function updateBuilds() {
  const buildsByTarget = new Map<string, string>();
  const mixed = timeline.clips.some(({ take }) => {
    const { buildTarget, vsixSha256 } = take.provenance;
    const previous = buildsByTarget.get(buildTarget);
    buildsByTarget.set(buildTarget, vsixSha256);

    return previous !== undefined && previous !== vsixSha256;
  });

  element('builds').textContent = mixed ? 'This cut includes multiple VSIX builds.' : '';
}

let timeline = layout(cut, takes);
let frame = evaluateCutAt(cut, takes, 0);
let media: HTMLImageElement | HTMLVideoElement;
let tool: 'spotlights' | 'punches' | null = null;
let selection: Selection | null = null;
let edge: Edge = 'startMs';
let playing = false;
let animation = 0;
const undo = element<HTMLButtonElement>('undo');
const redo = element<HTMLButtonElement>('redo');
const past: Snapshot[] = [];
const future: Snapshot[] = [];
let gesture: Snapshot | undefined;
let cleanCut = JSON.stringify(cut);
let cleanStatus = '';
let updateBars: ReturnType<typeof drawTracks>;
let displayedClip = -1;
let displayedOpening = 0;
let openingDuration = 1400;

const stageFields = {
  caption: 'Caption',
  chapter: 'Opening title',
  subtitle: 'Subtitle',
  boundary: 'Boundary pill',
};

type StageField = keyof typeof stageFields;

function frameField(field: StageField) {
  return field === 'subtitle' ? 'chapterSubtitle' : field;
}

interface TextDraft {
  field: StageField;
  clip: Clip;
  selection: Selection | null;
  edge: Edge;
}

let textDraft: TextDraft | undefined;

function entry() {
  const current = timeline.clips[frame.clipIndex];
  expect(current, 'Missing active clip');

  // Preview the draft in the Inspector and lanes without publishing partial text to history.
  return textDraft ? { ...current, clip: textDraft.clip } : current;
}

function place(node: HTMLElement, rect: Rect, parent: Pick<Rect, 'width' | 'height'>) {
  Object.assign(node.style, {
    left: `${rect.x / parent.width * 100}%`,
    top: `${rect.y / parent.height * 100}%`,
    width: `${rect.width / parent.width * 100}%`,
    height: `${rect.height / parent.height * 100}%`,
  });
}

function renderMedia(crop: Rect) {
  const { provenance } = takeFor(takes, frame.take);
  if (!media || media.dataset.take !== frame.take) {
    if (media instanceof HTMLVideoElement) media.pause();

    media = provenance.media === 'capture.mp4' ? document.createElement('video') : new Image();
    media.dataset.take = frame.take;
    media.onerror = () => { status.textContent = 'Unable to decode capture'; };
    media.src = `/media/${frame.take}`;
    viewport.replaceChildren(media);
  }

  place(viewport, frame.viewport, canvas);
  place(media, { x: -crop.x, y: -crop.y, width: provenance.width, height: provenance.height }, crop);

  if (media instanceof HTMLVideoElement) {
    media.muted = true;
    const running = playing && !frame.chapter;
    const seconds = frame.sourceMs / 1000;
    if (!running || media.paused || Math.abs(media.currentTime - seconds) > 0.09) {
      media.currentTime = seconds;
    }

    const speed = frame.accelerated ? 4 : 1;
    if (media.playbackRate !== speed) media.playbackRate = speed;
    if (running && media.paused) {
      void media.play().catch(error => {
        if (error.name !== 'AbortError') status.textContent = error.message;
      });
    } else if (!running) {
      media.pause();
    }
  }
}

function seek(t: number, refresh = false) {
  const previous = frame;
  frame = evaluateCutAt(cut, takes, t);
  if (previous.clipIndex !== frame.clipIndex) {
    selection = null;
    tool = null;
    openingDuration = 1400;
    refresh = true;
  }

  const { offset, end, clip, take } = entry();
  const opening = clip.chapter?.durationMs ?? 0;
  const position = frame.chapter ? t - offset : opening + frame.sourceMs;
  scrub.max = String(opening + take.provenance.durationMs);
  scrub.value = String(position);
  rail.style.setProperty('--position', `${position / Number(scrub.max) * 100}%`);
  if (refresh) controls();
  sequence.progress((frame.outputMs - offset) / (end - offset));

  element('time').textContent = (t / 1000).toFixed(2);
  element('source').textContent = (frame.sourceMs / 1000).toFixed(2);

  const aligned = frame.chapter ? undefined : anchors(take).find(pin => pin.tMs === frame.sourceMs);
  const label = frame.chapter ? 'Opening card' : aligned?.event ?? (frame.accelerated ? '4×' : '');
  element('current-event').textContent = aligned ? anchorNames[aligned.event] : label;
  const elapsed = time(frame.chapter ? position : frame.sourceMs);
  scrub.setAttribute('aria-valuetext', label ? `${label} · ${elapsed}` : elapsed);
  markPins();

  element<HTMLButtonElement>('add').disabled = frame.sourceMs >= take.provenance.durationMs;
  renderStage();
}

function renderStage() {
  // Pick regions on the full capture, even inside a punch or a dimmed spotlight.
  const { width, height } = entry().take.provenance;
  const view = tool ? {
    ...frame, crop: { x: 0, y: 0, width, height }, spotlight: null, spotlightRects: null, ring: null,
  } : frame;

  renderText(view);
  renderMedia(view.crop);
  renderTargets(view);
}

function stageAction(group: SVGGElement, label: string, action: () => void) {
  group.setAttribute('role', 'button');
  group.setAttribute('aria-label', label);
  group.setAttribute('tabindex', '0');
  // Blur can replace the SVG between mousedown and click. Commit inside the click instead.
  group.onmousedown = event => event.preventDefault();
  group.onclick = action;
  group.onkeydown = event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;

    event.preventDefault();
    action();
  };
}

// The SVG balances the two lines. Mirror its break without storing it in the cut.
function editorText(field: StageField) {
  return editor.value.replaceAll('\n', '').slice(0, input(field).maxLength);
}

function positionEditor(field: StageField, labels: ReturnType<typeof overlayLayout>) {
  const { x, y, size, width, anchor, weight } = labels[field];
  const subtitle = field === 'subtitle';
  const leading = subtitle ? subtitleLeading : 1.2;
  const second = subtitle && labels.second;
  const value = second ? `${labels.subtitle.text}\n${second}` : editorText(field);
  if (editor.value !== value) {
    const caret = editor.value.slice(0, editor.selectionStart).replaceAll('\n', '').length;
    editor.value = value;
    const offset = second && caret > labels.subtitle.text.length ? caret + 1 : caret;
    editor.setSelectionRange(offset, offset);
  }

  editor.maxLength = input(field).maxLength + (second ? 1 : 0);
  editor.style.fontWeight = String(weight);
  editor.style.letterSpacing = field === 'chapter' ? labels.chapter.tracking : '';
  editor.style.textAlign = anchor === 'start' ? 'left' : 'center';
  editor.style.transform = anchor === 'start' ? '' : 'translateX(-50%)';
  editor.style.left = `${x / canvas.width * 100}%`;
  editor.style.top = `${(y - size * leading / 2) / canvas.height * 100}%`;
  editor.style.fontSize = `${size / canvas.width * 100}cqw`;
  editor.style.lineHeight = String(leading);
  editor.style.height = `${leading * (second ? 2 : 1)}em`;
  editor.style.maxWidth = `${width / canvas.width * 100}%`;
  editor.style.width = subtitle ? editor.style.maxWidth : '';
}

function renderText(view: typeof frame) {
  // Keep the label's geometry (including the pill background) while its input is empty.
  if (textDraft) {
    view = { ...view, [frameField(textDraft.field)]: editorText(textDraft.field) || ' ' };
  }

  const labels = overlayLayout(view);
  overlay.innerHTML = renderOverlay(view, labels);
  addOnStage.hidden = !!tool || playing || !!view.chapter || !!view.caption ||
    frame.sourceMs >= entry().take.provenance.durationMs;
  addSubtitle.hidden = !!tool || playing || !view.chapter || !!view.chapterSubtitle;
  if (tool || playing) return;

  const { ink, accent } = palettes[view.tint];
  stage.style.setProperty('--ink', ink);
  stage.style.setProperty('--accent', accent);
  addOnStage.style.height = `${labels.gutter / canvas.height * 100}%`;
  addOnStage.style.fontSize = `${labels.caption.size / canvas.width * 100}cqw`;

  const { x, y, size, anchor } = labels.subtitle;
  addSubtitle.style.left = `${x / canvas.width * 100}%`;
  addSubtitle.style.top = `${y / canvas.height * 100}%`;
  addSubtitle.style.fontSize = `${size * 0.85 / canvas.width * 100}cqw`;
  addSubtitle.style.translate = anchor === 'start' ? '' : '-50%';

  const rows = overlay.querySelectorAll<SVGGElement>('[data-clip-index]');
  for (const row of Array.from(rows)) {
    const index = Number(row.dataset.clipIndex);
    const part = timeline.clips[index];
    expect(part?.clip.chapter, 'Missing outline chapter');
    stageAction(row, `View opening: ${part.clip.chapter.title}`, () => {
      finishText(true);
      jump(part.offset + openingTime(part.clip));
    });
  }

  for (const [name, title] of Object.entries(stageFields)) {
    const field = name as StageField;
    const group = overlay.querySelector<SVGGElement>(`[data-field=${field}]`);
    if (!group || input(field).disabled) continue;

    if (textDraft?.field === field) {
      group.classList.add('editing');
      positionEditor(field, labels);
    } else {
      stageAction(group, `Edit ${title.toLowerCase()} on stage`, () => startText(field));
    }
  }
}

function pause() {
  cancelAnimationFrame(animation);
  playing = false;
  play.setAttribute('aria-label', 'Play');
  if (media instanceof HTMLVideoElement) media.pause();
}

function jump(t: number) {
  pause();
  seek(t);
}

function previewTime(ms: number) {
  // An exact cut boundary belongs to the next card, not the take being trimmed.
  const last = entry().take.provenance.durationMs;
  return ms === last && frame.clipIndex < cut.clips.length - 1 ? ms - 1 : ms;
}

function go(ms: number) {
  const { offset, clip } = entry();
  jump(offset + sourceToOutput(clip, previewTime(ms)));
}

function togglePlayback() {
  editor.blur();
  if (playing) return jump(frame.outputMs);
  if (frame.outputMs >= timeline.durationMs) seek(0);

  setTool(null);
  playing = true;
  renderText(frame);
  play.setAttribute('aria-label', 'Pause');
  const start = performance.now() - frame.outputMs;
  function tick(now: number) {
    const t = Math.max(0, now - start);
    if (t >= timeline.durationMs) return jump(timeline.durationMs);

    seek(t);
    animation = requestAnimationFrame(tick);
  }

  animation = requestAnimationFrame(tick);
}

play.onclick = togglePlayback;

function scrubTo(position: number, snap = 0) {
  const { clip, take, offset } = entry();
  const ms = position - (clip.chapter?.durationMs ?? 0);
  if (ms < 0) return jump(offset + position);

  const nearest = anchors(take).reduce((best, pin) =>
    Math.abs(ms - pin.tMs) < Math.abs(ms - best) ? pin.tMs : best, Infinity);
  go(Math.abs(ms - nearest) <= snap ? nearest : ms);
}

scrub.oninput = () => scrubTo(scrub.valueAsNumber);
rail.onpointerdown = event => {
  if (!event.isPrimary || event.button !== 0 || gesture) return;
  if (event.target instanceof Element && event.target.closest('button')) return;

  event.preventDefault();
  rail.focus({ preventScroll: true });
  rail.setPointerCapture(event.pointerId);
  const { left, width } = rail.getBoundingClientRect();
  const total = Number(scrub.max);
  function move(pointer: PointerEvent) {
    if (pointer.pointerId !== event.pointerId) return;

    const ratio = Math.max(0, Math.min(1, (pointer.clientX - left) / width));
    scrubTo(Math.round(ratio * total), total * 6 / width);
  }

  move(event);
  rail.onpointermove = move;
  rail.onlostpointercapture = () => {
    rail.onpointermove = null;
    rail.onlostpointercapture = null;
  };
};

// Published cuts are immutable. History holds just the manifest and editing context, never media.
function snapshot() {
  return { cut, selection, edge, outputMs: frame.outputMs };
}

type Snapshot = ReturnType<typeof snapshot>;

function historyStatus() {
  undo.disabled = !past.length || !!gesture;
  redo.disabled = !future.length || !!gesture;
  status.textContent = JSON.stringify(cut) === cleanCut ? cleanStatus : 'Unsaved';
}

function remember(before: Snapshot) {
  if (JSON.stringify(before.cut) === JSON.stringify(cut)) return;

  past.push(before);
  if (past.length > 100) past.shift();
  future.length = 0;
}

function publish(next: typeof cut) {
  const before = snapshot();
  cut = next;
  if (!gesture) remember(before);
  historyStatus();
}

function beginGesture() {
  gesture = snapshot();
}

function endGesture() {
  if (!gesture) return;

  const before = gesture;
  gesture = undefined;
  if (cut !== before.cut) remember(before);
  historyStatus();
}

function restore(from: Snapshot[], to: Snapshot[]) {
  if (gesture) return;

  const state = from.pop();
  if (!state) return;

  pause();
  to.push(snapshot());
  tool = null;
  cut = state.cut;
  displayedClip = -1;
  timeline = layout(cut, takes);
  selection = null;
  seek(state.outputMs, true);
  selection = state.selection;
  edge = state.edge;
  inspect();
  renderStage();
  historyStatus();
}

undo.onclick = () => restore(past, future);
redo.onclick = () => restore(future, past);

function applyCut(change: (draft: typeof cut) => void, next: Selection | null) {
  pause();
  const draft = structuredClone(cut);
  try {
    change(draft);
    const parsed = CutManifestSchema.safeParse(draft);
    if (!parsed.success) throw new Error(parsed.error.issues[0]?.message);

    validateCut(parsed.data, takes);
    publish(parsed.data);
    selection = next;
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : 'Invalid edit';
    controls();
    return false;
  }

  timeline = layout(cut, takes);
  return true;
}

function applyEdit(change: (clip: Clip) => void, next: Selection | null) {
  return applyCut(draft => {
    const clip = draft.clips[frame.clipIndex];
    expect(clip, 'Missing edited clip');
    change(clip);
  }, next);
}

function openingTime(clip: Clip) {
  return clip.chapter ? Math.min(250, Math.floor(clip.chapter.durationMs / 2)) : 0;
}

function edit(change: (clip: Clip) => void, next = selection, previewMs?: number) {
  if (!applyEdit(change, next)) return false;

  const { offset, clip } = entry();
  const local = frame.chapter && previewMs === undefined
    ? openingTime(clip)
    : sourceToOutput(clip, previewMs ?? frame.sourceMs);
  seek(offset + local, true);
  return true;
}

function interval(track: Interval[]) {
  const startMs = Math.floor(frame.sourceMs);
  const next = track.find(item => item.startMs > startMs);
  const duration = takeFor(takes, frame.take).provenance.durationMs;

  return { startMs, endMs: Math.min(startMs + 1800, next?.startMs ?? duration) };
}

function setTool(next: typeof tool) {
  editor.blur();
  if (tool === next) return;

  tool = next;
  inspect();
  if (tool && frame.chapter) return go(0);

  renderStage();
}

function formatTargetLabel(target: string, code: Take['code']) {
  const range = parseLineTarget(target);
  if (!range) return target;

  const hasCols = range.startCol !== undefined || range.endCol !== undefined;
  const symbol = !hasCols
    ? code?.symbols.find(s => s.startLine === range.startLine && s.endLine === range.endLine)
    : undefined;
  const start = range.startCol !== undefined ? `L${range.startLine}:${range.startCol}` : `L${range.startLine}`;
  const end = range.endCol !== undefined ? `${range.endLine}:${range.endCol}` : `${range.endLine}`;
  const lines = range.startLine === range.endLine && !hasCols
    ? start
    : range.startLine === range.endLine && range.startCol !== undefined && range.endCol !== undefined
      ? `L${range.startLine}:${range.startCol}–${range.endCol}`
      : `${start}–${end}`;
  return symbol ? `${symbol.name} (${lines})` : lines;
}

function lineTarget(startLine: number, endLine: number, startCol?: number, endCol?: number) {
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

interface CodeCursor {
  line: number;
  col?: number | undefined;
  inText: boolean;
}

function nearestCodeCursor(
  code: NonNullable<Take['code']>,
  take: Take,
  view: typeof frame,
  clientX: number,
  clientY: number,
): CodeCursor | undefined {
  const rect = targets.getBoundingClientRect();
  const canvasX = (clientX - rect.left) / rect.width * canvas.width;
  const canvasY = (clientY - rect.top) / rect.height * canvas.height;
  let best = code.lines[0];
  let bestDist = Infinity;
  for (const entryLine of code.lines) {
    const projected = project({ x: code.x, y: entryLine.y, width: code.width, height: entryLine.height }, take, view);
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
  const originProjected = project({ x: originX, y: best.y, width: code.charWidth, height: best.height }, take, view);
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

function renderBandRects(
  container: HTMLElement,
  code: NonNullable<Take['code']>,
  take: Take,
  view: typeof frame,
  gridRegion: Rect,
  range: LineRangeTarget,
  label: string,
) {
  const boxes = codeRangeBoxes(code, range);
  if (!boxes?.length) {
    container.replaceChildren();
    return;
  }

  container.replaceChildren();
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

function renderInlineCodeHandles(view: typeof frame) {
  targets.replaceChildren();
  if (playing || frame.chapter || textDraft || !selection) return;
  if (selection.track !== 'spotlights' && selection.track !== 'punches') return;

  const { take, clip } = entry();
  const { code } = take;
  if (!code) return;

  const item = clip[selection.track][selection.index];
  if (!item || !('target' in item)) return;
  if (frame.sourceMs < item.startMs || frame.sourceMs >= item.endMs) return;

  const firstLine = code.lines[0];
  const lastLine = code.lines.at(-1);
  if (!firstLine || !lastLine) return;

  const fullBox = codeLinesBox(code, firstLine.line, lastLine.line);
  if (!fullBox) return;

  const activeSelection = selection;
  const gridRegion = project(fullBox, take, view);
  const grid = document.createElement('div');
  grid.className = 'code-grid inline-code-grid';
  place(grid, gridRegion, canvas);

  const range = parseLineTarget(item.target);
  const isWholeLines = !!range && range.startCol === undefined && range.endCol === undefined;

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

  function showLineBand(from: number, to: number) {
    if (!code) return;
    const start = Math.min(from, to);
    const end = Math.max(from, to);
    const box = codeLinesBox(code, start, end);
    if (!box) return;

    const projected = project(box, take, view);
    band.hidden = false;
    band.style.left = '0%';
    band.style.width = '100%';
    band.style.top = `${(projected.y - gridRegion.y) / gridRegion.height * 100}%`;
    band.style.height = `${projected.height / gridRegion.height * 100}%`;
    badge.textContent = formatTargetLabel(lineTarget(start, end), code);
  }

  if (isWholeLines && range) {
    showLineBand(range.startLine, range.endLine);
  } else {
    band.hidden = true;
    if (range) {
      renderBandRects(previewLayer, code, take, view, gridRegion, range, formatTargetLabel(item.target, code));
    }
  }

  let dragMode: 'new-lines' | 'new-text' | 'start' | 'end' | null = null;
  let fixedCursor: CodeCursor = { line: range?.startLine ?? firstLine.line, col: range?.startCol, inText: false };

  function commitLiveTarget(target: string, parsed: LineRangeTarget) {
    const currentItem = entry().clip[activeSelection.track][activeSelection.index];
    if (currentItem && 'target' in currentItem && currentItem.target !== target) {
      applyEdit(draft => {
        const draftItem = selectedItem(draft, activeSelection);
        if ('target' in draftItem) draftItem.target = target;
      }, activeSelection);
      frame = evaluateCutAt(cut, takes, frame.outputMs);
      renderText(frame);
      renderMedia(frame.crop);
      element('detail-value').textContent = formatTargetLabel(target, code);
      input('code-start').value = String(parsed.startLine);
      input('code-end').value = String(parsed.endLine);
    }
  }

  function applyLiveLineRange(from: number, to: number) {
    previewLayer.replaceChildren();
    showLineBand(from, to);
    const target = lineTarget(from, to);
    const parsed = parseLineTarget(target);
    if (parsed) commitLiveTarget(target, parsed);
  }

  function applyLiveTextRange(anchor: CodeCursor, head: CodeCursor) {
    if (!code) return;
    band.hidden = true;
    const target = lineTarget(anchor.line, head.line, anchor.col ?? 1, head.col ?? 1);
    const parsed = parseLineTarget(target);
    if (!parsed) return;

    renderBandRects(previewLayer, code, take, view, gridRegion, parsed, formatTargetLabel(target, code));
    commitLiveTarget(target, parsed);
  }

  function startDrag(mode: 'new' | 'start' | 'end', event: PointerEvent) {
    if (!event.isPrimary || event.button !== 0 || !code) return;

    event.preventDefault();
    event.stopPropagation();
    const hit = nearestCodeCursor(code, take, view, event.clientX, event.clientY);
    if (!hit) return;

    beginGesture();
    grid.setPointerCapture(event.pointerId);
    if (mode === 'start' && range) {
      dragMode = 'start';
      fixedCursor = { line: range.endLine, inText: false };
      applyLiveLineRange(hit.line, fixedCursor.line);
    } else if (mode === 'end' && range) {
      dragMode = 'end';
      fixedCursor = { line: range.startLine, inText: false };
      applyLiveLineRange(fixedCursor.line, hit.line);
    } else if (hit.inText && hit.col !== undefined && !event.shiftKey) {
      dragMode = 'new-text';
      fixedCursor = hit;
      applyLiveTextRange(fixedCursor, hit);
    } else {
      dragMode = 'new-lines';
      fixedCursor = { line: hit.line, inText: false };
      applyLiveLineRange(hit.line, hit.line);
    }
  }

  topHandle.onpointerdown = event => startDrag('start', event);
  bottomHandle.onpointerdown = event => startDrag('end', event);
  grid.onpointerdown = event => startDrag('new', event);

  grid.onpointermove = event => {
    if (!dragMode || !code) return;

    const hit = nearestCodeCursor(code, take, view, event.clientX, event.clientY);
    if (!hit) return;

    if (dragMode === 'new-text') {
      applyLiveTextRange(fixedCursor, { ...hit, col: hit.col ?? 1 });
    } else {
      applyLiveLineRange(fixedCursor.line, hit.line);
    }
  };

  function finishDrag(event: PointerEvent) {
    if (!dragMode) return;

    dragMode = null;
    if (grid.hasPointerCapture(event.pointerId)) grid.releasePointerCapture(event.pointerId);
    endGesture();
    seek(frame.outputMs, true);
  }

  grid.onpointerup = finishDrag;
  grid.onpointercancel = finishDrag;

  targets.append(grid);
}

function renderTargets(view: typeof frame) {
  if (!tool) {
    renderInlineCodeHandles(view);
    return;
  }

  const hint = element('hint');
  const { take, clip } = entry();
  const { bounds, code } = take;
  const current = bounds.findLast(row => row.tMs <= frame.sourceMs);
  hint.textContent = 'No tracked regions here · Scrub to a region or Esc to cancel';
  if (frame.chapter || (!current && !code) || frame.sourceMs >= take.provenance.durationMs) {
    targets.replaceChildren();
    return;
  }

  const track = tool;
  const items = clip[track];
  const index = items.filter(item => item.endMs <= frame.sourceMs).length;
  const item = items[index];
  const replacing = item && item.startMs <= frame.sourceMs;
  const span = replacing ? item : interval(items);

  function commitTarget(target: string) {
    const next = { track, index };
    setTool(null);
    const saved = edit(draft => {
      draft[track].splice(index, replacing ? 1 : 0, { ...span, target });
    }, next);
    if (saved) revealSelection();
  }

  const area = (r: Rect) => r.width * r.height;
  const boxes = current ? Object.entries(current.boxes).sort((a, b) => area(b[1]) - area(a[1])) : [];

  // An inspector field may commit on blur between pointerdown and click, so reuse
  // existing region buttons in place rather than detaching them mid-click.
  const buttons = Array.from(targets.querySelectorAll('button'));
  let count = 0;

  for (const [target] of boxes) {
    const box = boxAt(bounds, target, frame.sourceMs);
    if (!box || !boxAt(bounds, target, span.startMs)) continue;

    const node = buttons[count++] ?? document.createElement('button');
    node.onclick = () => commitTarget(target);
    if (!node.parentElement) targets.append(node);

    node.title = target;
    node.setAttribute('aria-label', target);
    const region = project(box, take, view);
    place(node, region, canvas);
    const topGap = region.y / canvas.height * targets.clientHeight;
    node.classList.toggle('top-region', topGap < 22);
    node.classList.toggle('right-region', region.x > canvas.width / 2);
  }

  for (const extra of buttons.slice(count)) extra.remove();

  // When the take includes Monaco code line geometry, overlay a line-snapping drag surface
  // on the code area so the user can click or drag exact code lines directly on stage.
  targets.querySelector('.code-grid')?.remove();
  if (code) {
    const firstLine = code.lines[0];
    const lastLine = code.lines.at(-1);
    const fullBox = firstLine && lastLine ? codeLinesBox(code, firstLine.line, lastLine.line) : undefined;
    if (fullBox) {
      count++;
      const grid = document.createElement('div');
      grid.className = 'code-grid';
      const gridRegion = project(fullBox, take, view);
      place(grid, gridRegion, canvas);

      const previewLayer = document.createElement('div');
      previewLayer.className = 'code-preview-layer';
      grid.append(previewLayer);

      let anchor: CodeCursor | undefined;
      let head: CodeCursor | undefined;
      let wholeLineMode = false;

      function showSelection(from: CodeCursor, to: CodeCursor, asLines: boolean) {
        if (!code) return;
        const target = !asLines && from.col !== undefined && to.col !== undefined
          ? lineTarget(from.line, to.line, from.col, to.col)
          : lineTarget(from.line, to.line);
        const parsed = parseLineTarget(target);
        if (!parsed) return;

        renderBandRects(previewLayer, code, take, view, gridRegion, parsed, formatTargetLabel(target, code));
      }

      grid.onpointermove = event => {
        const hit = nearestCodeCursor(code, take, view, event.clientX, event.clientY);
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
        const hit = nearestCodeCursor(code, take, view, event.clientX, event.clientY);
        if (!hit) return;

        anchor = hit;
        head = hit;
        wholeLineMode = !hit.inText || hit.col === undefined || event.shiftKey;
        grid.setPointerCapture(event.pointerId);
        showSelection(anchor, head, wholeLineMode);
      };
      grid.onpointerup = event => {
        if (!anchor) return;

        const end = nearestCodeCursor(code, take, view, event.clientX, event.clientY) ?? head ?? anchor;
        const target = !wholeLineMode && anchor.col !== undefined && end.col !== undefined
          ? lineTarget(anchor.line, end.line, anchor.col, end.col)
          : lineTarget(anchor.line, end.line);
        anchor = undefined;
        head = undefined;
        if (grid.hasPointerCapture(event.pointerId)) grid.releasePointerCapture(event.pointerId);
        commitTarget(target);
      };
      grid.onpointercancel = () => {
        anchor = undefined;
        head = undefined;
        previewLayer.replaceChildren();
      };

      targets.append(grid);
    }
  }

  if (count) {
    const label = replacing ? formatTargetLabel(item.target, code) : '';
    const action = replacing ? `Retarget ${trackNames[track]} · ${label}` : `Add ${trackNames[track]}`;
    const verb = code ? 'Drag code lines, click a region,' : 'Click a region';
    hint.textContent = `${action} · ${verb} or Esc to cancel`;
  }
}

function revealSelection(prop: Edge = 'startMs') {
  edge = prop;
  inspect();
  renderStage();
  if (!gesture) element('selection').scrollIntoView({ block: 'nearest' });
}

// Intervals are half-open: preview the last included millisecond, not the next bar.
function edgePreview(prop: Edge, ms: number) {
  return prop === 'endMs' ? ms - 1 : ms;
}

function select(next: Selection, prop: Edge = 'startMs') {
  finishText(true);
  if (!entry().clip[next.track][next.index]) return;

  tool = null;
  selection = next;
  const item = selectedItem(entry().clip, next);
  go(edgePreview(prop, item[prop]));
  revealSelection(prop);
}

function trim(next: Selection, prop: Edge, ms: number) {
  const item = selectedItem(entry().clip, next);
  if (item[prop] === ms) return;

  edge = prop;
  edit(clip => {
    selectedItem(clip, next)[prop] = ms;
  }, next, edgePreview(prop, ms));
}

function accelerate(span: Interval) {
  setTool(null);
  const items = entry().clip.compression;
  const index = items.filter(item => item.endMs <= span.startMs).length;
  const next = { track: 'compression', index } as const;
  const changed = edit(clip => {
    clip.compression.splice(index, 0, { ...span, rate: 4 });
  }, next);
  if (changed) select(next);
}

function markPins() {
  for (const pin of Array.from(rail.querySelectorAll<HTMLElement>('#events button'))) {
    pin.setAttribute('aria-current', String(!frame.chapter && Number(pin.dataset.ms) === frame.sourceMs));
  }
}

function draw() {
  const { clip, take } = entry();
  const opening = clip.chapter?.durationMs ?? 0;
  updateBars = drawTracks(rail, opening, take, {
    go, select, trim, accelerate, beginGesture, endGesture,
    feedback: element('trim-feedback'),
  });
  updateBars(clip);
  markPins();
  highlight();
}

function highlight() {
  for (const bar of Array.from(rail.querySelectorAll<HTMLElement>('.bar'))) {
    const selected = !tool && selection && bar.parentElement?.dataset.track === selection.track &&
      Number(bar.dataset.index) === selection.index;
    bar.setAttribute('aria-pressed', String(!!selected));
  }
}

function anchorControls() {
  if (!selection) return;

  const { clip, take } = entry();
  const item = selectedItem(clip, selection);
  const { min, max } = limits(clip, take, selection);
  const group = element('anchors');
  const label = edge === 'startMs' ? 'Snap start' : 'Snap end';
  group.setAttribute('aria-label', label);
  for (const snap of Array.from(group.querySelectorAll('button'))) {
    const tMs = Number(snap.dataset.ms);
    snap.title = `${label} to ${seconds(tMs)}s`;
    snap.disabled = edge === 'startMs'
      ? tMs < min || tMs >= item.endMs
      : tMs <= item.startMs || tMs > max;
    snap.setAttribute('aria-pressed', String(tMs === item[edge]));
  }
}

function inspect() {
  if (tool) {
    document.body.dataset.tool = tool;
  } else {
    delete document.body.dataset.tool;
  }

  for (const name of ['spotlights', 'punches']) {
    element(name).setAttribute('aria-pressed', String(tool === name));
  }

  element('hint').hidden = !tool;
  highlight();
  const active = tool ? null : selection;
  element('empty').hidden = !!active;
  element('empty').textContent = tool
    ? `${trackNames[tool]} — click a region on the stage.`
    : 'Select a bar to edit it or drag its edges to trim.';
  element('inspector').hidden = !active;
  element('delete').hidden = !active;
  element('item-name').textContent = active ? trackNames[active.track] : 'Inspector';
  element('selection').dataset.track = active?.track ?? '';
  if (!active) return;

  const { clip, take } = entry();
  const item = selectedItem(clip, active);
  input('caption').hidden = !('text' in item);
  if ('text' in item) input('caption').value = item.text;

  element('detail').hidden = 'text' in item;
  const codePicker = element('code-picker');
  if ('target' in item) {
    element('detail-label').textContent = 'Region';
    element('detail-value').textContent = formatTargetLabel(item.target, take.code);
    const hasCode = !!take.code;
    codePicker.hidden = !hasCode;
    if (take.code) {
      const code = take.code;
      const range = parseLineTarget(item.target);
      const startInput = input('code-start');
      const endInput = input('code-end');
      const minLine = code.lines[0]?.line ?? 1;
      const maxLine = code.lines.at(-1)?.line ?? minLine;
      startInput.min = endInput.min = String(minLine);
      startInput.max = endInput.max = String(maxLine);
      startInput.value = range ? String(range.startLine) : '';
      endInput.value = range ? String(range.endLine) : '';

      const symbols = element('code-symbols');
      symbols.replaceChildren();
      for (const sym of code.symbols) {
        const target = lineTarget(sym.startLine, sym.endLine);
        const btn = button(symbols, sym.name, () => {
          if (!selection) return;
          const currentSelection = selection;
          edit(draft => {
            const targetItem = selectedItem(draft, currentSelection);
            if ('target' in targetItem) targetItem.target = target;
          });
        });
        btn.title = `${sym.kind} · L${sym.startLine}–${sym.endLine}`;
        btn.setAttribute('aria-pressed', String(item.target === target));
      }
    }
  } else {
    codePicker.hidden = true;
    if ('rate' in item) {
      element('detail-label').textContent = 'Time saved';
      element('detail-value').textContent = time((item.endMs - item.startMs) * 0.75);
    }
  }

  input('startMs').value = seconds(item.startMs);
  input('endMs').value = seconds(item.endMs);
  anchorControls();
}

function thumbnail() {
  const title = input('chapter').value.trim();
  const show = element<HTMLButtonElement>('show');
  show.disabled = !title;
  input('subtitle').disabled = !title;
  if (title) {
    show.innerHTML = renderOverlay({
      ...frame,
      boundary: entry().clip.boundary,
      chapter: title,
      chapterSubtitle: input('subtitle').value.trim() || null,
      toc: chapterOutline(cut, frame.clipIndex, title),
      chapterOpacity: 1,
    }, undefined, 'thumbnail-wash');
  } else {
    show.textContent = 'No opening';
  }
}

const tints = Array.from(document.querySelectorAll<HTMLButtonElement>('#tint button'));
const presets = Array.from(document.querySelectorAll<HTMLButtonElement>('#presets button'));

function showInset() {
  const value = Number((cut.inset * 100).toFixed(1));
  input('inset').value = String(value);
  element('percent').textContent = `${value}%`;
  element('tint').style.setProperty('--fit', `${value}%`);
  for (const preset of presets) {
    preset.setAttribute('aria-pressed', String(Number(preset.value) === value));
  }
}

function editSequence(change: (clips: Clip[]) => void, active: number, localMs = 0) {
  editor.blur();
  const applied = applyCut(({ clips }) => {
    change(clips);
  }, null);
  if (!applied) return;

  tool = null;
  displayedClip = -1;
  const part = timeline.clips[active];
  expect(part, 'Missing sequence clip');
  seek(part.offset + localMs, true);
}

const sequence = setupSequence(element('clips'), {
  jump(index) {
    const part = timeline.clips[index];
    expect(part, 'Missing take');
    jump(part.offset);
  },
  remove(index) {
    if (cut.clips.length === 1) return;

    const active = frame.clipIndex;
    const next = index < active ? active - 1 : Math.min(active, cut.clips.length - 2);
    const localMs = index === active ? 0 : frame.outputMs - entry().offset;
    editSequence(clips => clips.splice(index, 1), next, localMs);
  },
  reorder(from, to) {
    if (from === to) return;

    editSequence(clips => {
      const [moved] = clips.splice(from, 1);
      expect(moved, 'Missing dragged clip');
      clips.splice(to, 0, moved);
    }, to);
  },
});

const markInCut = setupLibrary(
  element('library'),
  element('library-panel'),
  element('takes'),
  sequence.dragSource,
  (pin, take, edge = cut.clips.length) => {
    takes[pin] = take;
    const index = Math.min(edge, cut.clips.length);
    const clip = initialClip(pin, take, sceneTitle(pin));
    editSequence(clips => clips.splice(index, 0, clip), index, openingTime(clip));
  },
);

function navigation() {
  updateBuilds();
  markInCut(timeline.clips);

  const group = element('anchors');
  group.replaceChildren();
  for (const { event, tMs } of anchors(entry().take)) {
    const snap = button(group, anchorNames[event], () => {
      if (selection) trim(selection, edge, tMs);
    });
    snap.dataset.ms = String(tMs);
    snap.setAttribute('aria-label', event);

    const timestamp = document.createElement('small');
    timestamp.textContent = `${seconds(tMs)}s`;
    snap.append(timestamp);
  }
}

function controls() {
  sequence.render(timeline.clips, frame.clipIndex);
  const { clip, take } = entry();
  const preview = take.provenance.buildTarget === 'internal-preview';
  element('duration').textContent = time(timeline.durationMs);
  element('source-duration').textContent = time(take.provenance.durationMs);

  input('boundary').value = clip.boundary ?? '';
  input('boundary').disabled = preview;
  input('pill').checked = !!clip.boundary;
  input('pill').disabled = preview;
  input('rings').checked = clip.pressRings;
  for (const tile of tints) {
    tile.disabled = preview;
    tile.setAttribute('aria-pressed', String(tile.value === clip.tint));
  }

  showInset();
  input('chapter').value = clip.chapter?.title ?? '';
  input('subtitle').value = clip.chapter?.subtitle ?? '';
  openingDuration = clip.chapter?.durationMs ?? openingDuration;
  input('length').value = String(openingDuration / 1000);
  thumbnail();

  const opening = clip.chapter?.durationMs ?? 0;
  if (displayedClip !== frame.clipIndex || displayedOpening !== opening) {
    displayedClip = frame.clipIndex;
    displayedOpening = opening;
    navigation();
    draw();
  } else {
    updateBars(clip);
  }

  inspect();
}

for (const key of ['spotlights', 'punches'] as const) {
  element(key).onclick = () => {
    pause();
    setTool(tool === key ? null : key);
  };
}

targets.onclick = event => {
  if (event.target === targets) setTool(null);
};

function removeSelection() {
  finishText(true);
  if (!selection || tool) return;

  const { track, index } = selection;
  edit(clip => {
    clip[track].splice(index, 1);
  }, null);
}

document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || event.altKey || gesture || rail.onpointermove) return;

  const { key, target } = event;
  if (key === 'Escape') {
    if (event.repeat) return;
    if (target instanceof HTMLInputElement) target.blur();

    if (tool) {
      setTool(null);
    } else {
      selection = null;
      inspect();
      renderStage();
    }
    return;
  }

  const field = target instanceof HTMLInputElement;
  if (target instanceof HTMLTextAreaElement || (field && ['text', 'number'].includes(target.type))) return;

  if (event.metaKey || event.ctrlKey) {
    if (key.toLowerCase() !== 'z') return;

    event.preventDefault();
    if (event.shiftKey) {
      restore(future, past);
    } else {
      restore(past, future);
    }

    return;
  }

  if (field && target !== scrub) return;
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    event.preventDefault();
    // Keep frame steps and 4× quarter-millisecond boundaries exact across repeated presses.
    const ticksPerMs = fps * 4;
    const delta = (key === 'ArrowLeft' ? -1 : 1) * 1000 / fps;
    const next = Math.round((frame.outputMs + delta) * ticksPerMs) / ticksPerMs;
    jump(Math.max(0, Math.min(timeline.durationMs, next)));
  } else if (key === ' ' && !field) {
    if (target instanceof Element && target.closest('.sequence, #library, #library-panel')) return;

    event.preventDefault();
    if (!event.repeat) togglePlayback();
  } else if ((key === 'Backspace' || key === 'Delete') && selection && !tool) {
    event.preventDefault();
    removeSelection();
  }
});

function captionAtPlayhead() {
  const items = entry().clip.captions;
  const index = items.filter(item => item.endMs <= frame.sourceMs).length;
  const next = { track: 'captions', index } as const;
  const item = items[index];
  const span = !item || item.startMs > frame.sourceMs ? interval(items) : null;

  return { next, span };
}

function startText(field: StageField) {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  if (tool || playing || gesture || input(field).disabled) return;

  const clip = structuredClone(entry().clip);
  textDraft = { field, clip, selection, edge };
  if (field === 'caption') {
    const { next, span } = captionAtPlayhead();
    if (span) {
      clip.captions.splice(next.index, 0, { ...span, text: '' });
    } else {
      // Existing bars stay selected on cancel or undo; a new bar has no prior selection of its own.
      textDraft.selection = next;
      textDraft.edge = 'startMs';
    }

    selection = next;
    updateBars(clip);
    revealSelection();
  }

  editor.value = frame[frameField(field)] ?? '';
  editor.setAttribute('aria-label', `${stageFields[field]} on stage`);
  editor.hidden = false;
  renderText(frame);
  editor.focus({ preventScroll: true });
  editor.select();
}

function finishText(commit: boolean) {
  if (!textDraft) return;

  const draft = textDraft;
  const next = selection;
  textDraft = undefined;
  editor.blur();
  editor.hidden = true;
  selection = draft.selection;
  edge = draft.edge;

  if (commit && editor.value.trim()) {
    const saved = applyEdit(clip => Object.assign(clip, draft.clip), next);
    if (saved && draft.field === 'caption') edge = 'startMs';
  }

  seek(frame.outputMs, true);
}

addOnStage.onclick = () => startText('caption');
addSubtitle.onmousedown = event => event.preventDefault();
addSubtitle.onclick = () => startText('subtitle');
editor.onbeforeinput = event => {
  // Delete a character, not the layout break, at either end of a wrapped line.
  const { selectionStart: caret, selectionEnd, value } = editor;
  if (caret !== selectionEnd || event.isComposing) return;

  if (event.inputType === 'deleteContentBackward' && value[caret - 1] === '\n') {
    editor.setSelectionRange(caret - 1, caret - 1);
  } else if (event.inputType === 'deleteContentForward' && value[caret] === '\n') {
    editor.setSelectionRange(caret + 1, caret + 1);
  }
};
editor.oninput = () => {
  if (!textDraft) return;

  const { field, clip } = textDraft;
  const value = editorText(field);
  input(field).value = value;
  if (field === 'caption' && selection) {
    const caption = clip.captions[selection.index];
    expect(caption, 'Missing stage caption');
    caption.text = value;
    updateBars(clip);
  } else if ((field === 'chapter' || field === 'subtitle') && clip.chapter) {
    clip.chapter[field === 'chapter' ? 'title' : 'subtitle'] = value;
    thumbnail();
  } else if (field === 'boundary') {
    clip.boundary = value;
    thumbnail();
  }

  renderText(frame);
};
editor.onblur = () => finishText(true);
editor.onkeydown = event => {
  if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;

  event.preventDefault();
  finishText(event.key === 'Enter');
};

element('add').onclick = () => {
  setTool(null);
  const { next, span } = captionAtPlayhead();
  if (span) {
    const added = edit(clip => {
      clip.captions.splice(next.index, 0, { ...span, text: 'New caption' });
    }, next);
    if (!added) return;
  }

  select(next);
  input('caption').focus();
  input('caption').select();
};

input('caption').onchange = () => edit(clip => {
  if (!selection) return;

  const item = selectedItem(clip, selection);
  if ('text' in item) item.text = input('caption').value;
});

function commitCodeLines() {
  if (!selection) return;

  const start = Math.round(input('code-start').valueAsNumber);
  const end = Math.round(input('code-end').valueAsNumber);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 1 || end < 1) return;

  const currentSelection = selection;
  const target = lineTarget(start, end);
  edit(clip => {
    const item = selectedItem(clip, currentSelection);
    if ('target' in item) item.target = target;
  });
}

input('code-start').onchange = commitCodeLines;
input('code-end').onchange = commitCodeLines;

element('delete').onclick = removeSelection;

for (const prop of ['startMs', 'endMs'] as const) {
  input(prop).onfocus = () => {
    edge = prop;
    anchorControls();
  };
  input(prop).onchange = () => {
    if (selection) trim(selection, prop, Math.round(input(prop).valueAsNumber * 1000));
  };
}

function setInset(value: number) {
  publish({ ...cut, inset: value / 100 });
  showInset();
  seek(frame.outputMs);
  thumbnail();
}

const inset = input('inset');
inset.oninput = () => {
  if (!gesture) beginGesture();
  setInset(inset.valueAsNumber);
};
inset.onchange = endGesture;
// A range dragged back to its original value releases capture without firing change.
inset.onlostpointercapture = endGesture;
for (const preset of presets) {
  preset.onclick = () => setInset(Number(preset.value));
}

for (const tile of tints) {
  const tint = tile.value as Clip['tint'];
  tile.style.setProperty('--paper', palettes[tint].paper);
  tile.style.setProperty('--chip', palettes[tint].chip);
  tile.style.setProperty('--ink', palettes[tint].ink);
  tile.onclick = () => edit(clip => {
    clip.tint = tint;
  });
}

input('rings').onchange = () => edit(clip => {
  clip.pressRings = input('rings').checked;
});
input('pill').onchange = () => edit(clip => {
  clip.boundary = input('pill').checked ? input('boundary').value || 'Marketplace' : null;
});
input('boundary').onchange = () => edit(clip => {
  clip.boundary = input('boundary').value || null;
});

input('chapter').oninput = input('subtitle').oninput = thumbnail;
input('chapter').onchange = input('subtitle').onchange = input('length').onchange = () => {
  const title = input('chapter').value;
  const subtitle = input('subtitle').value.trim() || undefined;
  const durationMs = Math.round(input('length').valueAsNumber * 1000);
  if (!title && !entry().clip.chapter) {
    if (durationMs >= 34) openingDuration = durationMs;
    input('length').value = String(openingDuration / 1000);
    return;
  }

  edit(clip => {
    clip.chapter = title ? { title, subtitle, durationMs } : undefined;
  });
};
element('show').onclick = () => {
  const { offset, clip } = entry();
  jump(offset + openingTime(clip));
};
new ResizeObserver(draw).observe(rail);

const save = element<HTMLButtonElement>('save');
let syncInFlight = false;

function canReload() {
  return !playing && !gesture && !textDraft && !save.disabled && JSON.stringify(cut) === cleanCut;
}

async function syncFromDisk() {
  if (syncInFlight || !canReload()) return;

  const previousRevision = revision;

  syncInFlight = true;
  try {
    const res = await fetch('/api/project');
    if (!res.ok) return;

    const nextRevision = res.headers.get('etag')?.replace(/^"|"$/g, '') ?? '';
    if (!nextRevision || nextRevision === revision) return;

    const nextProject = StudioProjectSchema.parse(await res.json());
    if (previousRevision !== revision || !canReload()) return;

    Object.assign(takes, nextProject.takes);
    validateCut(nextProject.cut, takes);
    revision = nextRevision;
    cut = nextProject.cut;
    cleanCut = JSON.stringify(cut);
    cleanStatus = 'Reloaded from disk';
    timeline = layout(cut, takes);
    displayedClip = -1;
    tool = null;
    selection = null;
    seek(Math.min(frame.outputMs, timeline.durationMs), true);
    historyStatus();
  } catch {
    // Ignore transient reload errors while polling.
  } finally {
    syncInFlight = false;
  }
}

window.addEventListener('focus', () => { void syncFromDisk(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void syncFromDisk();
});
setInterval(() => {
  if (document.visibilityState === 'visible') void syncFromDisk();
}, 2000);

save.onclick = async () => {
  finishText(true);
  const current = JSON.stringify(cut);
  save.disabled = true;
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (revision) headers['If-Match'] = `"${revision}"`;

    const response = await fetch('/api/cut', {
      method: 'PUT',
      headers,
      body: current,
    });
    if (response.status === 409) {
      status.textContent = 'File changed on disk — reload or Save again to overwrite';
      revision = response.headers.get('etag')?.replace(/^"|"$/g, '') ?? '';
      return;
    }
    if (!response.ok) throw new Error(await response.text());

    revision = response.headers.get('etag')?.replace(/^"|"$/g, '') ?? revision;
    cleanCut = current;
    cleanStatus = 'Saved';
    historyStatus();
  } catch (error) {
    status.textContent = String(error);
  } finally {
    save.disabled = false;
  }
};

seek(0, true);
