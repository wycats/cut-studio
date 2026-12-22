import {
  collectCapabilitiesMetadata,
  createPrepareScene,
  createScene,
  resolveCodeSpec,
  resolveRegions,
  runCapabilitiesPreflight,
  setupCapabilities,
  type CapabilitiesHelpers,
  type Capability,
  type CodeSpec,
  type EffectiveRegionId,
  type EmptyRegionMap,
  type FixtureSpec,
  type PrepareScene,
  type RegionInput,
  type Scene,
} from '../capture/index.ts';
import type { JsonValue, PresentationPolicy } from '../core/index.ts';
import {
  sampleVscodeEditorGroupBounds,
  vscodeGeometricRegionLocators,
  vscodeWorkbenchRegions,
  type VscodeWorkbenchRegionId,
} from './regions.ts';
import {
  defineVscodeScene,
  defineVscodeSnapshot,
  type VscodeSceneDefinition,
  type VscodeSceneMetadataContext,
  type VscodeSnapshotDefinition,
} from './scene.ts';
import type { StageHandle } from './stage.ts';
import { runWorkbenchCommand, type StageSession } from './workbench.ts';

/**
 * Bound VS Code workbench helpers available in `vscode.scene` (`run`) and `vscode.snapshot` (`prepare`).
 */
export interface BoundWorkbench {
  /** Open the Command Palette (`F1`), select the command, and trigger it. */
  command(name: string, options?: { readonly match?: RegExp | undefined }): Promise<void>;
}

export interface VscodePrepareScene<
  RegionId extends string = VscodeWorkbenchRegionId,
  F = undefined,
  P extends string = string,
> extends PrepareScene<RegionId, F> {
  readonly session: StageSession;
  readonly handle: StageHandle<P>;
  readonly workbench: BoundWorkbench;
}

export interface VscodeSceneContext<
  RegionId extends string = VscodeWorkbenchRegionId,
  F = undefined,
  P extends string = string,
> extends Scene<RegionId, F> {
  readonly session: StageSession;
  readonly handle: StageHandle<P>;
  readonly workbench: BoundWorkbench;
}

export interface VscodeSceneApiConfig<
  P extends string = string,
  F = undefined,
  Reg extends RegionInput<any, any> = EmptyRegionMap,
  Caps extends readonly Capability<any, any, any, any>[] = readonly [],
> {
  readonly profile: P;
  readonly requireVsix?: boolean | undefined;
  readonly supportsRehearse?: boolean | undefined;
  readonly fixture?: FixtureSpec<F> | undefined;
  /**
   * Composable capability plugins such as `copilotChat(...)`. Capabilities contribute
   * named regions, preflight checks, provenance metadata, and typed helpers into `run(...)`.
   */
  readonly use?: Caps | undefined;
  /**
   * Override or extend the built-in VS Code workbench regions, disable a built-in
   * region with `false`, or pass `regions.only({ ... })` to disable built-in defaults.
   */
  readonly regions?: Reg | undefined;
  /**
   * Code observation for Monaco editors. Defaults to `monaco()` in VS Code scenes;
   * pass `false` to disable or `monaco({ panes: ['before', 'after'] })` to customize.
   */
  readonly code?: CodeSpec | undefined;
  readonly policy?: PresentationPolicy | undefined;
  readonly metadata?: (
    ctx: VscodeSceneMetadataContext<P, F>,
  ) => Record<string, JsonValue> | Promise<Record<string, JsonValue>>;
  readonly preflight?: (
    ctx: VscodePrepareScene<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F, P>,
  ) => Promise<void>;
  run(
    ctx: VscodeSceneContext<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F, P>
      & CapabilitiesHelpers<Caps>,
  ): Promise<void>;
}

export interface VscodeSnapshotApiConfig<
  P extends string = string,
  F = undefined,
  Reg extends RegionInput<any, any> = EmptyRegionMap,
  Caps extends readonly Capability<any, any, any, any>[] = readonly [],
