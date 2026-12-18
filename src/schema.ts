import { z } from 'zod';
import { textLimits } from './core/constants.ts';

const version = z.literal(1);
export const NameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);
export const TargetSchema = z.string().regex(
  /^(?:[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}|lines:[1-9]\d{0,5}(?::[1-9]\d{0,4})?(?:-[1-9]\d{0,5}(?::[1-9]\d{0,4})?)?)$/,
);
export const PinSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}@[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);
const timestamp = z.int().nonnegative();
const duration = z.int().positive();
const unit = z.number().min(0).max(1);
const identifier = z.string().trim().min(1).max(160);

export const SceneManifestSchema = z.strictObject({
  schemaVersion: version,
  id: NameSchema,
  profile: z.enum(['marketplace', 'internal']),
  fixture: identifier,
  driver: identifier,
  requires: z.array(identifier),
  until: identifier,
});

export type SceneManifest = z.infer<typeof SceneManifestSchema>;

export const TakeProvenanceSchema = z.strictObject({
  schemaVersion: version,
  buildTarget: z.enum(['marketplace', 'internal-preview']),
  vsixSha256: z.string().regex(/^[a-f0-9]{64}$/),
  vscodeVersion: identifier,
  copilotVersion: identifier,
  modelId: identifier,
  media: z.enum(['capture.mp4', 'capture.png', 'capture.svg']),
  width: z.int().min(2).max(16384),
  height: z.int().min(2).max(16384),
  deviceScaleFactor: z.literal([1, 2]),
  durationMs: duration,
  fps: z.literal(30),
});

export type TakeProvenance = z.infer<typeof TakeProvenanceSchema>;

export const TakeSummarySchema = TakeProvenanceSchema.pick({
  media: true,
  durationMs: true,
  buildTarget: true,
}).extend({
  pin: PinSchema,
  scene: NameSchema,
  recordedAt: z.iso.datetime(),
});

export type TakeSummary = z.infer<typeof TakeSummarySchema>;

const event = { schemaVersion: version, tMs: timestamp };

export const TakeEventSchema = z.discriminatedUnion('event', [
  z.strictObject({
    ...event,
    event: z.enum([
      'prompt-submitted', 'approval-visible', 'approved', 'declined', 'verification-started',
      'verified', 'latency-end', 'failure', 'retry', 'state-change',
    ]),
    meta: z.strictObject({}).default({}),
  }),
  z.strictObject({
    ...event,
    event: z.literal('latency-start'),
    meta: z.strictObject({ kind: z.enum(['model', 'network']) }),
  }),
  z.strictObject({
    ...event,
    event: z.literal('cdp-click'),
    meta: z.strictObject({ x: unit, y: unit }),
  }),
]);

export type TakeEvent = z.infer<typeof TakeEventSchema>;

const box = z.strictObject({
  x: unit,
  y: unit,
  width: unit.positive(),
  height: unit.positive(),
}).refine(b => b.x + b.width <= 1 && b.y + b.height <= 1, 'Box exceeds capture');

export type Rect = z.infer<typeof box>;

export const TakeBoundFrameSchema = z.strictObject({
  schemaVersion: version,
  tMs: timestamp,
  boxes: z.record(NameSchema, box),
});

export type TakeBoundFrame = z.infer<typeof TakeBoundFrameSchema>;

function chronological(rows: { tMs: number }[], end: number, strict: boolean) {
  let previous = -1;
  for (const row of rows) {
    if (row.tMs > end || row.tMs < previous || (strict && row.tMs === previous)) return false;

    previous = row.tMs;
  }

  return true;
}

export const CodeLineSchema = z.strictObject({
  line: z.int().positive(),
  y: unit,
  height: unit.positive(),
  text: z.string().max(400).optional(),
}).refine(l => l.y + l.height <= 1, 'Code line exceeds capture');

export const CodeSymbolSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  kind: z.string().trim().min(1).max(40),
  startLine: z.int().positive(),
  endLine: z.int().positive(),
}).refine(s => s.endLine >= s.startLine, 'Code symbol endLine precedes startLine');

export const TakeCodeMapSchema = z.strictObject({
  schemaVersion: version,
  file: z.string().trim().min(1).max(260),
  x: unit,
  width: unit.positive(),
  /** Normalized left edge of column 1 in the monospace editor (defaults to `x`). */
  textX: unit.optional(),
  /** Normalized width of one monospace character cell (enables column-accurate text selection). */
  charWidth: unit.positive().optional(),
  lines: z.array(CodeLineSchema).min(1),
  symbols: z.array(CodeSymbolSchema).default([]),
}).refine(m => m.x + m.width <= 1, 'Code map exceeds capture');

export type CodeLine = z.infer<typeof CodeLineSchema>;
export type CodeSymbol = z.infer<typeof CodeSymbolSchema>;
export type TakeCodeMap = z.infer<typeof TakeCodeMapSchema>;

export const TakeSchema = z.strictObject({
  provenance: TakeProvenanceSchema,
  events: z.array(TakeEventSchema),
  bounds: z.array(TakeBoundFrameSchema),
  code: TakeCodeMapSchema.optional(),
}).refine(({ provenance, events, bounds }) =>
  chronological(events, provenance.durationMs, false) &&
  chronological(bounds, provenance.durationMs, true), 'Invalid take timestamps');

export type Take = z.infer<typeof TakeSchema>;
export type Takes = Readonly<Record<string, Take>>;

function line(max: number) {
  return z.string().trim().min(1).max(max).regex(/^[^\r\n\x00]+$/);
}

const interval = { startMs: timestamp, endMs: duration };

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

const anchor = z.strictObject({ ...interval, target: TargetSchema });
export const previewLabel = 'Internal preview · Not in Marketplace';

export const ClipSchema = z.strictObject({
  take: PinSchema,
  chapter: z.strictObject({
    title: line(textLimits.chapterTitle),
    subtitle: line(textLimits.chapterSubtitle).optional(),
    durationMs: duration.min(34),
  }).optional(),
  boundary: line(textLimits.boundary).nullable().default(null),
  tint: z.enum(['light', 'dark', 'preview']).default('dark'),
  spotlights: track(anchor),
  punches: track(anchor),
  captions: track(z.strictObject({ ...interval, text: line(textLimits.caption) })),
  compression: track(z.strictObject({ ...interval, rate: z.literal(4) })),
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
