import { realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright-core';
import { z } from 'zod';
import {
  assertDomProbes,
  baseFixtureSchema,
  loadFixture,
  monacoCodeObserver,
  recordSnapshot,
  recordTake,
  toCodeObserver,
  trustedClick,
  type CaptureHost,
  type Encoder,
  type EvidenceRecorder,
  type FixtureSpec,
  type PageCodeObserver,
  type Selectors,
  type SnapshotCaptureResult,
} from '../capture/index.ts';
import type { BoundFrame, JsonValue, PresentationPolicy } from '../core/index.ts';
import type { SceneDefinition, SceneRuntimeContext } from '../node/config.ts';
import {
  createChatWorkbench,
  mergeChatSelectors,
  readCopilotVersion,
  type ChatSceneOptions,
  type ChatWorkbench,
} from './chat.ts';
import {
  defaultStageSettings,
  type DemoStage,
  type StageHandle,
  type StageHost,
  type VscodeStageDefinition,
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

export interface VscodeScenePreflightContext<P extends string, F, Chat> {
  readonly page: Page;
  readonly session: StageSession;
  readonly handle: StageHandle<P>;
  readonly fixture: F;
  readonly chat: Chat;
  readonly rehearse: boolean;
  readonly root: string;
  readonly appContentsPath?: string | undefined;
  readonly copilotVersion?: string | undefined;
}

export interface VscodeSceneRunContext<P extends string, F, Chat>
  extends VscodeScenePreflightContext<P, F, Chat> {
  readonly recorder: EvidenceRecorder;
}

export interface VscodeSceneMetadataContext<P extends string, F> {
  readonly handle: StageHandle<P>;
  readonly fixture: F;
  readonly rehearse: boolean;
  readonly root: string;
}

export interface VscodeSceneRunOverrides<P extends string = string> {
  readonly host?: CaptureHost | undefined;
  readonly encoder?: Encoder | undefined;
  readonly stageHost?: StageHost<any> | undefined;
  readonly stageRoot?: string | undefined;
  readonly stage?: Pick<DemoStage<P>, 'status' | 'attach'> | undefined;
  readonly session?: StageSession | undefined;
}

export interface VscodeSceneConfig<
  P extends string = string,
  F = undefined,
  C extends boolean | ChatSceneOptions | undefined = false,
> {
  readonly profile: P;
  readonly requireVsix?: boolean | undefined;
  readonly chat?: C;
  readonly supportsRehearse?: boolean | undefined;
  readonly fixture?: FixtureSpec<F> | undefined;
  readonly selectors?: Selectors | undefined;
  readonly dataRegions?: boolean | undefined;
  readonly extraBounds?: ((page: Page) => Promise<BoundFrame['boxes']> | BoundFrame['boxes']) | undefined;
  readonly disabledRegions?: ReadonlySet<string> | undefined;
  readonly policy?: PresentationPolicy | undefined;
  readonly codeObserver?: boolean | PageCodeObserver | undefined;
  readonly metadata?: (
    ctx: VscodeSceneMetadataContext<P, F>,
  ) => Record<string, JsonValue> | Promise<Record<string, JsonValue>>;
  readonly preflight?: (
    ctx: VscodeScenePreflightContext<P, F, C extends true | ChatSceneOptions ? ChatWorkbench : undefined>,
  ) => Promise<void>;
  run(
    ctx: VscodeSceneRunContext<P, F, C extends true | ChatSceneOptions ? ChatWorkbench : undefined>,
  ): Promise<void>;
}

export type VscodeSceneDefinition<P extends string = string> = SceneDefinition<
  P,
  VscodeSceneRunOverrides<P>
>;

function isVscodeStageDefinition(stage: unknown): stage is VscodeStageDefinition<string> {
  return Boolean(stage && typeof stage === 'object' && (stage as { kind?: unknown }).kind === 'vscode');
}

function hasCustomWindowTitle(
  stageDef: VscodeStageDefinition<string>,
  profile: string,
): boolean {
  const globalTitle = stageDef.settings?.['window.title'];
  const profileTitle = stageDef.profiles[profile]?.settings?.['window.title'];
  const effective = profileTitle ?? globalTitle ?? defaultStageSettings['window.title'];
  return effective !== defaultStageSettings['window.title'];
}

function isStatusBarHidden(
  stageDef: VscodeStageDefinition<string>,
  profile: string,
): boolean {
  const globalVisible = stageDef.settings?.['workbench.statusBar.visible'];
  const profileVisible = stageDef.profiles[profile]?.settings?.['workbench.statusBar.visible'];
  return (profileVisible ?? globalVisible) === false;
}

export function expectedWindowTitle(workspace: string): string {
  return workspace.endsWith('.code-workspace')
    ? `${basename(workspace, '.code-workspace')} (Workspace)`
    : basename(workspace);
}

export function defineVscodeScene<
  const P extends string,
  F = undefined,
  const C extends boolean | ChatSceneOptions | undefined = false,
>(
  config: VscodeSceneConfig<P, F, C>,
): VscodeSceneDefinition<P> {
  return {
    kind: 'vscode',
    profile: config.profile,
    supportsRehearse: config.supportsRehearse,
    fixtureName: config.fixture?.name,
    policy: config.policy,
    async execute(runtime: SceneRuntimeContext, overrides?: VscodeSceneRunOverrides<P>): Promise<string> {
      if (runtime.rehearse && !config.supportsRehearse) {
        throw new Error(`Scene "${runtime.sceneId}" does not support --rehearse.`);
      }

      if (!isVscodeStageDefinition(runtime.stage)) {
        throw new Error(`Scene "${runtime.sceneId}" requires a VS Code stage configured via defineVscodeStage.`);
      }

      const stageDef = runtime.stage as unknown as VscodeStageDefinition<P>;
      const profileConfig = stageDef.profiles[config.profile];
      if (!profileConfig) {
        throw new Error(`Unknown stage profile "${config.profile}" for scene "${runtime.sceneId}".`);
      }

      if (profileConfig.policy && config.policy) {
        throw new Error(
          `Scene "${runtime.sceneId}" cannot declare policy because stage profile "${config.profile}" already defines a mandatory policy.`,
        );
      }

      const stage = overrides?.stage ?? stageDef.create({
        configDir: runtime.configDir,
        storageRoot: overrides?.stageRoot,
        host: overrides?.stageHost,
      });

      const handle = await stage.status(config.profile);
      if (!handle) {
        throw new Error(`Open the "${config.profile}" stage first`);
      }

      if (runtime.cdp !== undefined && runtime.cdp !== handle.cdpUrl) {
        throw new Error(`Wrong stage endpoint (expected ${handle.cdpUrl}, got ${runtime.cdp})`);
      }

      if (config.requireVsix && !handle.vsixSha256) {
        throw new Error(`Scene "${runtime.sceneId}" requires a stage-installed VSIX`);
      }

      const chatEnabled = Boolean(config.chat);
      const chatOptions: ChatSceneOptions | undefined = typeof config.chat === 'object' ? config.chat : undefined;
      const copilotVersion = await readCopilotVersion(handle, stageDef.appContentsPath);
      if (chatEnabled && !copilotVersion) {
        throw new Error('Install Copilot and reopen the stage');
      }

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
      const session = overrides?.session ?? await stage.attach(handle.cdpUrl);
      try {
        const liveWorkbench = !overrides?.host;
        if (liveWorkbench) {
          if (!hasCustomWindowTitle(stageDef as unknown as VscodeStageDefinition<string>, config.profile)) {
            if (await session.page.title() !== expectedWindowTitle(handle.workspace)) {
              throw new Error('Unexpected stage workspace');
            }
          }

          if (!isStatusBarHidden(stageDef as unknown as VscodeStageDefinition<string>, config.profile)) {
            await session.page.locator('[id="status.notifications"] .codicon-bell-slash').waitFor();
          }
        }

        const chat = (chatEnabled
          ? createChatWorkbench(session.page, chatOptions?.selectors)
          : undefined) as C extends true | ChatSceneOptions ? ChatWorkbench : undefined;

        const selectors: Selectors = chatEnabled
          ? mergeChatSelectors(chatOptions?.selectors, config.selectors)
          : (config.selectors ?? {});

        const sceneCtx: VscodeScenePreflightContext<
          P,
          F,
          C extends true | ChatSceneOptions ? ChatWorkbench : undefined
        > = {
          page: session.page,
          session,
          handle,
          fixture,
          chat,
          rehearse: runtime.rehearse,
          root: runtime.root,
          ...(stageDef.appContentsPath !== undefined ? { appContentsPath: stageDef.appContentsPath } : {}),
          ...(copilotVersion !== undefined ? { copilotVersion } : {}),
        };

        const sceneMetadata = config.metadata
          ? await config.metadata({ handle, fixture, rehearse: runtime.rehearse, root: runtime.root })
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

        const policy = profileConfig.policy ?? config.policy;
        const buildScope = profileConfig.buildScope ?? config.profile;

        return await recordTake({
          root: runtime.root,
          scene: runtime.sceneId,
          host: overrides?.host ?? workbenchCapture(session, {
            ...(config.dataRegions !== undefined ? { dataRegions: config.dataRegions } : {}),
            ...(config.extraBounds ? { extraBounds: config.extraBounds } : {}),
            ...(config.disabledRegions ? { disabledRegions: config.disabledRegions } : {}),
          }),
          ...(overrides?.encoder ? { encoder: overrides.encoder } : {}),
          selectors,
          async preflight() {
            if (chatEnabled && liveWorkbench && chat) {
              const fixtureModelLabel = fixture && typeof fixture === 'object' && 'modelLabel' in fixture
                && typeof (fixture as { modelLabel?: unknown }).modelLabel === 'string'
                ? (fixture as { modelLabel: string }).modelLabel
                : undefined;

              const expectedModel = chatOptions?.modelLabel !== undefined
                ? chatOptions.modelLabel
                : fixtureModelLabel;

              if (expectedModel === undefined) {
                throw new Error(
                  `Chat scene "${runtime.sceneId}" must specify modelLabel via fixture.modelLabel or chat.modelLabel (or pass modelLabel: false to opt out).`,
                );
              }

              await (chat as ChatWorkbench).assertReady({
                modelLabel: expectedModel,
                requireDefaultPermissions: chatOptions?.requireDefaultPermissions,
                requireEmptyDraft: chatOptions?.requireEmptyDraft,
                requireNoPendingConfirmations: chatOptions?.requireNoPendingConfirmations,
              });
            }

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
            ...(handle.vsixSha256 ? { build: { scope: buildScope, fingerprint: handle.vsixSha256 } } : {}),
            metadata,
          },
          ...(policy ? { policy } : {}),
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

const commandSelector = '.command-center :is([aria-label="Open Quick Access"], .command-center-quick-pick)';
const quickSelector = '.quick-input-widget';

export function workbenchSmokeScene<const P extends string>(options: {
  readonly profile: P;
  readonly selectors?: Selectors | undefined;
}): VscodeSceneDefinition<P> {
  return defineVscodeScene({
    profile: options.profile,
    selectors: {
      command: commandSelector,
      quick: quickSelector,
      ...(options.selectors ?? {}),
    },
    async preflight({ page }) {
      await page.locator(commandSelector).filter({ visible: true }).waitFor();
      if (await page.locator(quickSelector).isVisible()) {
        throw new Error('Dismiss Quick Input before recording');
      }
    },
    async run({ page, recorder }) {
      const open = page.locator(commandSelector).filter({ visible: true });
      await delay(350);
      await trustedClick(open, recorder);

      const input = page.locator(`${quickSelector} input:visible`);
      await input.waitFor();
      recorder.mark('state-change');

      try {
        await input.fill('>View: Toggle');
        await page.locator(`${quickSelector} .monaco-list-row`)
          .filter({ hasText: 'View: Toggle' })
          .first()
          .waitFor();
        await delay(750);
      } finally {
        await page.keyboard.press('Escape');
      }

      await page.locator(quickSelector).waitFor({ state: 'hidden' });
      recorder.mark('verified', 'Verified');
      await delay(350);
    },
  });
}

export interface VscodeSnapshotContext<P extends string, F> {
  readonly page: Page;
  readonly session: StageSession;
  readonly handle: StageHandle<P>;
  readonly fixture: F;
  readonly root: string;
  readonly appContentsPath?: string | undefined;
  readonly copilotVersion?: string | undefined;
}

export interface VscodeSnapshotRunOverrides<P extends string = string> {
  readonly capture?: (() => Promise<SnapshotCaptureResult>) | undefined;
  readonly stageHost?: StageHost<any> | undefined;
  readonly stageRoot?: string | undefined;
  readonly stage?: Pick<DemoStage<P>, 'status' | 'attach'> | undefined;
  readonly session?: StageSession | undefined;
}

export interface VscodeSnapshotConfig<P extends string = string, F = undefined> {
  readonly profile: P;
  readonly requireVsix?: boolean | undefined;
  readonly durationMs?: number | undefined;
  readonly fixture?: FixtureSpec<F> | undefined;
  readonly selectors?: Selectors | undefined;
  readonly dataRegions?: boolean | undefined;
  readonly extraBounds?: ((page: Page) => Promise<BoundFrame['boxes']> | BoundFrame['boxes']) | undefined;
  readonly disabledRegions?: ReadonlySet<string> | undefined;
  readonly policy?: PresentationPolicy | undefined;
  /** Defaults to `monacoCodeObserver` (single or multi-pane); pass `false` to disable or a custom observer. */
  readonly codeObserver?: boolean | PageCodeObserver | undefined;
  /** Optional explicit pane names (ordered left-to-right, top-to-bottom) passed to `monacoCodeObserver`. */
  readonly paneNames?: readonly string[] | undefined;
  readonly metadata?: (ctx: {
    readonly handle: StageHandle<P>;
    readonly fixture: F;
    readonly root: string;
  }) => Record<string, JsonValue> | Promise<Record<string, JsonValue>>;
  readonly preflight?: (ctx: VscodeSnapshotContext<P, F>) => Promise<void>;
  readonly prepare?: (ctx: VscodeSnapshotContext<P, F>) => Promise<void>;
}

export type VscodeSnapshotDefinition<P extends string = string> = SceneDefinition<
  P,
  VscodeSnapshotRunOverrides<P>
>;

export function defineVscodeSnapshot<const P extends string, F = undefined>(
  config: VscodeSnapshotConfig<P, F>,
): VscodeSnapshotDefinition<P> {
  return {
    kind: 'vscode:snapshot',
    profile: config.profile,
    fixtureName: config.fixture?.name,
    policy: config.policy,
    async execute(runtime: SceneRuntimeContext, overrides?: VscodeSnapshotRunOverrides<P>): Promise<string> {
      if (runtime.rehearse) {
        throw new Error(`Snapshot scene "${runtime.sceneId}" does not support --rehearse.`);
      }

      if (!isVscodeStageDefinition(runtime.stage)) {
        throw new Error(`Scene "${runtime.sceneId}" requires a VS Code stage configured via defineVscodeStage.`);
      }

      const stageDef = runtime.stage as unknown as VscodeStageDefinition<P>;
      const profileConfig = stageDef.profiles[config.profile];
      if (!profileConfig) {
        throw new Error(`Unknown stage profile "${config.profile}" for scene "${runtime.sceneId}".`);
      }

      if (profileConfig.policy && config.policy) {
        throw new Error(
          `Scene "${runtime.sceneId}" cannot declare policy because stage profile "${config.profile}" already defines a mandatory policy.`,
        );
      }

      const stage = overrides?.stage ?? stageDef.create({
        configDir: runtime.configDir,
        storageRoot: overrides?.stageRoot,
        host: overrides?.stageHost,
      });

      const handle = await stage.status(config.profile);
      if (!handle) {
        throw new Error(`Open the "${config.profile}" stage first`);
      }

      if (runtime.cdp !== undefined && runtime.cdp !== handle.cdpUrl) {
        throw new Error(`Wrong stage endpoint (expected ${handle.cdpUrl}, got ${runtime.cdp})`);
      }

      if (config.requireVsix && !handle.vsixSha256) {
        throw new Error(`Scene "${runtime.sceneId}" requires a stage-installed VSIX`);
      }

      const copilotVersion = await readCopilotVersion(handle, stageDef.appContentsPath);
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
      const session = overrides?.session ?? await stage.attach(handle.cdpUrl);
      try {
        const liveWorkbench = !overrides?.capture;
        if (liveWorkbench) {
          if (!hasCustomWindowTitle(stageDef as unknown as VscodeStageDefinition<string>, config.profile)) {
            if (await session.page.title() !== expectedWindowTitle(handle.workspace)) {
              throw new Error('Unexpected stage workspace');
            }
          }

          if (!isStatusBarHidden(stageDef as unknown as VscodeStageDefinition<string>, config.profile)) {
            await session.page.locator('[id="status.notifications"] .codicon-bell-slash').waitFor();
          }
        }

        const sceneCtx: VscodeSnapshotContext<P, F> = {
          page: session.page,
          session,
          handle,
          fixture,
          root: runtime.root,
          ...(stageDef.appContentsPath !== undefined ? { appContentsPath: stageDef.appContentsPath } : {}),
          ...(copilotVersion !== undefined ? { copilotVersion } : {}),
        };

        const sceneMetadata = config.metadata
          ? await config.metadata({ handle, fixture, root: runtime.root })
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

        const policy = profileConfig.policy ?? config.policy;
        const buildScope = profileConfig.buildScope ?? config.profile;

        return await recordSnapshot({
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
            ...(handle.vsixSha256 ? { build: { scope: buildScope, fingerprint: handle.vsixSha256 } } : {}),
            metadata,
          },
          ...(policy ? { policy } : {}),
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