> {
  readonly profile: P;
  readonly requireVsix?: boolean | undefined;
  readonly durationMs?: number | undefined;
  readonly fixture?: FixtureSpec<F> | undefined;
  readonly use?: Caps | undefined;
  readonly regions?: Reg | undefined;
  readonly code?: CodeSpec | undefined;
  readonly policy?: PresentationPolicy | undefined;
  readonly metadata?: (ctx: {
    readonly handle: StageHandle<P>;
    readonly fixture: F;
    readonly root: string;
  }) => Record<string, JsonValue> | Promise<Record<string, JsonValue>>;
  readonly preflight?: (
    ctx: VscodePrepareScene<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F, P>,
  ) => Promise<void>;
  readonly prepare?: (
    ctx: VscodePrepareScene<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F, P>
      & CapabilitiesHelpers<Caps>,
  ) => Promise<void>;
}

function createBoundWorkbench(
  page: StageSession['page'],
  recorder?: Parameters<typeof runWorkbenchCommand>[2],
): BoundWorkbench {
  return {
    async command(name, options) {
      if (recorder) {
        await runWorkbenchCommand(page, name, recorder, options);
        return;
      }

      // Unrecorded Command Palette execution for preflight/snapshot prepare.
      await page.keyboard.press('F1');
      const input = page.locator('.quick-input-widget input:visible');
      await input.waitFor();
      await input.fill(`>${name}`);
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = options?.match ?? new RegExp(`^${escaped}$`);
      const rows = page.locator('.quick-input-widget .monaco-list-row');
      const byLabel = rows.filter({ has: page.locator('.monaco-highlighted-label', { hasText: pattern }) });
      const byRow = rows.filter({ hasText: pattern });
      await byLabel.or(byRow).first().waitFor();
      const target = (await byLabel.count()) > 0 ? byLabel.first() : byRow.first();
      await target.click();
    },
  };
}

const vscodeHostDefaults = {
  selectors: vscodeWorkbenchRegions,
  locators: vscodeGeometricRegionLocators,
  extraBounds: sampleVscodeEditorGroupBounds,
  dataRegions: false,
} as const;

/**
 * Ergonomic VS Code scene and snapshot constructors built on `defineVscodeScene`
 * and `defineVscodeSnapshot`.
 *
 * Includes built-in VS Code workbench regions (including geometric split editor
 * panes), default Monaco code observation, bound `workbench.command(...)`, and
 * composable capability plugins via `use: [copilotChat(...)]`.
 */
