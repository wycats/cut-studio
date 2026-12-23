import { z } from 'zod';
import { fps, textLimits } from './constants.ts';

export const NameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);
export const TargetSchema = z.string().regex(
  /^(?:[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}|(?:[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}:)?lines:[1-9]\d{0,5}(?::[1-9]\d{0,4})?(?:-[1-9]\d{0,5}(?::[1-9]\d{0,4})?)?)$/,
);
export const TargetValueSchema = z.union([
  TargetSchema,
  z.array(TargetSchema).min(1).max(16),
]);
export type TargetValue = z.infer<typeof TargetValueSchema>;
export const PinSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}@[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);

export const timestampSchema = z.int().nonnegative();
export const durationSchema = z.int().positive();
export const unitSchema = z.number().min(0).max(1);
export const identifierSchema = z.string().trim().min(1).max(160);

export function singleLineSchema(max: number) {
  return z.string().trim().min(1).max(max).regex(/^[^\r\n\x00]+$/);
}

export const PaletteIdSchema = z.enum(['light', 'dark', 'preview']);
export type PaletteId = z.infer<typeof PaletteIdSchema>;

export const RectSchema = z.strictObject({
  x: unitSchema,
  y: unitSchema,
  width: unitSchema.positive(),
  height: unitSchema.positive(),
}).refine(b => b.x + b.width <= 1 && b.y + b.height <= 1, 'Box exceeds capture');

export type Rect = z.infer<typeof RectSchema>;

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string().max(512),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema).max(64),
    z.record(z.string().max(80), JsonValueSchema),
  ]),
);

export const MediaScaleSchema = z.literal([1, 2]);

const mediaDimensions = {
  width: z.int().min(2).max(16384),
  height: z.int().min(2).max(16384),
  scale: MediaScaleSchema,
};

export const VideoMediaSchema = z.strictObject({
  kind: z.literal('video'),
  file: z.literal('capture.mp4'),
  ...mediaDimensions,
  fps: z.literal(fps),
  frameCount: z.int().positive(),
});

export const StillMediaSchema = z.strictObject({
  kind: z.literal('still'),
  file: z.enum(['capture.png', 'capture.svg']),
  ...mediaDimensions,
  durationMs: durationSchema,
});

export const MediaSchema = z.discriminatedUnion('kind', [
  VideoMediaSchema,
  StillMediaSchema,
]);

export type VideoMedia = z.infer<typeof VideoMediaSchema>;
export type StillMedia = z.infer<typeof StillMediaSchema>;
export type Media = z.infer<typeof MediaSchema>;

/** Exact internal clock: 12 ticks/ms = 12,000 ticks/s = 400 ticks per 30 fps frame = 3 ticks per 4× compressed ms. */
export const TICKS_PER_MS = 12;
export const TICKS_PER_FRAME = (1000 * TICKS_PER_MS) / fps; // 400

export function mediaDurationTicks(media: Media): number {
  return media.kind === 'video'
    ? media.frameCount * TICKS_PER_FRAME
    : media.durationMs * TICKS_PER_MS;
}

export function mediaExactDurationMs(media: Media): number {
  return mediaDurationTicks(media) / TICKS_PER_MS;
}

export function mediaDurationMs(media: Media): number {
  return media.kind === 'video'
    ? Math.floor((media.frameCount * 1000) / media.fps)
    : media.durationMs;
}

export function mediaFrameCount(media: Media): number {
  return media.kind === 'video'
    ? media.frameCount
    : Math.ceil((media.durationMs * fps) / 1000);
}

export const ProvenanceSchema = z.strictObject({
  recordedAt: z.iso.datetime().optional(),
  producer: z.strictObject({
    name: identifierSchema,
    version: identifierSchema.optional(),
  }).optional(),
  build: z.strictObject({
    scope: identifierSchema,
    fingerprint: identifierSchema,
  }).optional(),
  metadata: z.record(z.string().max(80), JsonValueSchema)
    .refine(m => Object.keys(m).length <= 32, 'Too many metadata keys')
    .refine(m => JSON.stringify(m).length <= 16_384, 'Metadata exceeds 16 KiB limit')
    .optional(),
});

