import './landing.css';
import {
  canvas,
  compose,
  fps,
  renderOverlay,
  webVtt,
  type Clip,
  type Composition,
  type CutManifest,
  type Rect,
} from '../src/core/index.ts';
import { loadDemoBundle, type DemoBundle } from './demo-data.ts';

type TintMode = 'auto' | Clip['tint'];
type InspectorTab = 'cut' | 'events' | 'vtt';

function getEl<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

function place(node: HTMLElement, rect: Rect, parent: Pick<Rect, 'width' | 'height'>): void {
  Object.assign(node.style, {
    left: `${(rect.x / parent.width) * 100}%`,
    top: `${(rect.y / parent.height) * 100}%`,
    width: `${(rect.width / parent.width) * 100}%`,
    height: `${(rect.height / parent.height) * 100}%`,
  });
}

function fmtSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

const JSON_TOKEN_RE = /("(?:\\.|[^"\\])*")(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}\[\],:]/g;

function highlightJsonLine(line: string): string {
  let out = '';
  let last = 0;
  for (const match of line.matchAll(JSON_TOKEN_RE)) {
    const idx = match.index ?? 0;
    if (idx > last) out += escapeHtml(line.slice(last, idx));
    const token = match[0];
    if (match[1] !== undefined) {
      if (match[2] !== undefined) {
        out += `<span class="cs-tok-key">${escapeHtml(match[1])}</span><span class="cs-tok-punct">${escapeHtml(match[2])}</span>`;
      } else {
        out += `<span class="cs-tok-string">${escapeHtml(match[1])}</span>`;
      }
    } else if (/^[{}\[\],:]$/.test(token)) {
      out += `<span class="cs-tok-punct">${escapeHtml(token)}</span>`;
    } else {
      out += `<span class="cs-tok-number">${escapeHtml(token)}</span>`;
    }
    last = idx + token.length;
  }
  if (last < line.length) out += escapeHtml(line.slice(last));
  return out;
}

const VTT_CUE_RE = /^(\d{2}:\d{2}:\d{2}\.\d{3})(\s*-->\s*)(\d{2}:\d{2}:\d{2}\.\d{3})(.*)$/;

function highlightWebVtt(vtt: string): string {
  return vtt
    .split('\n')
    .map(line => {
      if (line === 'WEBVTT') {
        return '<span class="cs-tok-keyword">WEBVTT</span>';
      }
      const cue = VTT_CUE_RE.exec(line);
      if (cue) {
        return (
          `<span class="cs-tok-time">${escapeHtml(cue[1]!)}</span>` +
          `<span class="cs-tok-punct">${escapeHtml(cue[2]!)}</span>` +
          `<span class="cs-tok-time">${escapeHtml(cue[3]!)}</span>` +
          (cue[4] ? `<span class="cs-tok-muted">${escapeHtml(cue[4])}</span>` : '')
        );
      }
      return escapeHtml(line);
    })
    .join('\n');
}

const bundle: DemoBundle = await loadDemoBundle();

const viewportEl = getEl<HTMLDivElement>('cs-viewport');
const overlayEl = getEl<HTMLDivElement>('cs-overlay');
const playBtn = getEl<HTMLButtonElement>('cs-play');
const stepBackBtn = getEl<HTMLButtonElement>('cs-step-back');
const stepFwdBtn = getEl<HTMLButtonElement>('cs-step-fwd');
const scrubInput = getEl<HTMLInputElement>('cs-scrub');
const outputClockEl = getEl<HTMLElement>('cs-output-clock');
const sourceClockEl = getEl<HTMLElement>('cs-source-clock');
const rateBadgeEl = getEl<HTMLElement>('cs-rate-badge');
const savingsEl = getEl<HTMLElement>('compression-savings');
const inspectorJsonPanelEl = getEl<HTMLElement>('cs-inspector-json-panel');
const inspectorJsonEl = getEl<TypebookJsonElement>('cs-inspector-json');
const inspectorFallbackEl = getEl<HTMLElement>('cs-inspector-fallback');
const inspectorCodeEl = getEl<HTMLElement>('cs-inspector-code');
const inspectorNoteEl = getEl<HTMLElement>('cs-inspector-note');
const cliInstallEl = getEl<HTMLElement>('cli-install');

