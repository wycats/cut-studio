import type { TakeSummary } from '../../core/index.ts';

export function createThumbnail(
  pin: string,
  media: TakeSummary['media'],
  skim?: HTMLElement,
  mediaUrl: (pin: string) => string = value => `/media/${value}`,
): HTMLImageElement | HTMLVideoElement {
  const frame = media === 'capture.mp4' ? document.createElement('video') : new Image();
  frame.className = 'thumbnail';
  frame.draggable = false;
  frame.setAttribute('aria-hidden', 'true');

  if (frame instanceof HTMLVideoElement) {
    frame.defaultMuted = true;
    frame.muted = true;
    frame.playsInline = true;
    frame.preload = 'metadata';
    let position: number | undefined;
    let decoded: HTMLCanvasElement | undefined;

    // Keep just the latest pointer position while the decoder finishes a seek.
    function seek(video: HTMLVideoElement) {
      if (video.seeking || !Number.isFinite(video.duration)) return;

      const t = video.duration * (position ?? 0.15);
      if (Math.abs(t - video.currentTime) > 0.001) video.currentTime = t;
    }

    // For static sequence thumbnails (no hover skimming), draw the poster frame
    // onto a canvas and release the <video> stream so idle thumbnails never hold
    // open HTTP/1.1 range sockets against the origin connection limit.
    function releaseStaticThumbnail(video: HTMLVideoElement) {
      if (skim || decoded || !video.videoWidth || !video.videoHeight || !video.parentNode) return;

      const canvas = document.createElement('canvas');
      canvas.className = 'thumbnail';
      canvas.setAttribute('aria-hidden', 'true');
      canvas.width = Math.min(320, video.videoWidth);
      canvas.height = Math.max(1, Math.round(canvas.width * (video.videoHeight / video.videoWidth)));
      canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
      decoded = canvas;
      video.replaceWith(canvas);
      video.removeAttribute('src');
      video.load();
    }

    frame.onloadedmetadata = () => seek(frame);
    frame.onseeked = () => {
      if (!skim) {
        releaseStaticThumbnail(frame);
        return;
      }

      seek(frame);
    };
    if (skim) {
      skim.onpointermove = event => {
        const { left, width } = skim.getBoundingClientRect();
        position = Math.max(0, Math.min(1, (event.clientX - left) / width));
        skim.style.setProperty('--skim', `${position * 100}%`);
        seek(frame);
      };
      skim.onpointerleave = skim.onpointercancel = () => {
        position = undefined;
        skim.style.removeProperty('--skim');
        seek(frame);
      };
    }
  } else {
    frame.alt = '';
  }

  const src = mediaUrl(pin);
  if (/^https?:\/\//i.test(src)) frame.crossOrigin = 'anonymous';
  frame.src = src;
  return frame;
}
