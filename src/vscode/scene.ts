import { realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Page } from 'playwright-core';
import { z } from 'zod';
import {
  assertDomProbes,
  baseFixtureSchema,
  loadFixture,
  monacoCodeObserver,
  type CaptureHost,
  type EvidenceRecorder,
  type FixtureSpec,
  type PageCodeObserver,
  type SceneDefinition,
  type SceneRuntimeContext,
  type Selectors,
  type SnapshotCaptureResult,
} from '../capture/index.ts';
import { runSnapshotRecording, runVideoRecording } from '../capture/record.ts';
import { toCodeObserver } from '../capture/web-scene.ts';
import type { BoundFrame, JsonValue } from '../core/index.ts';
import { readCopilotVersion } from './chat.ts';
import {
  defaultStageSettings,
  type StageHandle,
  type StageHandleContext,
} from './stage.ts';
import { workbenchCapture, type StageSession } from './workbench.ts';

export const baseVscodeFixtureSchema = baseFixtureSchema.extend({
  workspace: z.string().min(1),
});

export type BaseVscodeFixture = z.infer<typeof baseVscodeFixtureSchema>;

export const baseChatFixtureSchema = baseVscodeFixtureSchema.extend({
  modelId: z.string().trim().min(1).max(160),
  modelLabel: z.string().trim().min(1).max(160),
});

export type BaseChatFixture = z.infer<typeof baseChatFixtureSchema>;

export interface VscodeScenePreflightContext<F> {
  readonly page: Page;
  readonly session: StageSession;
  readonly handle: StageHandle;
  readonly profile: string;
  readonly fixture: F;
  readonly rehearse: boolean;
  readonly root: string;
  readonly appContentsPath?: string | undefined;
  readonly copilotVersion?: string | undefined;
}

export interface VscodeSceneRunContext<F> extends VscodeScenePreflightContext<F> {
  readonly recorder: EvidenceRecorder;
}

export interface VscodeSceneMetadataContext<F> {
  readonly handle: StageHandle;
  readonly profile: string;
  readonly fixture: F;
  readonly rehearse: boolean;
  readonly root: string;
}

export interface VscodeSceneRunOverrides {
  readonly host?: CaptureHost | undefined;
  readonly stage?: StageHandleContext | undefined;
  readonly session?: StageSession | undefined;
}

export interface VscodeSceneConfig<F = undefined> {
  readonly requireVsix?: boolean | undefined;
  readonly fixture?: FixtureSpec<F> | undefined;
  readonly selectors?: Selectors | undefined;
  readonly dataRegions?: boolean | undefined;
  readonly extraBounds?: ((page: Page) => Promise<BoundFrame['boxes']> | BoundFrame['boxes']) | undefined;
  readonly disabledRegions?: ReadonlySet<string> | undefined;
  readonly codeObserver?: boolean | PageCodeObserver | undefined;
  readonly metadata?: (
    ctx: VscodeSceneMetadataContext<F>,
  ) => Record<string, JsonValue> | Promise<Record<string, JsonValue>>;
  readonly preflight?: (ctx: VscodeScenePreflightContext<F>) => Promise<void>;
  run(ctx: VscodeSceneRunContext<F>): Promise<void>;
}

export type VscodeSceneDefinition = SceneDefinition<VscodeSceneRunOverrides>;

function isStageHandleContext(stage: unknown): stage is StageHandleContext {
  return Boolean(
    stage
    && typeof stage === 'object'
    && (stage as { kind?: unknown }).kind === 'vscode'
    && typeof (stage as { attach?: unknown }).attach === 'function'
    && typeof (stage as { handle?: unknown }).handle === 'object',
  );
}

function hasCustomWindowTitle(settings: Readonly<Record<string, unknown>>): boolean {
  const effective = settings['window.title'] ?? defaultStageSettings['window.title'];
  return effective !== defaultStageSettings['window.title'];
}

function isStatusBarHidden(settings: Readonly<Record<string, unknown>>): boolean {
  return settings['workbench.statusBar.visible'] === false;
}

export function expectedWindowTitle(workspace: string): string {
  return workspace.endsWith('.code-workspace')
    ? `${basename(workspace, '.code-workspace')} (Workspace)`
    : basename(workspace);
}