const toggleCompression = getEl<HTMLInputElement>('toggle-compression');
const toggleSpotlights = getEl<HTMLInputElement>('toggle-spotlights');
const togglePunches = getEl<HTMLInputElement>('toggle-punches');
const toggleCaptions = getEl<HTMLInputElement>('toggle-captions');
const toggleRings = getEl<HTMLInputElement>('toggle-rings');

const clipTabButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-clip-jump]'));
const tintButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-tint]'));
const inspectorTabButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-panel]'));
const evidenceTabBtn = inspectorTabButtons.find(btn => btn.dataset.panel === 'events');

cliInstallEl.addEventListener('click', () => {
  void navigator.clipboard?.writeText('npx cut-studio studio');
  const prev = cliInstallEl.textContent;
  cliInstallEl.textContent = 'Copied: npx cut-studio studio';
  window.setTimeout(() => {
    cliInstallEl.textContent = prev;
  }, 1500);
});

let tintMode: TintMode = 'auto';
let resolvedPageTheme: 'light' | 'dark' = window.typebook?.theme.resolved() ?? 'dark';
let activeInspector: InspectorTab = 'cut';
let playing = false;
let outputMs = 2100; // Start right inside the live video clip after the opening card.
let rafId: number | undefined;
let lastTick = 0;
let media: HTMLImageElement | HTMLVideoElement | undefined;
let lastSvg = '';
let lastInspectorKey = '';

function effectiveTint(): Clip['tint'] {
  if (tintMode !== 'auto') return tintMode;
  return resolvedPageTheme === 'light' ? 'light' : 'dark';
}

function deriveCut(): CutManifest {
  const tint = effectiveTint();
  const base = bundle.defaultCut;
  return {
    schemaVersion: 1,
    inset: base.inset,
    clips: base.clips.map(clip => ({
      ...clip,
      tint,
      pressRings: toggleRings.checked ? clip.pressRings : false,
      captions: toggleCaptions.checked ? clip.captions : [],
      spotlights: toggleSpotlights.checked ? clip.spotlights : [],
      punches: togglePunches.checked ? clip.punches : [],
      compression: toggleCompression.checked ? clip.compression : [],
    })),
  };
}

let composition: Composition = compose(deriveCut(), bundle.takes);

function rebuildComposition(preserveRatio = false) {
  const prevDuration = composition.durationMs || 1;
  const ratio = outputMs / prevDuration;
  const next = compose(deriveCut(), bundle.takes);
  composition.free();
  composition = next;

  const uncompressed = compose(
    {
      ...composition.cut,
      clips: composition.cut.clips.map(clip => ({ ...clip, compression: [] })),
    },
    bundle.takes,
  );
  let savedMs = 0;
  try {
    savedMs = Math.max(0, uncompressed.durationMs - composition.durationMs);
  } finally {
    uncompressed.free();
  }
  savingsEl.textContent = savedMs > 0 ? `−${(savedMs / 1000).toFixed(2)}s` : 'off';

  scrubInput.max = String(Math.round(composition.durationMs));
  outputMs = preserveRatio
    ? Math.max(0, Math.min(composition.durationMs, ratio * composition.durationMs))
    : Math.max(0, Math.min(composition.durationMs, outputMs));
  lastInspectorKey = '';
  render();
}

