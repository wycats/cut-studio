import { z } from 'zod';
import { fps } from './constants.ts';
import {
  BoundFrameSchema,
  CodeLineSchema,
  CodeMapSchema,
  CodeSymbolSchema,
  EvidenceEventSchema,
  NameSchema,
  RectSchema,
  TakeManifestV2Schema,
  TakeSchema,
  badgesForTake,
  durationSchema,
  identifierSchema,
  mediaDurationMs,
  timestampSchema,
  unitSchema,
  type CodeMap,
  type EvidenceEvent,
  type Take,
  type TakeSummary,
} from './evidence.ts';

/**
 * Read-only compatibility bridge for v1 takes (originating from vscode-vercel).
 * Translates v1 provenance, events, bounds, and code maps into canonical Evidence v2
 * at the storage boundary without rewriting existing takes in place.
 */

const version1 = z.literal(1);

export const previewLabel = 'Internal preview · Not in Marketplace';

export const LegacyTakeProvenanceSchema = z.strictObject({
  schemaVersion: version1,
  buildTarget: z.enum(['marketplace', 'internal-preview']),
  vsixSha256: z.string().regex(/^[a-f0-9]{64}$/),
  vscodeVersion: identifierSchema,
  copilotVersion: identifierSchema,
  modelId: identifierSchema,
  media: z.enum(['capture.mp4', 'capture.png', 'capture.svg']),
  width: z.int().min(2).max(16384),
  height: z.int().min(2).max(16384),
  deviceScaleFactor: z.literal([1, 2]),
  durationMs: durationSchema,
  fps: z.literal(fps),
});

export type LegacyTakeProvenance = z.infer<typeof LegacyTakeProvenanceSchema>;

const legacyEventBase = { schemaVersion: version1, tMs: timestampSchema };

export const LegacyTakeEventSchema = z.discriminatedUnion('event', [
  z.strictObject({
    ...legacyEventBase,
    event: z.enum([
      'prompt-submitted', 'approval-visible', 'approved', 'declined', 'verification-started',
      'verified', 'latency-end', 'failure', 'retry', 'state-change',
    ]),
    meta: z.strictObject({}).default({}),
  }),
  z.strictObject({
    ...legacyEventBase,
    event: z.literal('latency-start'),
    meta: z.strictObject({ kind: z.enum(['model', 'network']) }),
  }),
  z.strictObject({
    ...legacyEventBase,
    event: z.literal('cdp-click'),
    meta: z.strictObject({ x: unitSchema, y: unitSchema }),
  }),
]);

export type LegacyTakeEvent = z.infer<typeof LegacyTakeEventSchema>;

export const LegacyTakeBoundFrameSchema = z.strictObject({
  schemaVersion: version1,
  tMs: timestampSchema,
  boxes: z.record(NameSchema, RectSchema),
});

export type LegacyTakeBoundFrame = z.infer<typeof LegacyTakeBoundFrameSchema>;

export const LegacyTakeCodeMapSchema = z.strictObject({
  schemaVersion: version1,
  file: z.string().trim().min(1).max(260),
  x: unitSchema,
  width: unitSchema.positive(),
  textX: unitSchema.optional(),
  charWidth: unitSchema.positive().optional(),
  lines: z.array(CodeLineSchema).min(1),
  symbols: z.array(CodeSymbolSchema).default([]),
}).refine(m => m.x + m.width <= 1, 'Code map exceeds capture');

export type LegacyTakeCodeMap = z.infer<typeof LegacyTakeCodeMapSchema>;

export const LegacyTakeSchema = z.strictObject({
  provenance: LegacyTakeProvenanceSchema,
  events: z.array(LegacyTakeEventSchema),
  bounds: z.array(LegacyTakeBoundFrameSchema),
  code: LegacyTakeCodeMapSchema.optional(),
});

export type LegacyTake = z.infer<typeof LegacyTakeSchema>;

function translateV1Events(rows: readonly LegacyTakeEvent[]): EvidenceEvent[] {
  const events: EvidenceEvent[] = [];
  for (const row of rows) {
    switch (row.event) {
      case 'cdp-click':
        events.push({ kind: 'press', at: row.tMs, x: row.meta.x, y: row.meta.y });
        break;
      case 'latency-start':
        events.push({ kind: 'wait-start', at: row.tMs, reason: row.meta.kind });
        break;
      case 'latency-end':
        events.push({ kind: 'wait-end', at: row.tMs });
        break;
      case 'prompt-submitted':
        events.push({ kind: 'marker', at: row.tMs, name: 'prompt-submitted', label: 'Prompt' });
        break;
      case 'approval-visible':
        events.push(
          { kind: 'marker', at: row.tMs, name: 'approval-visible', label: 'Approval' },
          { kind: 'protect-start', at: row.tMs, reason: 'approval' },
        );
        break;
      case 'approved':
        events.push(
          { kind: 'marker', at: row.tMs, name: 'approved' },
          { kind: 'protect-start', at: row.tMs, reason: 'approval' },
        );
        break;
      case 'verification-started':
        events.push(
          { kind: 'marker', at: row.tMs, name: 'verification-started' },
          { kind: 'protect-start', at: row.tMs, reason: 'verification' },
        );
        break;
      case 'verified':
        events.push(
          { kind: 'protect-end', at: row.tMs },
          { kind: 'marker', at: row.tMs, name: 'verified', label: 'Verified' },
        );
        break;
      default:
        events.push({ kind: 'marker', at: row.tMs, name: row.event });
        break;
    }
  }

  return events;
}