export function defineVscodeScene<F = undefined>(
  config: VscodeSceneConfig<F>,
): VscodeSceneDefinition {
  return {
    kind: 'vscode',
    async execute(runtime: SceneRuntimeContext, overrides?: VscodeSceneRunOverrides): Promise<string> {
      const stageCtx = overrides?.stage ?? (isStageHandleContext(runtime.stage) ? runtime.stage : undefined);
      if (!stageCtx) {
        throw new Error(
          `Scene "${runtime.sceneId}" requires a VS Code stage profile configured in cut-studio.toml ([stage.vscode.profiles.<name>] and profile = "<name>").`,
        );
      }

      const { handle } = stageCtx;
      const profile = runtime.profile ?? handle.profile;

      if (runtime.cdp !== undefined && runtime.cdp !== handle.cdpUrl) {
        throw new Error(`Wrong stage endpoint (expected ${handle.cdpUrl}, got ${runtime.cdp})`);
      }

      if (config.requireVsix && !handle.vsixSha256) {
        throw new Error(`Scene "${runtime.sceneId}" requires a stage-installed VSIX`);
      }

      const copilotVersion = await readCopilotVersion(handle, stageCtx.appContentsPath);
      const loadedFixture = config.fixture
        ? await loadFixture(config.fixture, runtime.fixturesDir, runtime.fixtureOverride)
        : undefined;
      const fixture = loadedFixture?.data as F;

      if (fixture && typeof fixture === 'object' && 'workspace' in fixture) {
        const workspace = (fixture as { workspace?: unknown }).workspace;
        if (typeof workspace === 'string' && await realpath(workspace) !== handle.workspace) {
          throw new Error('Fixture workspace mismatch');
        }
      }

      const ownedSession = !overrides?.session;
      const session = overrides?.session ?? await stageCtx.attach();
      try {
        const liveWorkbench = !overrides?.host;
        if (liveWorkbench) {
          if (!hasCustomWindowTitle(stageCtx.settings)) {
            if (await session.page.title() !== expectedWindowTitle(handle.workspace)) {
              throw new Error('Unexpected stage workspace');
            }
          }

          if (!isStatusBarHidden(stageCtx.settings)) {
            await session.page.locator('[id="status.notifications"] .codicon-bell-slash').waitFor();
          }
        }

        const sceneCtx: VscodeScenePreflightContext<F> = {
          page: session.page,
          session,
          handle,
          profile,
          fixture,
          rehearse: runtime.rehearse,
          root: runtime.root,
          ...(stageCtx.appContentsPath !== undefined ? { appContentsPath: stageCtx.appContentsPath } : {}),
          ...(copilotVersion !== undefined ? { copilotVersion } : {}),
        };

        const sceneMetadata = config.metadata
          ? await config.metadata({ handle, profile, fixture, rehearse: runtime.rehearse, root: runtime.root })
          : undefined;
        if (sceneMetadata) {
          if (Object.hasOwn(sceneMetadata, 'vscode')) {
            throw new Error('Scene metadata cannot use reserved key "vscode".');
          }
          if (Object.hasOwn(sceneMetadata, 'rehearse')) {
            throw new Error('Scene metadata cannot use reserved key "rehearse".');
          }
        }

        const vscodeMetadata: Record<string, JsonValue> = {
          vscodeVersion: handle.vscodeVersion,
          ...(copilotVersion !== undefined ? { copilotVersion } : {}),
        };

        const metadata: Record<string, JsonValue> = {
          ...(sceneMetadata ?? {}),
          vscode: vscodeMetadata,
          ...(runtime.rehearse ? { rehearse: true } : {}),
        };

        const resolvedCodeObserver = config.codeObserver === false
          ? undefined
          : typeof config.codeObserver === 'function'
            ? toCodeObserver(config.codeObserver, session.page)
            : liveWorkbench
              ? monacoCodeObserver(session.page)
              : undefined;

        return await runVideoRecording(runtime, {
          root: runtime.root,
          scene: runtime.sceneId,
          host: overrides?.host ?? workbenchCapture(session, {
            ...(config.dataRegions !== undefined ? { dataRegions: config.dataRegions } : {}),
            ...(config.extraBounds ? { extraBounds: config.extraBounds } : {}),
            ...(config.disabledRegions ? { disabledRegions: config.disabledRegions } : {}),
          }),
          selectors: config.selectors ?? {},
          async preflight() {
            if (liveWorkbench) {
              await assertDomProbes(session.page, fixture, config.fixture?.requires);
            }

            await config.preflight?.(sceneCtx);
          },
          perform: recorder => config.run({ ...sceneCtx, recorder }),
          provenance: {
            ...(runtime.producer ? {
              producer: {
                name: runtime.producer.name,
                ...(runtime.producer.version !== undefined ? { version: runtime.producer.version } : {}),
              },
            } : {}),
            ...(handle.vsixSha256 ? { build: { scope: stageCtx.buildScope, fingerprint: handle.vsixSha256 } } : {}),
            metadata,
          },
          ...(resolvedCodeObserver ? { codeObserver: resolvedCodeObserver } : {}),
        });
      } finally {
        if (ownedSession) {
          await session.close();
        }
      }
    },
  };
}

