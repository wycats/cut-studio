import { ClipSchema, previewLabel, type Take } from './schema.ts';

export function sceneTitle(pin: string) {
  const scene = pin.split('@')[0] ?? pin;
  return scene.replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()).slice(0, 60).trim();
}

export function initialClip(pin: string, take: Take, title?: string) {
  const preview = take.provenance.buildTarget === 'internal-preview';
  const sample = pin === 'studio@example';

  return ClipSchema.parse({
    take: pin,
    boundary: preview ? previewLabel : sample ? 'Synthetic example' : null,
    tint: preview ? 'preview' : 'dark',
    chapter: title ? { title, durationMs: 1400 } : undefined,
    ...(sample ? {
      captions: [{ startMs: 0, endMs: 2500, text: 'Choose a tracked region to highlight it.' }],
      spotlights: [{ startMs: 3000, endMs: 4700, target: 'review' }],
      compression: [{ startMs: 900, endMs: 2900, rate: 4 }],
    } : {}),
  });
}
