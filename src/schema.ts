import { z } from 'zod';
import { NameSchema, identifierSchema } from './core/evidence.ts';

export * from './core/evidence.ts';
export * from './core/cut.ts';
export {
  LegacyTakeBoundFrameSchema as TakeBoundFrameSchema,
  LegacyTakeCodeMapSchema as TakeCodeMapSchema,
  LegacyTakeEventSchema as TakeEventSchema,
  LegacyTakeProvenanceSchema as TakeProvenanceSchema,
  parseTakeFiles,
  previewLabel,
  summarizeTakeManifest,
  translateV1Take,
  type LegacyTake,
  type LegacyTakeBoundFrame as TakeBoundFrame,
  type LegacyTakeCodeMap as TakeCodeMap,
  type LegacyTakeEvent as TakeEvent,
  type LegacyTakeProvenance as TakeProvenance,
} from './core/legacy-v1.ts';

/** Legacy scene manifest schema (to be owned by the consuming application adapter in Phase 4). */
export const SceneManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: NameSchema,
  profile: z.enum(['marketplace', 'internal']),
  fixture: identifierSchema,
  driver: identifierSchema,
  requires: z.array(identifierSchema),
  until: identifierSchema,
});

export type SceneManifest = z.infer<typeof SceneManifestSchema>;