export type Provenance = z.infer<typeof ProvenanceSchema>;

export const DisclosurePolicySchema = z.strictObject({
  text: singleLineSchema(textLimits.boundary),
  tint: PaletteIdSchema.optional(),
});

export const PacingPolicySchema = z.enum(['advisory', 'strict']);
export type PacingPolicy = z.infer<typeof PacingPolicySchema>;

export const PresentationPolicySchema = z.strictObject({
  disclosure: DisclosurePolicySchema.optional(),
  pacing: PacingPolicySchema.optional(),
});

export type PresentationPolicy = z.infer<typeof PresentationPolicySchema>;

/**
 * Combine an optional stage-profile policy with an optional scene-level policy.
 * Orthogonal fields merge cleanly (for example, a profile sets `disclosure`
 * while a scene adds `pacing: 'strict'`), while attempting to override a field
 * already defined by the profile is rejected.
 */
export function mergePresentationPolicy(
  profilePolicy: PresentationPolicy | undefined,
  scenePolicy: PresentationPolicy | undefined,
  context?: { readonly sceneId: string; readonly profile: string },
): PresentationPolicy | undefined {
  if (!profilePolicy) return scenePolicy;
  if (!scenePolicy) return profilePolicy;

  const sceneLabel = context ? `Scene "${context.sceneId}"` : 'Scene';
  const profileLabel = context ? `stage profile "${context.profile}"` : 'its stage profile';

  if (profilePolicy.disclosure !== undefined && scenePolicy.disclosure !== undefined) {
    throw new Error(
      `${sceneLabel} cannot declare policy.disclosure because ${profileLabel} already defines a mandatory policy.`,
    );
  }

  if (profilePolicy.pacing !== undefined && scenePolicy.pacing !== undefined) {
    throw new Error(
      `${sceneLabel} cannot declare policy.pacing because ${profileLabel} already defines a mandatory policy.`,
    );
  }

  return {
    ...(profilePolicy.disclosure !== undefined
      ? { disclosure: profilePolicy.disclosure }
      : scenePolicy.disclosure !== undefined
        ? { disclosure: scenePolicy.disclosure }
        : {}),
    ...(profilePolicy.pacing !== undefined
      ? { pacing: profilePolicy.pacing }
      : scenePolicy.pacing !== undefined
        ? { pacing: scenePolicy.pacing }
        : {}),
  };
}

export const EvidenceEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('marker'),
    at: timestampSchema,
    name: identifierSchema,
    label: singleLineSchema(textLimits.boundary).optional(),
  }),
  z.strictObject({
    kind: z.literal('press'),
    at: timestampSchema,
    x: unitSchema,
    y: unitSchema,
  }),
  z.strictObject({
    kind: z.literal('wait-start'),
    at: timestampSchema,
    reason: identifierSchema,
  }),
  z.strictObject({
    kind: z.literal('wait-end'),
    at: timestampSchema,
  }),
  z.strictObject({
    kind: z.literal('protect-start'),
    at: timestampSchema,
    reason: identifierSchema,
  }),
  z.strictObject({
    kind: z.literal('protect-end'),
    at: timestampSchema,
  }),
]);

export type EvidenceEvent = z.infer<typeof EvidenceEventSchema>;

export const BoundFrameSchema = z.strictObject({
  tMs: timestampSchema,
  boxes: z.record(NameSchema, RectSchema),
});

export type BoundFrame = z.infer<typeof BoundFrameSchema>;

export const CodeLineSchema = z.strictObject({
  line: z.int().positive(),
  y: unitSchema,
  height: unitSchema.positive(),
  text: z.string().max(400).optional(),
}).refine(l => l.y + l.height <= 1, 'Code line exceeds capture');

export const CodeSymbolSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  kind: z.string().trim().min(1).max(40),
  startLine: z.int().positive(),
  endLine: z.int().positive(),
}).refine(s => s.endLine >= s.startLine, 'Code symbol endLine precedes startLine');

