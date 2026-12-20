import { z } from 'zod';
import { compressionRate, textLimits } from './constants.ts';
import {
  NameSchema,
  PaletteIdSchema,
  PinSchema,
  TakeSchema,
  TargetValueSchema,
  durationSchema,
  singleLineSchema,
  timestampSchema,
} from './evidence.ts';

const version = z.literal(1);

const interval = { startMs: timestampSchema, endMs: durationSchema };

export interface Interval {
  startMs: number;
  endMs: number;
}

function ordered(spans: Interval[]) {
  let end = 0;
  for (const span of spans) {
    if (span.startMs < end || span.endMs <= span.startMs) return false;
    end = span.endMs;
  }

  return true;
}

function track<T extends z.ZodType<Interval>>(item: T) {
  return z.array(item).refine(ordered, 'Expected ordered, disjoint, positive intervals').default([]);
}

const anchor = z.strictObject({ ...interval, target: TargetValueSchema });

export const ClipSchema = z.strictObject({
  take: PinSchema,
  durationMs: durationSchema.optional(),
  chapter: z.strictObject({
    title: singleLineSchema(textLimits.chapterTitle),
    subtitle: singleLineSchema(textLimits.chapterSubtitle).optional(),
    durationMs: durationSchema.min(34),
  }).optional(),
  boundary: singleLineSchema(textLimits.boundary).nullable().default(null),
  tint: PaletteIdSchema.default('dark'),
  spotlights: track(anchor),
  punches: track(anchor),
  captions: track(z.strictObject({ ...interval, text: singleLineSchema(textLimits.caption) })),
  compression: track(z.strictObject({ ...interval, rate: z.literal(compressionRate) })),
  pressRings: z.boolean().default(true),
});

export type Clip = z.infer<typeof ClipSchema>;

export const CutManifestSchema = z.strictObject({
  schemaVersion: version,
  inset: z.number().min(0.82).max(0.96).default(0.88),
  clips: z.array(ClipSchema).min(1),
});

export type CutManifest = z.infer<typeof CutManifestSchema>;

export const StudioProjectSchema = z.strictObject({
  name: NameSchema,
  cut: CutManifestSchema,
  takes: z.record(PinSchema, TakeSchema),
});

export type StudioProject = z.infer<typeof StudioProjectSchema>;