export interface VscodeSnapshotContext<F> {
  readonly page: Page;
  readonly session: StageSession;
  readonly handle: StageHandle;
  readonly profile: string;
  readonly fixture: F;
  readonly root: string;
  readonly appContentsPath?: string | undefined;
  readonly copilotVersion?: string | undefined;
}

export interface VscodeSnapshotRunOverrides {
  readonly capture?: (() => Promise<SnapshotCaptureResult>) | undefined;
  readonly stage?: StageHandleContext | undefined;
  readonly session?: StageSession | undefined;
}

export interface VscodeSnapshotConfig<F = undefined> {
  readonly requireVsix?: boolean | undefined;
  readonly durationMs?: number | undefined;
  readonly fixture?: FixtureSpec<F> | undefined;
  readonly selectors?: Selectors | undefined;
  readonly dataRegions?: boolean | undefined;
  readonly extraBounds?: ((page: Page) => Promise<BoundFrame['boxes']> | BoundFrame['boxes']) | undefined;
  readonly disabledRegions?: ReadonlySet<string> | undefined;
  /** Defaults to `monacoCodeObserver` (single or multi-pane); pass `false` to disable or a custom observer. */
  readonly codeObserver?: boolean | PageCodeObserver | undefined;
  /** Optional explicit pane names (ordered left-to-right, top-to-bottom) passed to `monacoCodeObserver`. */
  readonly paneNames?: readonly string[] | undefined;
  readonly metadata?: (ctx: {
    readonly handle: StageHandle;
    readonly profile: string;
    readonly fixture: F;
    readonly root: string;
  }) => Record<string, JsonValue> | Promise<Record<string, JsonValue>>;
  readonly preflight?: (ctx: VscodeSnapshotContext<F>) => Promise<void>;
  readonly prepare?: (ctx: VscodeSnapshotContext<F>) => Promise<void>;
}

export type VscodeSnapshotDefinition = SceneDefinition<VscodeSnapshotRunOverrides>;

