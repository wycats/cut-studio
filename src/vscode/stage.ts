import { z } from 'zod';
import { NameSchema } from '../capture/fixtures.ts';
import { InstalledExtensionSchema, type InstalledExtension } from './extensions.ts';
import { loopbackEndpointSchema, type StageSession } from './workbench.ts';

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

export const StageHandleSchema = z.strictObject({
  profile: NameSchema,
  workspace: z.string().min(1),
  pid: z.int().positive(),
  cdpUrl: loopbackEndpointSchema,
  browserPath: z.string().regex(/^\/devtools\/browser\/[\w-]+$/),
  vsixSha256: sha256Schema.nullable(),
  vscodeVersion: z.string().min(1),
  extensions: z.array(InstalledExtensionSchema),
  bundledExtensions: z.array(InstalledExtensionSchema).optional(),
});

export interface StageHandle<P extends string = string> {
  profile: P;
  workspace: string;
  pid: number;
  cdpUrl: string;
  browserPath: string;
  vsixSha256: string | null;
  vscodeVersion: string;
  extensions: InstalledExtension[];
  bundledExtensions?: InstalledExtension[] | undefined;
}

export interface StageHandleContext<P extends string = string> {
  readonly kind: 'vscode';
  readonly handle: StageHandle<P>;
  readonly appContentsPath?: string | undefined;
  readonly buildScope: string;
  readonly settings: Readonly<Record<string, unknown>>;
  attach(): Promise<StageSession>;
}

export const defaultStageSettings: Readonly<Record<string, unknown>> = {
  'workbench.colorTheme': 'Default Dark Modern',
  'workbench.startupEditor': 'none',
  'workbench.tips.enabled': false,
  'git.openRepositoryInParentFolders': 'never',
  'git.autoRepositoryDetection': false,
  'window.commandCenter': true,
  'window.zoomLevel': 0,
  'window.newWindowDimensions': 'default',
  'window.restoreWindows': 'none',
  'extensions.autoCheckUpdates': false,
  'extensions.autoUpdate': false,
  'extensions.ignoreRecommendations': true,
  'update.mode': 'none',
  'update.showReleaseNotes': false,
  'settingsSync.enabled': false,
  'window.title': '${rootName}',
  'telemetry.telemetryLevel': 'off',
};