function renderInspector(frame: ReturnType<Composition['frameAt']>) {
  const activeClip = composition.clips[frame.clipIndex];
  if (!activeClip) return;

  const rawEvents = bundle.rawEventsJsonl[frame.take] ?? '';
  const eventLines = rawEvents.split(/\r?\n/).filter(Boolean);
  const hasTimelineEvents = eventLines.length > 0;

  if (evidenceTabBtn) {
    evidenceTabBtn.textContent = hasTimelineEvents ? 'events.jsonl' : 'bounds & code';
  }

  const key = activeInspector === 'events'
    ? (hasTimelineEvents ? `events:${frame.take}:${Math.floor(frame.sourceMs / 100)}` : `evidence:${frame.take}`)
    : `${activeInspector}:${frame.clipIndex}:${JSON.stringify(composition.cut)}`;
  if (key === lastInspectorKey) return;
  lastInspectorKey = key;

  if (activeInspector === 'cut') {
    inspectorNoteEl.textContent =
      'Flip any toggle on the left — only this declarative CutManifest changes; recorded evidence stays immutable.';
    inspectorJsonPanelEl.hidden = false;
    inspectorCodeEl.hidden = true;
    inspectorJsonEl.label = `${frame.take} · clip ${frame.clipIndex + 1}`;
    inspectorJsonEl.identity = `cut:${frame.clipIndex}`;
    inspectorJsonEl.value = activeClip.clip;
    if (!customElements.get('typebook-json')) {
      inspectorFallbackEl.textContent = JSON.stringify(activeClip.clip, null, 2);
    }
    return;
  }

  if (activeInspector === 'events' && !hasTimelineEvents) {
    const take = activeClip.take;
    const snapshotEvidence = {
      media: take.media,
      bounds: take.bounds[0]?.boxes ?? {},
      ...(take.code ? { code: take.code } : {}),
    };
    inspectorNoteEl.textContent =
      `Immutable ${frame.take} snapshot evidence — recorded regions (bounds.jsonl) and multi-pane line geometry (code.json) that drive every spotlight and punch-in.`;
    inspectorJsonPanelEl.hidden = false;
    inspectorCodeEl.hidden = true;
    inspectorJsonEl.label = `${frame.take} · bounds & code`;
    inspectorJsonEl.identity = `evidence:${frame.take}`;
    inspectorJsonEl.value = snapshotEvidence;
    if (!customElements.get('typebook-json')) {
      inspectorFallbackEl.textContent = JSON.stringify(snapshotEvidence, null, 2);
    }
    return;
  }

  inspectorJsonPanelEl.hidden = true;
  inspectorCodeEl.hidden = false;
  inspectorCodeEl.dataset.mode = activeInspector;

  if (activeInspector === 'vtt') {
    inspectorNoteEl.textContent =
      'Synchronized WebVTT captions generated live from the exact same Composition timeline.';
    const vtt = webVtt(composition).trim();
    inspectorCodeEl.innerHTML = vtt
      ? highlightWebVtt(vtt)
      : '<span class="cs-tok-keyword">WEBVTT</span>\n\n<span class="cs-tok-muted">(Captions disabled)</span>';
    return;
  }

  inspectorNoteEl.textContent =
    `Immutable ${frame.take}/events.jsonl — highlighted row is the latest semantic event at ${fmtSeconds(frame.sourceMs)}.`;
  let activeLine = -1;
  for (let i = 0; i < eventLines.length; i++) {
    try {
      const parsed = JSON.parse(eventLines[i]!) as { at?: number };
      if (typeof parsed.at === 'number' && parsed.at <= frame.sourceMs) activeLine = i;
    } catch {
      // Ignore malformed line.
    }
  }
  inspectorCodeEl.innerHTML = eventLines
    .map((line, idx) =>
      idx === activeLine
        ? `<span class="ev-active">${highlightJsonLine(line)}</span>`
        : highlightJsonLine(line),
    )
    .join('\n');
}