export function defineVscodeSnapshot<F = undefined>(
  config: VscodeSnapshotConfig<F>,
): VscodeSnapshotDefinition {
  return {
    kind: 'vscode:snapshot',
    async execute(runtime: SceneRuntimeContext, overrides?: VscodeSnapshotRunOverrides): Promise<string> {
      if (runtime.rehearse) {
        throw new Error(`Snapshot scene "${runtime.sceneId}" does not support --rehearse.`);
      }

      const stageCtx = overrides?.stage ?? (isStageHandleContext(runtime.stage) ? runtime.stage : undefined);
      if (!stageCtx) {
        throw new Error(
          `Scene "${runtime.sceneId}" requires a VS Code stage profile configured in cut-studio.toml ([stage.vscode.profiles.<name>] and profile = "<name>").`,
        );
      }

      const { handle } = stageCtx;
      const profile = runtime.profile ?? handle.profile;

      if (runtime.cdp !== undefined && runtime.cdp !== handle.cdpUrl) {
        throw new Error(`Wrong stage endpoint (expected ${handle.cdpUrl}, got ${runtime.cdp})`);
      }

      if (config.requireVsix && !handle.vsixSha256) {
        throw new Error(`Scene "${runtime.sceneId}" requires a stage-installed VSIX`);
      }

      const copilotVersion = await readCopilotVersion(handle, stageCtx.appContentsPath);
      const loadedFixture = config.fixture
        ? await loadFixture(config.fixture, runtime.fixturesDir, runtime.fixtureOverride)
        : undefined;
      const fixture = loadedFixture?.data as F;

      if (fixture && typeof fixture === 'object' && 'workspace' in fixture) {
        const workspace = (fixture as { workspace?: unknown }).workspace;
        if (typeof workspace === 'string' && await realpath(workspace) !== handle.workspace) {
          throw new Error('Fixture workspace mismatch');
        }
      }

      const ownedSession = !overrides?.session;
      const session = overrides?.session ?? await stageCtx.attach();
      try {
        const liveWorkbench = !overrides?.capture;
        if (liveWorkbench) {
          if (!hasCustomWindowTitle(stageCtx.settings)) {
            if (await session.page.title() !== expectedWindowTitle(handle.workspace)) {
              throw new Error('Unexpected stage workspace');
            }
          }

          if (!isStatusBarHidden(stageCtx.settings)) {
            await session.page.locator('[id="status.notifications"] .codicon-bell-slash').waitFor();
          }
        }

        const sceneCtx: VscodeSnapshotContext<F> = {
          page: session.page,
          session,
          handle,
          profile,
          fixture,
          root: runtime.root,
          ...(stageCtx.appContentsPath !== undefined ? { appContentsPath: stageCtx.appContentsPath } : {}),
          ...(copilotVersion !== undefined ? { copilotVersion } : {}),
        };

        const sceneMetadata = config.metadata
          ? await config.metadata({ handle, profile, fixture, root: runtime.root })
          : undefined;
        if (sceneMetadata && Object.hasOwn(sceneMetadata, 'vscode')) {
          throw new Error('Scene metadata cannot use reserved key "vscode".');
        }

        const vscodeMetadata: Record<string, JsonValue> = {
          vscodeVersion: handle.vscodeVersion,
          ...(copilotVersion !== undefined ? { copilotVersion } : {}),
        };

        const metadata: Record<string, JsonValue> = {
          ...(sceneMetadata ?? {}),
          vscode: vscodeMetadata,
        };

        const resolvedCodeObserver = config.codeObserver === false
          ? undefined
          : typeof config.codeObserver === 'function'
            ? toCodeObserver(config.codeObserver, session.page)
            : liveWorkbench
              ? monacoCodeObserver(session.page, {
                ...(config.paneNames ? { paneNames: config.paneNames } : {}),
              })
              : undefined;

        return await runSnapshotRecording(runtime, {
          root: runtime.root,
          scene: runtime.sceneId,
          page: liveWorkbench ? session.page : undefined,
          ...(overrides?.capture ? { capture: overrides.capture } : {}),
          selectors: config.selectors ?? {},
          dataRegions: config.dataRegions ?? false,
          ...(config.extraBounds ? { extraBounds: config.extraBounds } : {}),
          ...(config.disabledRegions ? { disabledRegions: config.disabledRegions } : {}),
          durationMs: config.durationMs,
          async preflight() {
            if (liveWorkbench) {
              await assertDomProbes(session.page, fixture, config.fixture?.requires);
            }
            await config.preflight?.(sceneCtx);
          },
          prepare: config.prepare ? () => config.prepare!(sceneCtx) : undefined,
          provenance: {
            ...(runtime.producer ? {
              producer: {
                name: runtime.producer.name,
                ...(runtime.producer.version !== undefined ? { version: runtime.producer.version } : {}),
              },
            } : {}),
            ...(handle.vsixSha256 ? { build: { scope: stageCtx.buildScope, fingerprint: handle.vsixSha256 } } : {}),
            metadata,
          },
          ...(resolvedCodeObserver ? { codeObserver: resolvedCodeObserver } : {}),
        });
      } finally {
        if (ownedSession) {
          await session.close();
        }
      }
    },
  };
}