export const vscode = {
  scene<
    const P extends string,
    F = undefined,
    const Reg extends RegionInput<any, any> = EmptyRegionMap,
    const Caps extends readonly Capability<any, any, any, any>[] = readonly [],
  >(
    config: VscodeSceneApiConfig<P, F, Reg, Caps>,
  ): VscodeSceneDefinition<P> {
    const capabilities = (config.use ?? []) as readonly Capability<any, any, any, any>[];
    const resolved = resolveRegions(config.regions, vscodeHostDefaults, capabilities);
    const codeObserver = config.code === false
      ? false
      : resolveCodeSpec(config.code, true);

    return defineVscodeScene<P, F, false>({
      profile: config.profile,
      requireVsix: config.requireVsix,
      supportsRehearse: config.supportsRehearse,
      fixture: config.fixture,
      selectors: resolved.selectors,
      dataRegions: resolved.dataRegions,
      extraBounds: resolved.extraBounds,
      disabledRegions: resolved.disabled,
      policy: config.policy,
      codeObserver,
      async metadata(metaCtx) {
        const capMeta = await collectCapabilitiesMetadata(capabilities, {
          root: metaCtx.root,
          rehearse: metaCtx.rehearse,
          env: metaCtx,
        });
        const ownMeta = config.metadata ? await config.metadata(metaCtx) : {};
        return { ...capMeta, ...ownMeta };
      },
      async preflight(sceneCtx) {
        await runCapabilitiesPreflight(capabilities, {
          page: sceneCtx.page,
          root: sceneCtx.root,
          rehearse: sceneCtx.rehearse,
          env: sceneCtx,
        });
        if (config.preflight) {
          const base = createPrepareScene<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F>(sceneCtx, resolved);
          const prep: VscodePrepareScene<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F, P> = {
            ...base,
            session: sceneCtx.session,
            handle: sceneCtx.handle,
            workbench: createBoundWorkbench(sceneCtx.page),
          };
          await config.preflight(prep);
        }
      },
      async run(runCtx) {
        const base = createScene<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F>(
          runCtx,
          runCtx.recorder,
          resolved,
        );
        const scene: VscodeSceneContext<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F, P> = {
          ...base,
          session: runCtx.session,
          handle: runCtx.handle,
          workbench: createBoundWorkbench(runCtx.page, runCtx.recorder),
        };
        const helpers = await setupCapabilities(capabilities as Caps, {
          page: runCtx.page,
          root: runCtx.root,
          rehearse: runCtx.rehearse,
          env: runCtx,
          recorder: runCtx.recorder,
          scene,
        });
        await config.run(Object.assign(scene, helpers));
      },
    });
  },

  snapshot<
    const P extends string,
    F = undefined,
    const Reg extends RegionInput<any, any> = EmptyRegionMap,
    const Caps extends readonly Capability<any, any, any, any>[] = readonly [],
  >(
    config: VscodeSnapshotApiConfig<P, F, Reg, Caps>,
  ): VscodeSnapshotDefinition<P> {
    const capabilities = (config.use ?? []) as readonly Capability<any, any, any, any>[];
    const resolved = resolveRegions(config.regions, vscodeHostDefaults, capabilities);
    const codeObserver = config.code === false
      ? false
      : resolveCodeSpec(config.code, true);

    return defineVscodeSnapshot<P, F>({
      profile: config.profile,
      requireVsix: config.requireVsix,
      durationMs: config.durationMs,
      fixture: config.fixture,
      selectors: resolved.selectors,
      dataRegions: resolved.dataRegions,
      extraBounds: resolved.extraBounds,
      disabledRegions: resolved.disabled,
      policy: config.policy,
      codeObserver,
      async metadata(metaCtx) {
        const capMeta = await collectCapabilitiesMetadata(capabilities, {
          root: metaCtx.root,
          rehearse: false,
          env: metaCtx,
        });
        const ownMeta = config.metadata ? await config.metadata(metaCtx) : {};
        return { ...capMeta, ...ownMeta };
      },
      async preflight(sceneCtx) {
        await runCapabilitiesPreflight(capabilities, {
          page: sceneCtx.page,
          root: sceneCtx.root,
          rehearse: false,
          env: sceneCtx,
        });
        if (config.preflight) {
          const base = createPrepareScene<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F>(sceneCtx, resolved);
          const prep: VscodePrepareScene<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F, P> = {
            ...base,
            session: sceneCtx.session,
            handle: sceneCtx.handle,
            workbench: createBoundWorkbench(sceneCtx.page),
          };
          await config.preflight(prep);
        }
      },
      ...(config.prepare ? {
        async prepare(sceneCtx) {
          const base = createPrepareScene<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F>(sceneCtx, resolved);
          const prep: VscodePrepareScene<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F, P> = {
            ...base,
            session: sceneCtx.session,
            handle: sceneCtx.handle,
            workbench: createBoundWorkbench(sceneCtx.page),
          };
          const helpers = await setupCapabilities(capabilities as Caps, {
            page: sceneCtx.page,
            root: sceneCtx.root,
            rehearse: false,
            env: sceneCtx,
            scene: prep,
          });
          await config.prepare!(Object.assign(prep, helpers));
        },
      } : {}),
    });
  },
} as const;
