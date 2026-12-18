import {
  resolvePresentation,
  textLimits,
  type Clip,
  type ResolvedClip,
  type ResolvedPresentation,
  type Take,
} from '../core/index.ts';

export const trackNames = {
  captions: 'Caption',
  spotlights: 'Spotlight',
  punches: 'Punch in',
  compression: '4× Latency',
} as const;

export type Track = keyof typeof trackNames;

export const stageFields = {
  caption: 'Caption',
  chapter: 'Opening title',
  subtitle: 'Subtitle',
  boundary: 'Boundary pill',
} as const;

export type StageField = keyof typeof stageFields;

export const fieldMaxLength: Record<StageField, number> = {
  caption: textLimits.caption,
  chapter: textLimits.chapterTitle,
  subtitle: textLimits.chapterSubtitle,
  boundary: textLimits.boundary,
};

export function presentationFor(clip: Clip, take: Take): ResolvedPresentation {
  return resolvePresentation(clip, take);
}

export function isStageFieldEditable(clip: Clip, take: Take, field: StageField): boolean {
  if (field === 'boundary') return presentationFor(clip, take).editable.boundary;
  if (field === 'subtitle') return Boolean(clip.chapter?.title.trim());

  return true;
}

export function buildMismatchWarning(clips: readonly ResolvedClip[]): string {
  const buildsByScope = new Map<string, string>();
  const mixed = clips.some(({ take }) => {
    const build = take.provenance.build;
    if (!build) return false;

    const previous = buildsByScope.get(build.scope);
    buildsByScope.set(build.scope, build.fingerprint);

    return previous !== undefined && previous !== build.fingerprint;
  });

  return mixed ? 'This cut includes multiple builds.' : '';
}