const codeSurfaceFields = {
  file: z.string().trim().min(1).max(260),
  x: unitSchema,
  width: unitSchema.positive(),
  /** Normalized left edge of column 1 in the monospace editor (defaults to `x`). */
  textX: unitSchema.optional(),
  /** Normalized width of one monospace character cell (enables column-accurate text selection). */
  charWidth: unitSchema.positive().optional(),
  lines: z.array(CodeLineSchema).min(1),
  symbols: z.array(CodeSymbolSchema).default([]),
};

export const CodeSurfaceSchema = z.strictObject(codeSurfaceFields)
  .refine(m => m.x + m.width <= 1, 'Code map exceeds capture');

export const SingleCodeMapSchema = z.strictObject({
  mode: z.literal('static').default('static'),
  ...codeSurfaceFields,
}).refine(m => m.x + m.width <= 1, 'Code map exceeds capture');

export const MultiCodeMapSchema = z.strictObject({
  mode: z.literal('multi'),
  panes: z.record(NameSchema, CodeSurfaceSchema).refine(
    panes => Object.keys(panes).length > 0,
    'Expected at least one code pane',
  ),
});

export const CodeMapSchema = z.union([MultiCodeMapSchema, SingleCodeMapSchema]);

export type CodeLine = z.infer<typeof CodeLineSchema>;
export type CodeSymbol = z.infer<typeof CodeSymbolSchema>;
export type CodeSurface = z.infer<typeof CodeSurfaceSchema>;
export type SingleCodeMap = z.infer<typeof SingleCodeMapSchema>;
export type MultiCodeMap = z.infer<typeof MultiCodeMapSchema>;
export type CodeMap = z.infer<typeof CodeMapSchema>;

export const TakeManifestV2Schema = z.strictObject({
  schemaVersion: z.literal(2),
  media: MediaSchema,
  provenance: ProvenanceSchema,
  policy: PresentationPolicySchema.optional(),
});

export type TakeManifestV2 = z.infer<typeof TakeManifestV2Schema>;

function chronological(times: readonly number[], end: number, strict: boolean): boolean {
  let previous = -1;
  for (const t of times) {
    if (t > end || t < previous || (strict && t === previous)) return false;
    previous = t;
  }

  return true;
}

export const TakeSchema = z.strictObject({
  schemaVersion: z.literal(2),
  media: MediaSchema,
  provenance: ProvenanceSchema,
  policy: PresentationPolicySchema.optional(),
  events: z.array(EvidenceEventSchema),
  bounds: z.array(BoundFrameSchema),
  code: CodeMapSchema.optional(),
}).refine(({ media, events, bounds }) => {
  const end = Math.ceil(mediaExactDurationMs(media));
  return chronological(events.map(e => e.at), end, false) &&
    chronological(bounds.map(b => b.tMs), end, true);
}, 'Invalid take timestamps');

export type Take = z.infer<typeof TakeSchema>;
export type Takes = Readonly<Record<string, Take>>;

export const TakeBadgeSchema = z.strictObject({
  id: identifierSchema,
  label: singleLineSchema(textLimits.boundary),
  tone: z.enum(['neutral', 'accent', 'warning']),
});

export type TakeBadge = z.infer<typeof TakeBadgeSchema>;

export const TakeSummarySchema = z.strictObject({
  pin: PinSchema,
  scene: NameSchema,
  media: z.enum(['capture.mp4', 'capture.png', 'capture.svg']),
  durationMs: durationSchema,
  recordedAt: z.iso.datetime(),
  disclosure: DisclosurePolicySchema.optional(),
  badges: z.array(TakeBadgeSchema).default([]),
  build: ProvenanceSchema.shape.build,
});

export type TakeSummary = z.infer<typeof TakeSummarySchema>;

export function badgesForTake(manifest: Pick<TakeManifestV2, 'policy'>): TakeBadge[] {
  if (!manifest.policy?.disclosure) return [];

  return [{
    id: 'disclosure',
    label: manifest.policy.disclosure.text,
    tone: manifest.policy.disclosure.tint === 'preview' ? 'accent' : 'neutral',
  }];
}
