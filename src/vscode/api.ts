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
  type Selectors,
} from '../capture/index.ts';
import type { JsonValue } from '../core/index.ts';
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
> extends PrepareScene<RegionId, F> {
  readonly session: StageSession;
  readonly handle: StageHandle;
  readonly profile: string;
  readonly workbench: BoundWorkbench;
}

export interface VscodeSceneContext<
  RegionId extends string = VscodeWorkbenchRegionId,
  F = undefined,
> extends Scene<RegionId, F> {
  readonly session: StageSession;
  readonly handle: StageHandle;
  readonly profile: string;
  readonly workbench: BoundWorkbench;
}

export interface VscodeSceneApiConfig<
  F = undefined,
  Reg extends RegionInput<any, any> = EmptyRegionMap,
  Caps extends readonly Capability<any, any, any, any>[] = readonly [],
> {
  readonly requireVsix?: boolean | undefined;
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
  readonly metadata?: (
    ctx: VscodeSceneMetadataContext<F>,
  ) => Record<string, JsonValue> | Promise<Record<string, JsonValue>>;
  readonly preflight?: (
    ctx: VscodePrepareScene<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F>,
  ) => Promise<void>;
  run(
    ctx: VscodeSceneContext<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F>
      & CapabilitiesHelpers<Caps>,
  ): Promise<void>;
}

export interface VscodeSnapshotApiConfig<
  F = undefined,
  Reg extends RegionInput<any, any> = EmptyRegionMap,
  Caps extends readonly Capability<any, any, any, any>[] = readonly [],
> {
  readonly requireVsix?: boolean | undefined;
  readonly durationMs?: number | undefined;
  readonly fixture?: FixtureSpec<F> | undefined;
  readonly use?: Caps | undefined;
  readonly regions?: Reg | undefined;
  readonly code?: CodeSpec | undefined;
  readonly metadata?: (ctx: {
    readonly handle: StageHandle;
    readonly profile: string;
    readonly fixture: F;
    readonly root: string;
  }) => Record<string, JsonValue> | Promise<Record<string, JsonValue>>;
  readonly preflight?: (
    ctx: VscodePrepareScene<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F>,
  ) => Promise<void>;
  readonly prepare?: (
    ctx: VscodePrepareScene<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F>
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
    F = undefined,
    const Reg extends RegionInput<any, any> = EmptyRegionMap,
    const Caps extends readonly Capability<any, any, any, any>[] = readonly [],
  >(
    config: VscodeSceneApiConfig<F, Reg, Caps>,
  ): VscodeSceneDefinition {
    const capabilities = (config.use ?? []) as readonly Capability<any, any, any, any>[];
    const resolved = resolveRegions(config.regions, vscodeHostDefaults, capabilities);
    const codeObserver = config.code === false
      ? false
      : resolveCodeSpec(config.code, true);

    return defineVscodeScene<F>({
      requireVsix: config.requireVsix,
      fixture: config.fixture,
      selectors: resolved.selectors,
      dataRegions: resolved.dataRegions,
      extraBounds: resolved.extraBounds,
      disabledRegions: resolved.disabled,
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
          const prep: VscodePrepareScene<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F> = {
            ...base,
            session: sceneCtx.session,
            handle: sceneCtx.handle,
            profile: sceneCtx.profile,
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
        const scene: VscodeSceneContext<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F> = {
          ...base,
          session: runCtx.session,
          handle: runCtx.handle,
          profile: runCtx.profile,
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
    F = undefined,
    const Reg extends RegionInput<any, any> = EmptyRegionMap,
    const Caps extends readonly Capability<any, any, any, any>[] = readonly [],
  >(
    config: VscodeSnapshotApiConfig<F, Reg, Caps>,
  ): VscodeSnapshotDefinition {
    const capabilities = (config.use ?? []) as readonly Capability<any, any, any, any>[];
    const resolved = resolveRegions(config.regions, vscodeHostDefaults, capabilities);
    const codeObserver = config.code === false
      ? false
      : resolveCodeSpec(config.code, true);

    return defineVscodeSnapshot<F>({
      requireVsix: config.requireVsix,
      durationMs: config.durationMs,
      fixture: config.fixture,
      selectors: resolved.selectors,
      dataRegions: resolved.dataRegions,
      extraBounds: resolved.extraBounds,
      disabledRegions: resolved.disabled,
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
          const prep: VscodePrepareScene<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F> = {
            ...base,
            session: sceneCtx.session,
            handle: sceneCtx.handle,
            profile: sceneCtx.profile,
            workbench: createBoundWorkbench(sceneCtx.page),
          };
          await config.preflight(prep);
        }
      },
      ...(config.prepare ? {
        async prepare(sceneCtx) {
          const base = createPrepareScene<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F>(sceneCtx, resolved);
          const prep: VscodePrepareScene<EffectiveRegionId<VscodeWorkbenchRegionId, Reg, Caps>, F> = {
            ...base,
            session: sceneCtx.session,
            handle: sceneCtx.handle,
            profile: sceneCtx.profile,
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

const smokeCommandSelector = '.command-center :is([aria-label="Open Quick Access"], .command-center-quick-pick)';
const smokeQuickSelector = '.quick-input-widget';

/**
 * Reusable VS Code workbench smoke scene (open Quick Input, filter a built-in
 * command, and dismiss it) built on {@link vscode.scene}.
 */
export function workbenchSmokeScene(options: {
  readonly selectors?: Selectors | undefined;
} = {}): VscodeSceneDefinition {
  return vscode.scene({
    regions: {
      command: smokeCommandSelector,
      quick: smokeQuickSelector,
      ...(options.selectors ?? {}),
    },
    async preflight({ css, waitFor }) {
      await waitFor(css(smokeCommandSelector).filter({ visible: true }), 'visible');
      if (await css(smokeQuickSelector).isVisible()) {
        throw new Error('Dismiss Quick Input before recording');
      }
    },
    async run({ css, click, fill, key, hold, mark, waitFor }) {
      const open = css(smokeCommandSelector).filter({ visible: true });
      await hold(350);
      await click(open);

      const input = css(`${smokeQuickSelector} input:visible`);
      await waitFor(input, 'visible');
      mark('state-change');

      try {
        await fill(input, '>View: Toggle');
        await waitFor(
          css(`${smokeQuickSelector} .monaco-list-row`).filter({ hasText: 'View: Toggle' }).first(),
          'visible',
        );
        await hold(750);
      } finally {
        await key('Escape');
      }

      await waitFor(css(smokeQuickSelector), 'hidden');
      mark('verified', 'Verified');
      await hold(350);
    },
  });
}