function translateV1Code(code: LegacyTakeCodeMap | undefined): CodeMap | undefined {
  if (!code) return undefined;

  const { schemaVersion: _, ...rest } = code;
  return CodeMapSchema.parse({ mode: 'static', ...rest });
}

export function translateV1Take(v1: LegacyTake, recordedAt?: string): Take {
  const { provenance: p } = v1;
  const media = p.media === 'capture.mp4'
    ? {
        kind: 'video' as const,
        file: 'capture.mp4' as const,
        width: p.width,
        height: p.height,
        scale: p.deviceScaleFactor,
        fps: p.fps,
        frameCount: Math.max(1, Math.round((p.durationMs * p.fps) / 1000)),
      }
    : {
        kind: 'still' as const,
        file: p.media,
        width: p.width,
        height: p.height,
        scale: p.deviceScaleFactor,
        durationMs: p.durationMs,
      };

  const isPlaceholderDigest = /^0{64}$/.test(p.vsixSha256);
  const provenance = {
    ...(recordedAt ? { recordedAt } : {}),
    producer: { name: 'vscode-vercel' },
    ...(!isPlaceholderDigest
      ? { build: { scope: p.buildTarget, fingerprint: p.vsixSha256 } }
      : {}),
    metadata: {
      'vscode-vercel': {
        buildTarget: p.buildTarget,
        vscodeVersion: p.vscodeVersion,
        copilotVersion: p.copilotVersion,
        modelId: p.modelId,
      },
    },
  };

  const policy = p.buildTarget === 'internal-preview'
    ? { disclosure: { text: previewLabel, tint: 'preview' as const } }
    : undefined;

  const code = translateV1Code(v1.code);
  return TakeSchema.parse({
    schemaVersion: 2,
    media,
    provenance,
    ...(policy ? { policy } : {}),
    events: translateV1Events(v1.events),
    bounds: v1.bounds.map(({ tMs, boxes }) => ({ tMs, boxes })),
    ...(code ? { code } : {}),
  });
}

export function parseTakeFiles(input: {
  manifest: unknown;
  events: unknown[];
  bounds: unknown[];
  code?: unknown;
  recordedAt?: string;
}): Take {
  const version = typeof input.manifest === 'object' && input.manifest !== null && 'schemaVersion' in input.manifest
    ? (input.manifest as { schemaVersion?: unknown }).schemaVersion
    : undefined;

  if (version === 2) {
    const manifest = TakeManifestV2Schema.parse(input.manifest);
    const events = input.events.map(row => EvidenceEventSchema.parse(row));
    const bounds = input.bounds.map(row => BoundFrameSchema.parse(row));
    const code = input.code !== undefined ? CodeMapSchema.parse(input.code) : undefined;
    return TakeSchema.parse({
      ...manifest,
      events,
      bounds,
      ...(code ? { code } : {}),
    });
  }

  const v1 = LegacyTakeSchema.parse({
    provenance: input.manifest,
    events: input.events,
    bounds: input.bounds,
    ...(input.code !== undefined ? { code: input.code } : {}),
  });

  return translateV1Take(v1, input.recordedAt);
}

export function summarizeTakeManifest(
  rawManifest: unknown,
  pin: string,
  scene: string,
  fallbackRecordedAt: string,
): TakeSummary {
  const version = typeof rawManifest === 'object' && rawManifest !== null && 'schemaVersion' in rawManifest
    ? (rawManifest as { schemaVersion?: unknown }).schemaVersion
    : undefined;

  if (version === 2) {
    const manifest = TakeManifestV2Schema.parse(rawManifest);
    return {
      pin,
      scene,
      media: manifest.media.file,
      durationMs: mediaDurationMs(manifest.media),
      recordedAt: manifest.provenance.recordedAt ?? fallbackRecordedAt,
      ...(manifest.policy?.disclosure ? { disclosure: manifest.policy.disclosure } : {}),
      badges: badgesForTake(manifest),
      ...(manifest.provenance.build ? { build: manifest.provenance.build } : {}),
    };
  }

  const p = LegacyTakeProvenanceSchema.parse(rawManifest);
  const disclosure = p.buildTarget === 'internal-preview'
    ? { text: previewLabel, tint: 'preview' as const }
    : undefined;
  const isPlaceholderDigest = /^0{64}$/.test(p.vsixSha256);

  return {
    pin,
    scene,
    media: p.media,
    durationMs: p.durationMs,
    recordedAt: fallbackRecordedAt,
    ...(disclosure ? { disclosure } : {}),
    badges: badgesForTake(disclosure ? { policy: { disclosure } } : {}),
    ...(!isPlaceholderDigest ? { build: { scope: p.buildTarget, fingerprint: p.vsixSha256 } } : {}),
  };
}