function render() {
  const frame = composition.frameAt(outputMs);
  const resolvedClip = composition.clips[frame.clipIndex];
  if (!resolvedClip) return;

  const take = resolvedClip.take;
  const takeMedia = take.media;

  if (!media || media.dataset.take !== frame.take) {
    if (media instanceof HTMLVideoElement) media.pause();
    media = takeMedia.kind === 'video' ? document.createElement('video') : new Image();
    if (media instanceof HTMLVideoElement) {
      media.muted = true;
      media.playsInline = true;
      media.preload = 'auto';
    }
    media.dataset.take = frame.take;
    const src = bundle.mediaUrls[frame.take]!;
    if (/^https?:\/\//i.test(src)) media.crossOrigin = 'anonymous';
    media.src = src;
    viewportEl.replaceChildren(media);
  }

  place(viewportEl, frame.viewport, canvas);
  place(
    media,
    { x: -frame.crop.x, y: -frame.crop.y, width: takeMedia.width, height: takeMedia.height },
    frame.crop,
  );

  if (media instanceof HTMLVideoElement) {
    const running = playing && !frame.chapter;
    const secs = frame.sourceMs / 1000;
    if (!running || media.paused || Math.abs(media.currentTime - secs) > 0.09) {
      if (media.readyState >= 1) media.currentTime = secs;
    }
    if (media.playbackRate !== frame.rate) media.playbackRate = frame.rate;
    if (running && media.paused) {
      void media.play().catch(() => {});
    } else if (!running && !media.paused) {
      media.pause();
    }
  }

  const nextSvg = renderOverlay(frame);
  if (nextSvg !== lastSvg) {
    lastSvg = nextSvg;
    overlayEl.innerHTML = nextSvg;
  }

  scrubInput.value = String(Math.round(outputMs));
  outputClockEl.textContent = `${fmtSeconds(frame.outputMs)} / ${fmtSeconds(composition.durationMs)}`;
  sourceClockEl.textContent = fmtSeconds(frame.sourceMs);
  rateBadgeEl.textContent = `${frame.rate}×`;
  rateBadgeEl.dataset.rate = String(frame.rate);
  playBtn.textContent = playing ? 'Pause' : 'Play';

  for (const btn of clipTabButtons) {
    btn.setAttribute('aria-selected', String(Number(btn.dataset.clipJump) === frame.clipIndex));
  }

  renderInspector(frame);
}

function tick(now: number) {
  if (!playing) return;
  const delta = Math.min(100, now - lastTick);
  lastTick = now;
  outputMs += delta;
  if (outputMs >= composition.durationMs) {
    outputMs = 0;
  }
  render();
  rafId = window.requestAnimationFrame(tick);
}

function setPlaying(next: boolean) {
  playing = next;
  if (playing) {
    lastTick = performance.now();
    rafId = window.requestAnimationFrame(tick);
  } else {
    if (rafId !== undefined) window.cancelAnimationFrame(rafId);
    rafId = undefined;
    if (media instanceof HTMLVideoElement) media.pause();
  }
  render();
}

function stepFrames(deltaFrames: number) {
  setPlaying(false);
  const next = outputMs + (deltaFrames * 1000) / fps;
  outputMs = Math.max(0, Math.min(composition.durationMs, next));
  render();
}

playBtn.addEventListener('click', () => setPlaying(!playing));
stepBackBtn.addEventListener('click', () => stepFrames(-1));
stepFwdBtn.addEventListener('click', () => stepFrames(1));
scrubInput.addEventListener('input', () => {
  outputMs = Number(scrubInput.value);
  setPlaying(false);
});

for (const btn of clipTabButtons) {
  btn.addEventListener('click', () => {
    const idx = Number(btn.dataset.clipJump);
    const clip = composition.clips[idx];
    if (!clip) return;
    outputMs = clip.offset + (clip.clip.chapter ? clip.clip.chapter.durationMs + 650 : 250);
    render();
  });
}

for (const toggle of [toggleCompression, toggleSpotlights, togglePunches, toggleCaptions, toggleRings]) {
  toggle.addEventListener('change', () => rebuildComposition(false));
}

for (const btn of tintButtons) {
  btn.addEventListener('click', () => {
    tintMode = (btn.dataset.tint as TintMode) ?? 'auto';
    for (const candidate of tintButtons) {
      candidate.setAttribute('aria-pressed', String(candidate === btn));
    }
    rebuildComposition(false);
  });
}

for (const btn of inspectorTabButtons) {
  btn.addEventListener('click', () => {
    activeInspector = (btn.dataset.panel as InspectorTab) ?? 'cut';
    for (const candidate of inspectorTabButtons) {
      candidate.setAttribute('aria-selected', String(candidate === btn));
    }
    lastInspectorKey = '';
    render();
  });
}

document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
  const target = event.target as HTMLElement | null;
  if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) && target !== scrubInput) return;

  if (event.key === ' ') {
    event.preventDefault();
    if (!event.repeat) setPlaying(!playing);
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault();
    stepFrames(-1);
  } else if (event.key === 'ArrowRight') {
    event.preventDefault();
    stepFrames(1);
  }
});

window.typebook?.theme.subscribe(resolved => {
  resolvedPageTheme = resolved;
  if (tintMode === 'auto') rebuildComposition(false);
});

rebuildComposition(false);
