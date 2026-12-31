import type { TakeSummary } from '../../core/index.ts';

const MAX_CONCURRENT_DECODERS = 3;
const posterCache = new Map<string, HTMLCanvasElement>();
const waitingCanvases = new Map<string, Set<HTMLCanvasElement>>();
const decodeQueue: string[] = [];
let activeDecoders = 0;

function releaseVideo(video: HTMLVideoElement): void {
  video.onloadedmetadata = video.onseeked = video.onerror = null;
  video.pause();
  video.removeAttribute('src');
  video.load();
}

function paintCanvas(target: HTMLCanvasElement, source: HTMLCanvasElement): void {
  target.width = source.width;
  target.height = source.height;
  target.getContext('2d')?.drawImage(source, 0, 0, target.width, target.height);
  target.dataset.ready = 'true';
}

function pumpDecodeQueue(): void {
  while (activeDecoders < MAX_CONCURRENT_DECODERS && decodeQueue.length > 0) {
    const src = decodeQueue.shift()!;
    const targets = waitingCanvases.get(src);
    if (!targets) continue;

    for (const canvas of Array.from(targets)) {
      if (!canvas.isConnected) targets.delete(canvas);
    }
    if (targets.size === 0) {
      waitingCanvases.delete(src);
      continue;
    }

    const cached = posterCache.get(src);
    if (cached) {
      for (const canvas of targets) paintCanvas(canvas, cached);
      waitingCanvases.delete(src);
      continue;
    }

    activeDecoders += 1;
    const video = document.createElement('video');
    video.defaultMuted = true;
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    if (/^https?:\/\//i.test(src)) video.crossOrigin = 'anonymous';

    let finished = false;
    const finish = (poster?: HTMLCanvasElement) => {
      if (finished) return;
      finished = true;
      releaseVideo(video);
      activeDecoders -= 1;

      const subscribers = waitingCanvases.get(src);
      waitingCanvases.delete(src);
      if (poster) {
        posterCache.set(src, poster);
        if (subscribers) {
          for (const canvas of subscribers) {
            if (canvas.isConnected) paintCanvas(canvas, poster);
          }
        }
      }
      pumpDecodeQueue();
    };

    const timeout = window.setTimeout(() => finish(), 15000);
    const capture = () => {
      if (!video.videoWidth || !video.videoHeight) {
        window.clearTimeout(timeout);
        finish();
        return;
      }
      const poster = document.createElement('canvas');
      poster.width = Math.min(320, video.videoWidth);
      poster.height = Math.max(1, Math.round(poster.width * (video.videoHeight / video.videoWidth)));
      poster.getContext('2d')?.drawImage(video, 0, 0, poster.width, poster.height);
      window.clearTimeout(timeout);
      finish(poster);
    };

    video.onloadedmetadata = () => {
      if (!Number.isFinite(video.duration) || video.duration <= 0) {
        capture();
        return;
      }
      const targetTime = video.duration * 0.15;
      if (Math.abs(targetTime - video.currentTime) <= 0.001) {
        capture();
      } else {
        video.currentTime = targetTime;
      }
    };
    video.onseeked = capture;
    video.onerror = () => {
      window.clearTimeout(timeout);
      finish();
    };
    video.src = src;
  }
}

function enqueuePoster(src: string, canvas: HTMLCanvasElement): void {
  const cached = posterCache.get(src);
  if (cached) {
    paintCanvas(canvas, cached);
    return;
  }

  let targets = waitingCanvases.get(src);
  if (!targets) {
    targets = new Set();
    waitingCanvases.set(src, targets);
    decodeQueue.push(src);
  }
  targets.add(canvas);
  pumpDecodeQueue();
}

const visibilityCallbacks = new WeakMap<Element, () => void>();
const observer = typeof IntersectionObserver !== 'undefined'
  ? new IntersectionObserver(
    entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer?.unobserve(entry.target);
        const start = visibilityCallbacks.get(entry.target);
        visibilityCallbacks.delete(entry.target);
        start?.();
      }
    },
    { rootMargin: '240px 0px' },
  )
  : null;

function mountSkimBehavior(skim: HTMLElement, src: string): void {
  let activeVideo: HTMLVideoElement | undefined;
  let position: number | undefined;

  function seek(video: HTMLVideoElement) {
    if (video.seeking || !Number.isFinite(video.duration) || position === undefined) return;
    const t = video.duration * position;
    if (Math.abs(t - video.currentTime) > 0.001) video.currentTime = t;
  }

  function ensureVideo(): HTMLVideoElement {
    if (activeVideo && activeVideo.isConnected) return activeVideo;
    const video = document.createElement('video');
    video.className = 'thumbnail skim-video';
    video.draggable = false;
    video.setAttribute('aria-hidden', 'true');
    video.defaultMuted = true;
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    if (/^https?:\/\//i.test(src)) video.crossOrigin = 'anonymous';
    video.onloadedmetadata = () => seek(video);
    video.onseeked = () => seek(video);
    video.src = src;
    const base = skim.querySelector('.thumbnail');
    if (base) base.after(video);
    else skim.prepend(video);
    activeVideo = video;
    return video;
  }

  function teardownVideo() {
    position = undefined;
    skim.style.removeProperty('--skim');
    if (!activeVideo) return;
    const video = activeVideo;
    activeVideo = undefined;
    releaseVideo(video);
    video.remove();
  }

  skim.onpointermove = event => {
    const { left, width } = skim.getBoundingClientRect();
    position = Math.max(0, Math.min(1, (event.clientX - left) / width));
    skim.style.setProperty('--skim', `${position * 100}%`);
    seek(ensureVideo());
  };
  skim.onpointerleave = skim.onpointercancel = teardownVideo;
}

export function createThumbnail(
  pin: string,
  media: TakeSummary['media'],
  skim?: HTMLElement,
  mediaUrl: (pin: string) => string = value => `/media/${value}`,
): HTMLImageElement | HTMLCanvasElement {
  const src = mediaUrl(pin);

  if (media !== 'capture.mp4') {
    const image = new Image();
    image.className = 'thumbnail';
    image.draggable = false;
    image.loading = 'lazy';
    image.decoding = 'async';
    image.setAttribute('aria-hidden', 'true');
    image.alt = '';
    if (/^https?:\/\//i.test(src)) image.crossOrigin = 'anonymous';
    image.src = src;
    return image;
  }

  const canvas = document.createElement('canvas');
  canvas.className = 'thumbnail';
  canvas.setAttribute('aria-hidden', 'true');

  if (posterCache.has(src)) {
    paintCanvas(canvas, posterCache.get(src)!);
  } else if (observer && skim) {
    visibilityCallbacks.set(canvas, () => enqueuePoster(src, canvas));
    observer.observe(canvas);
  } else {
    queueMicrotask(() => {
      if (canvas.isConnected) enqueuePoster(src, canvas);
    });
  }

  if (skim) mountSkimBehavior(skim, src);
  return canvas;
}
