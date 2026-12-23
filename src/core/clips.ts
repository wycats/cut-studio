import { compressionRate } from './constants.ts';
import { ClipSchema } from './cut.ts';
import type { Take } from './evidence.ts';
import { latencyWindows } from './time.ts';

export function sceneTitle(pin: string) {
  const scene = pin.split('@')[0] ?? pin;
  return scene.replace(/[-_]+/g, ' ').replace(/\b\w/g, char => char.toUpperCase()).slice(0, 60).trim();
}

export function initialClip(pin: string, take: Take, title?: string) {
  const disclosure = take.policy?.disclosure;
  const sample = pin === 'studio@example';
  const defaultCompression = latencyWindows(take.events).map(window => ({
    startMs: window.startMs,
    endMs: window.endMs,
    rate: compressionRate,
  }));

  return ClipSchema.parse({
    take: pin,
    boundary: disclosure ? disclosure.text : sample ? 'Synthetic example' : null,
    tint: disclosure?.tint ?? 'dark',
    chapter: title ? { title, durationMs: 1400 } : undefined,
    ...(defaultCompression.length ? { compression: defaultCompression } : {}),
    ...(sample ? {
      captions: [{ startMs: 0, endMs: 2500, text: 'Choose a tracked region to highlight it.' }],
      spotlights: [{ startMs: 3000, endMs: 4700, target: 'review' }],
    } : {}),
  });
}
