import { setTimeout as delay } from 'node:timers/promises';
import type { BrowserContext, Locator, Page } from 'playwright-core';
import { NameSchema, type BoundFrame, type JsonValue, type PresentationPolicy } from '../core/index.ts';
import type { Selectors } from './cdp.ts';
import { trustedClick } from './dom.ts';
import type { FixtureSpec } from './fixtures.ts';
import { extractMonacoCodeMap, type MonacoCodeMapOptions } from './monaco.ts';
import type { EvidenceRecorder } from './record.ts';
import {
  defineWebScene,
  defineWebSnapshot,
  type PageCodeObserver,
  type WebSceneContext,
  type WebSceneDefinition,
  type WebSceneSetupResult,
  type WebSnapshotDefinition,
} from './web-scene.ts';

export type AriaRole = Parameters<Page['getByRole']>[0];

export type WaitState =
  | 'visible'
  | 'hidden'
  | 'enabled'
  | 'disabled'
  | 'attached'
  | 'detached';

export interface WaitForOptions {
  readonly timeoutMs?: number | undefined;
}

/**
 * Matching options for accessible target helpers (`button`, `link`, `text`, `label`, `role`).
 */
export interface TargetMatchOptions {
  /** Override exact string matching (`true` by default on `button`/`link`/`text`/`role`; `false` by default on `label`). */
  readonly exact?: boolean | undefined;
}

/**
 * Option matcher accepted by {@link PrepareScene.select} for HTML `<select>` controls.
 */
export interface SelectOptionDescriptor {
  readonly value?: string | undefined;
  readonly label?: string | undefined;
  readonly index?: number | undefined;
}

/**
 * Single or multiple `<select>` option values accepted by {@link PrepareScene.select}.
 */
export type SelectValue =
  | string
  | SelectOptionDescriptor
  | readonly (string | SelectOptionDescriptor)[];

/**
 * Declarative Monaco code-map observation descriptor created by {@link monaco}.
 */
export interface MonacoCodeSpec {
  readonly kind: 'monaco';
  readonly options: MonacoCodeMapOptions;
}

/**
 * Code-tracking configuration for a scene: {@link monaco}, a custom observer,
 * or `false` to opt out of host defaults (such as VS Code's automatic Monaco tracking).
 */
export type CodeSpec = MonacoCodeSpec | PageCodeObserver | false;

/**
 * Declare Monaco editor line-geometry and symbol tracking for a scene or snapshot.
 */
export function monaco(options: MonacoCodeMapOptions = {}): MonacoCodeSpec {
  return { kind: 'monaco', options };
}

export function resolveCodeSpec(
  spec: CodeSpec | undefined,
  defaultMonaco = false,
): PageCodeObserver | undefined {
  if (spec === false) return undefined;
  if (spec === undefined) {
    return defaultMonaco ? page => extractMonacoCodeMap(page) : undefined;
  }
  if (typeof spec === 'function') return spec;
  return page => extractMonacoCodeMap(page, spec.options);
}

/**
 * Named UI regions mapped to CSS selectors, or `false` to disable an inherited region.
 */
export type RegionMap = Readonly<Record<string, string | false>>;

/**
 * Explicit region registry returned by {@link regions.only} that replaces host
 * defaults and disables automatic `[data-cut-region]` discovery.
 */
export interface ExplicitRegionRegistry<
  M extends Readonly<Record<string, string>> = Readonly<Record<string, string>>,
> {
  readonly kind: 'only';
  readonly map: M;
}

export type RegionInput<
  M extends RegionMap = RegionMap,
  Only extends Readonly<Record<string, string>> = Readonly<Record<string, string>>,
> = M | ExplicitRegionRegistry<Only>;

export const regions = {
  /**
   * Track only the specified CSS-selector regions, replacing host defaults and
   * disabling automatic `[data-cut-region]` discovery.
   */
  only<const M extends Readonly<Record<string, string>>>(map: M): ExplicitRegionRegistry<M> {
    return { kind: 'only', map };
  },
} as const;

type EnabledKeys<M> = {
  [K in keyof M]: M[K] extends false ? never : K & string;
}[keyof M];

export type RegionKeysOf<Input> =
  Input extends ExplicitRegionRegistry<infer M>
    ? keyof M & string
    : Input extends RegionMap
      ? EnabledKeys<Input>
      : never;

export type DisabledKeysOf<Input> =
  Input extends ExplicitRegionRegistry<any>
    ? never
    : Input extends RegionMap
      ? { [K in keyof Input]: Input[K] extends false ? K & string : never }[keyof Input]
      : never;

export type EmptyRegionMap = Readonly<Record<never, never>>;

/**
 * Compute the effective region ID union for a scene given its host defaults,
 * explicit `regions` input, and `use` capabilities.
 */
export type EffectiveRegionId<
  HostId extends string,
  Reg extends RegionInput<any, any>,
  Caps extends readonly Capability<any, any, any, any>[],
  AllowDynamic extends boolean = false,
> = Reg extends ExplicitRegionRegistry<infer M>
  ? Extract<keyof M, string>
  : AllowDynamic extends true
    ? Exclude<HostId | RegionKeysOf<Reg> | CapabilitiesRegions<Caps>, DisabledKeysOf<Reg>> | (string & {})
    : Exclude<HostId | RegionKeysOf<Reg> | CapabilitiesRegions<Caps>, DisabledKeysOf<Reg>>;

export type RegionLocatorResolver = (page: Page) => Locator;

export interface ResolvedRegions {
  readonly selectors: Selectors;
  readonly dataRegions: boolean;
  readonly disabled: ReadonlySet<string>;
  readonly locators: Readonly<Record<string, RegionLocatorResolver>>;
  readonly extraBounds?: ((page: Page) => Promise<BoundFrame['boxes']>) | undefined;
}

export interface HostRegionDefaults {
  readonly selectors?: Selectors | undefined;
  readonly locators?: Readonly<Record<string, RegionLocatorResolver>> | undefined;
  readonly extraBounds?: ((page: Page) => Promise<BoundFrame['boxes']> | BoundFrame['boxes']) | undefined;
  readonly dataRegions?: boolean | undefined;
}

export interface CapabilityPreflightContext<Env = unknown> {
  readonly page: Page;
  readonly root: string;
  readonly rehearse: boolean;
  readonly env: Env;
}

export interface CapabilityMetadataContext<Env = unknown> {
  readonly page?: Page | undefined;
  readonly root: string;
  readonly rehearse: boolean;
  readonly env: Env;
}

export interface CapabilityRunContext<Env = unknown> extends CapabilityPreflightContext<Env> {
  readonly recorder?: EvidenceRecorder | undefined;
  readonly scene: PrepareScene<string, unknown>;
}

/**
 * Composable capability unit plugged into `web.scene`, `web.snapshot`,
 * `vscode.scene`, or `vscode.snapshot` via `use: [...]`.
 */
export interface Capability<
  Name extends string = string,
  RegionId extends string = never,
  Helpers extends Record<string, unknown> = Record<string, never>,
  Env = any,
> {
  readonly name: Name;
  readonly regions?: Readonly<Record<RegionId, string>> | undefined;
  readonly locators?: Readonly<Record<string, RegionLocatorResolver>> | undefined;
  readonly extraBounds?: ((page: Page) => Promise<BoundFrame['boxes']> | BoundFrame['boxes']) | undefined;
  readonly preflight?: ((ctx: CapabilityPreflightContext<Env>) => Promise<void>) | undefined;
  readonly metadata?: ((ctx: CapabilityMetadataContext<Env>) => Record<string, JsonValue> | Promise<Record<string, JsonValue>>) | undefined;
  readonly setup?: ((ctx: CapabilityRunContext<Env>) => Helpers | Promise<Helpers>) | undefined;
}

/**
 * Define a reusable scene capability plugin contributing regions, preflight
 * checks, provenance metadata, and typed `run` context helpers.
 */
export function defineCapability<
  const Name extends string,
  const RegionId extends string = never,
  Helpers extends Record<string, unknown> = Record<string, never>,
  Env = unknown,
>(
  capability: Capability<Name, RegionId, Helpers, Env>,
): Capability<Name, RegionId, Helpers, Env> {
  return capability;
}

type UnionToIntersection<U> =
  (U extends unknown ? (arg: U) => void : never) extends (arg: infer I) => void ? I : never;

type CapabilityHelpersOf<C> =
  C extends Capability<any, any, infer H, any>
    ? [keyof H] extends [never]
      ? unknown
      : H
    : unknown;

type CapabilityRegionsOf<C> =
  C extends Capability<any, infer R, any, any> ? R : never;

export type CapabilitiesHelpers<Caps extends readonly Capability<any, any, any, any>[]> =
  Caps['length'] extends 0
    ? unknown
    : UnionToIntersection<CapabilityHelpersOf<Caps[number]>>;

export type CapabilitiesRegions<Caps extends readonly Capability<any, any, any, any>[]> =
  CapabilityRegionsOf<Caps[number]>;

function isExplicitRegistry(input: RegionInput<any, any>): input is ExplicitRegionRegistry {
  return (
    typeof input === 'object'
    && input !== null
    && (input as { kind?: unknown }).kind === 'only'
    && typeof (input as { map?: unknown }).map === 'object'
  );
}

export function resolveRegions(
  input: RegionInput<any, any> | undefined,
  hostDefaults: HostRegionDefaults = {},
  capabilities: readonly Capability<any, any, any, any>[] = [],
): ResolvedRegions {
  if (input && isExplicitRegistry(input)) {
    const selectors: Record<string, string> = {};
    for (const [name, selector] of Object.entries(input.map)) {
      NameSchema.parse(name);
      selectors[name] = selector;
    }

    return {
      selectors,
      dataRegions: false,
      disabled: new Set(),
      locators: {},
    };
  }

  const selectors: Record<string, string> = { ...(hostDefaults.selectors ?? {}) };
  const locators: Record<string, RegionLocatorResolver> = { ...(hostDefaults.locators ?? {}) };
  const extraSamplers: Array<(page: Page) => Promise<BoundFrame['boxes']> | BoundFrame['boxes']> = [];

  if (hostDefaults.extraBounds) {
    extraSamplers.push(hostDefaults.extraBounds);
  }

  for (const capability of capabilities) {
    if (capability.regions) {
      for (const [name, selector] of Object.entries(capability.regions)) {
        NameSchema.parse(name);
        selectors[name] = selector;
      }
    }
    if (capability.locators) {
      for (const [name, resolver] of Object.entries(capability.locators)) {
        NameSchema.parse(name);
        locators[name] = resolver;
      }
    }
    if (capability.extraBounds) {
      extraSamplers.push(capability.extraBounds);
    }
  }

  const disabled = new Set<string>();
  if (input) {
    for (const [name, value] of Object.entries(input)) {
      NameSchema.parse(name);
      if (value === false) {
        delete selectors[name];
        delete locators[name];
        disabled.add(name);
      } else if (typeof value === 'string') {
        delete locators[name];
        disabled.delete(name);
        selectors[name] = value;
      }
    }
  }

  const extraBounds = extraSamplers.length
    ? async (page: Page): Promise<BoundFrame['boxes']> => {
        const boxes: BoundFrame['boxes'] = {};
        for (const sampler of extraSamplers) {
          Object.assign(boxes, await sampler(page));
        }
        return boxes;
      }
    : undefined;

  return {
    selectors,
    dataRegions: hostDefaults.dataRegions ?? true,
    disabled,
    locators,
    extraBounds,
  };
}

/**
 * Target constructors returning standard Playwright {@link Locator} instances.
 */
export interface SceneTargets<R extends string = string> {
  /** Match an ARIA `button` by accessible name. String names match exact by default (`options.exact` overrides). */
  button(name: string | RegExp, options?: TargetMatchOptions): Locator;
  /** Match an ARIA `link` by accessible name. String names match exact by default (`options.exact` overrides). */
  link(name: string | RegExp, options?: TargetMatchOptions): Locator;
  /** Match visible element text. String values match exact by default (`options.exact` overrides). */
  text(content: string | RegExp, options?: TargetMatchOptions): Locator;
  /** Match a form control by its `<label>` / accessible label. Defaults to non-exact matching (`exact: false`) so wrapped `<label>Name <select>...</select></label>` works without a RegExp. */
  label(content: string | RegExp, options?: TargetMatchOptions): Locator;
  /** Match any ARIA role, optionally filtered by accessible name (exact by default for string names). */
  role(role: AriaRole, name?: string | RegExp, options?: TargetMatchOptions): Locator;
  /** Match an element by `data-testid`. */
  testId(id: string | RegExp): Locator;
  /** Escape hatch: match by raw CSS selector. */
  css(selector: string): Locator;
  /** Resolve a declared `regions` entry or `[data-cut-region="<name>"]` element. */
  region(name: R): Locator;
}

/**
 * Context passed to `preflight` and snapshot `prepare` hooks. Provides the
 * same targeting and synchronization vocabulary as {@link Scene} without
 * editorial pacing primitives.
 */
export interface PrepareScene<R extends string = string, F = undefined> extends SceneTargets<R> {
  readonly page: Page;
  readonly context: BrowserContext;
  readonly fixture: F;
  readonly rehearse: boolean;
  readonly root: string;
  /** Click a target element. During `run()`, records trusted pointer coordinates for optional press rings. */
  click(target: Locator): Promise<void>;
  /** Fill an `<input>` or `<textarea>` with `value`. */
  fill(target: Locator, value: string): Promise<void>;
  /** Choose one or more `<option>` entries on a `<select>` control by value, label, or index (no press ring). */
  select(target: Locator, value: SelectValue): Promise<void>;
  /** Press a keyboard shortcut or key combo globally or on `target`. */
  key(combo: string, target?: Locator): Promise<void>;
  /** Wait until `target` reaches `state` (`'visible'`, `'hidden'`, `'enabled'`, `'disabled'`, `'attached'`, or `'detached'`). Both `'enabled'` and `'disabled'` also wait for `target` to be visible first. */
  waitFor(target: Locator, state?: WaitState, options?: WaitForOptions): Promise<void>;
}

/**
 * Reusable editorial modifier marking uninterrupted system latency eligible
 * for default 4× compression in Cut Studio.
 */
export interface IdlePace {
  waitFor(target: Locator, state?: WaitState, options?: WaitForOptions): Promise<void>;
  run<T>(fn: () => Promise<T>): Promise<T>;
}

/**
 * Reusable editorial modifier marking a beat intended to play at 1× realtime.
 * Consecutive operations on the same handle coalesce into one continuous
 * `protect` window in `events.jsonl` (a `mark()` call splits the window).
 * Under the default `'advisory'` pacing policy, compressing across a protected
 * beat later in Studio raises a `realtime-override` warning; under `'strict'`
 * it is rejected.
 */
export interface RealtimePace {
  click(target: Locator): Promise<void>;
  fill(target: Locator, value: string): Promise<void>;
  select(target: Locator, value: SelectValue): Promise<void>;
  key(combo: string, target?: Locator): Promise<void>;
  waitFor(target: Locator, state?: WaitState, options?: WaitForOptions): Promise<void>;
  hold(ms: number): Promise<void>;
  run<T>(fn: () => Promise<T>): Promise<T>;
}

/**
 * Performance context passed to `web.scene` and `vscode.scene` `run()` callbacks.
 * All methods are bound so destructuring works without losing `this`.
 */
export interface Scene<R extends string = string, F = undefined> extends PrepareScene<R, F> {
  readonly recorder: EvidenceRecorder;
  /** Pause for `ms` milliseconds on the capture clock to give viewers a deliberate beat. */
  hold(ms: number): Promise<void>;
  /** Emit a named timeline marker (and optional Studio label) at the current timestamp. */
  mark(name: string, label?: string): void;
  /** Mark a system-waiting span eligible for default 4× compression in new cuts. */
  idle(reason: string): IdlePace;
  /** Mark a meaningful beat intended to play at 1× realtime. */
  realtime(reason: string): RealtimePace;
}

function escapeAttributeSelector(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function normalizeSelectOption(option: SelectOptionDescriptor): { value?: string; label?: string; index?: number } {
  return {
    ...(option.value !== undefined ? { value: option.value } : {}),
    ...(option.label !== undefined ? { label: option.label } : {}),
    ...(option.index !== undefined ? { index: option.index } : {}),
  };
}

function toPlaywrightSelectOption(
  value: SelectValue,
): Parameters<Locator['selectOption']>[0] {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    if (value.every((item): item is string => typeof item === 'string')) {
      return [...value];
    }
    return value.map(item => (typeof item === 'string' ? { value: item } : normalizeSelectOption(item)));
  }
  return normalizeSelectOption(value as SelectOptionDescriptor);
}

export async function waitForLocatorState(
  target: Locator,
  state: WaitState = 'visible',
  options: WaitForOptions = {},
  checkHealth?: () => void,
): Promise<void> {
  const timeout = options.timeoutMs ?? 10_000;
  checkHealth?.();

  if (state === 'visible' || state === 'hidden' || state === 'attached' || state === 'detached') {
    await target.waitFor({ state, timeout });
    checkHealth?.();
    return;
  }

  const deadline = performance.now() + timeout;
  while (true) {
    checkHealth?.();
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) {
      throw new Error(`Timed out after ${timeout}ms waiting for target to become ${state}.`);
    }

    const visible = await target.isVisible().catch(() => false);
    if (visible) {
      try {
        const enabled = await target.isEnabled({ timeout: Math.min(remaining, 250) });
        if (state === 'enabled' && enabled) return;
        if (state === 'disabled' && !enabled) return;
      } catch {
        // Element detached or raced during polling; keep retrying until deadline
        // rather than treating an error as disabled.
      }
    }

    const sleepMs = Math.min(50, Math.floor(deadline - performance.now()));
    if (sleepMs <= 0) {
      throw new Error(`Timed out after ${timeout}ms waiting for target to become ${state}.`);
    }

    await delay(sleepMs);
  }
}

export interface SceneBaseContext<F> {
  readonly page: Page;
  readonly context?: BrowserContext | undefined;
  readonly fixture: F;
  readonly rehearse?: boolean | undefined;
  readonly root: string;
}

export function createPrepareScene<R extends string, F>(
  ctx: SceneBaseContext<F>,
  resolvedRegions: ResolvedRegions,
): PrepareScene<R, F> {
  const { page } = ctx;

  const button = (name: string | RegExp, options?: TargetMatchOptions): Locator =>
    page.getByRole('button', { name, exact: options?.exact ?? typeof name === 'string' });

  const link = (name: string | RegExp, options?: TargetMatchOptions): Locator =>
    page.getByRole('link', { name, exact: options?.exact ?? typeof name === 'string' });

  const text = (content: string | RegExp, options?: TargetMatchOptions): Locator =>
    page.getByText(content, { exact: options?.exact ?? typeof content === 'string' });

  const label = (content: string | RegExp, options?: TargetMatchOptions): Locator =>
    page.getByLabel(content, { exact: options?.exact ?? false });

  const role = (ariaRole: AriaRole, name?: string | RegExp, options?: TargetMatchOptions): Locator =>
    name === undefined
      ? page.getByRole(ariaRole)
      : page.getByRole(ariaRole, { name, exact: options?.exact ?? typeof name === 'string' });

  const testId = (id: string | RegExp): Locator => page.getByTestId(id);

  const css = (selector: string): Locator => page.locator(selector);

  const region = (name: R): Locator => {
    const custom = resolvedRegions.locators[name];
    if (custom) return custom(page);

    const selector = resolvedRegions.selectors[name];
    if (selector) return page.locator(selector);

    return page.locator(`[data-cut-region="${escapeAttributeSelector(name)}"]`);
  };

  const click = async (target: Locator): Promise<void> => {
    await target.click();
  };

  const fill = async (target: Locator, value: string): Promise<void> => {
    await target.fill(value);
  };

  const select = async (target: Locator, value: SelectValue): Promise<void> => {
    await target.selectOption(toPlaywrightSelectOption(value));
  };

  const key = async (combo: string, target?: Locator): Promise<void> => {
    if (target) {
      await target.press(combo);
    } else {
      await page.keyboard.press(combo);
    }
  };

  const waitFor = (target: Locator, state: WaitState = 'visible', options?: WaitForOptions): Promise<void> =>
    waitForLocatorState(target, state, options);

  return {
    page,
    context: ctx.context ?? (typeof page.context === 'function' ? page.context() : (undefined as unknown as BrowserContext)),
    fixture: ctx.fixture,
    rehearse: ctx.rehearse ?? false,
    root: ctx.root,
    button,
    link,
    text,
    label,
    role,
    testId,
    css,
    region,
    click,
    fill,
    select,
    key,
    waitFor,
  };
}

export function createScene<R extends string, F>(
  ctx: SceneBaseContext<F>,
  recorder: EvidenceRecorder,
  resolvedRegions: ResolvedRegions,
): Scene<R, F> {
  const base = createPrepareScene<R, F>(ctx, resolvedRegions);
  let activePace: { kind: 'idle' | 'realtime'; reason: string } | undefined;

  const assertNotIdle = (action: string) => {
    if (activePace?.kind === 'idle') {
      throw new Error(
        `Cannot call ${action}() inside idle("${activePace.reason}"): an intervening event breaks uninterrupted wait evidence.`,
      );
    }
  };

  const click = async (target: Locator): Promise<void> => {
    assertNotIdle('click');
    await trustedClick(target, recorder);
  };

  const fill = async (target: Locator, value: string): Promise<void> => {
    assertNotIdle('fill');
    recorder.check();
    await target.fill(value);
    recorder.check();
  };

  const select = async (target: Locator, value: SelectValue): Promise<void> => {
    assertNotIdle('select');
    recorder.check();
    await target.selectOption(toPlaywrightSelectOption(value));
    recorder.check();
  };

  const key = async (combo: string, target?: Locator): Promise<void> => {
    assertNotIdle('key');
    recorder.check();
    if (target) {
      await target.press(combo);
    } else {
      await ctx.page.keyboard.press(combo);
    }
    recorder.check();
  };

  const waitFor = (
    target: Locator,
    state: WaitState = 'visible',
    options?: WaitForOptions,
  ): Promise<void> => waitForLocatorState(target, state, options, () => recorder.check());

  const hold = async (ms: number): Promise<void> => {
    if (ms < 0) {
      throw new Error(`hold(ms) expects a non-negative duration; got ${ms}.`);
    }
    recorder.check();
    const deadline = performance.now() + ms;
    while (performance.now() < deadline) {
      await delay(Math.min(100, Math.max(1, deadline - performance.now())));
      recorder.check();
    }
  };

  const mark = (name: string, labelText?: string): void => {
    assertNotIdle('mark');
    recorder.mark(name, labelText);
  };

  const runIdle = async <T>(reason: string, fn: () => Promise<T>): Promise<T> => {
    if (activePace) {
      throw new Error(
        `Cannot nest idle("${reason}") inside active ${activePace.kind}("${activePace.reason}") scope.`,
      );
    }
    activePace = { kind: 'idle', reason };
    recorder.waitStart(reason);
    try {
      return await fn();
    } finally {
      activePace = undefined;
      recorder.waitEnd();
    }
  };

  const runRealtime = async <T>(reason: string, fn: () => Promise<T>): Promise<T> => {
    if (activePace) {
      throw new Error(
        `Cannot nest realtime("${reason}") inside active ${activePace.kind}("${activePace.reason}") scope.`,
      );
    }
    activePace = { kind: 'realtime', reason };
    recorder.protectStart(reason);
    try {
      return await fn();
    } finally {
      activePace = undefined;
      recorder.protectEnd();
    }
  };

  const idle = (reason: string): IdlePace => ({
    waitFor: (target, state = 'visible', options) =>
      runIdle(reason, () => waitFor(target, state, options)),
    run: fn => runIdle(reason, fn),
  });

  const realtime = (reason: string): RealtimePace => ({
    click: target => runRealtime(reason, () => click(target)),
    fill: (target, value) => runRealtime(reason, () => fill(target, value)),
    select: (target, value) => runRealtime(reason, () => select(target, value)),
    key: (combo, target) => runRealtime(reason, () => key(combo, target)),
    waitFor: (target, state = 'visible', options) =>
      runRealtime(reason, () => waitFor(target, state, options)),
    hold: ms => runRealtime(reason, () => hold(ms)),
    run: fn => runRealtime(reason, fn),
  });

  return {
    ...base,
    recorder,
    click,
    fill,
    select,
    key,
    waitFor,
    hold,
    mark,
    idle,
    realtime,
  };
}

export async function runCapabilitiesPreflight<Env>(
  capabilities: readonly Capability<any, any, any, any>[],
  ctx: CapabilityPreflightContext<Env>,
): Promise<void> {
  for (const capability of capabilities) {
    await capability.preflight?.(ctx);
  }
}

export async function collectCapabilitiesMetadata<Env>(
  capabilities: readonly Capability<any, any, any, any>[],
  ctx: CapabilityMetadataContext<Env>,
): Promise<Record<string, JsonValue>> {
  const merged: Record<string, JsonValue> = {};
  for (const capability of capabilities) {
    if (!capability.metadata) continue;
    const part = await capability.metadata(ctx);
    Object.assign(merged, part);
  }
  return merged;
}

export async function setupCapabilities<
  const Caps extends readonly Capability<any, any, any, any>[],
  Env,
>(
  capabilities: Caps,
  ctx: CapabilityRunContext<Env>,
): Promise<CapabilitiesHelpers<Caps>> {
  const helpers: Record<string, unknown> = {};
  for (const capability of capabilities) {
    if (!capability.setup) continue;
    const provided = await capability.setup(ctx);
    for (const [key, value] of Object.entries(provided)) {
      if (Object.hasOwn(helpers, key)) {
        throw new Error(
          `Capability "${capability.name}" tried to register duplicate run helper "${key}".`,
        );
      }
      helpers[key] = value;
    }
  }
  return helpers as CapabilitiesHelpers<Caps>;
}

export interface WebSceneApiConfig<
  F = undefined,
  Reg extends RegionInput<any, any> = EmptyRegionMap,
  Caps extends readonly Capability<any, any, any, any>[] = readonly [],
> {
  /** Target URL to open before `preflight` and `run` (can also be returned dynamically by `setup`). */
  readonly url?:
    | string
    | ((ctx: { readonly fixture: F; readonly root: string; readonly rehearse: boolean }) => string | Promise<string>)
    | undefined;
  readonly gotoOptions?: {
    readonly waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' | undefined;
    readonly timeout?: number | undefined;
  } | undefined;
  /** Tab matcher used when attaching to an existing Chromium window via `--cdp`. */
  readonly pageMatch?: string | RegExp | ((page: Page) => boolean) | undefined;
  /** Logical CSS viewport dimensions (defaults to `1280x720`). */
  readonly viewport?: { readonly width: number; readonly height: number } | undefined;
  /** Display scale factor (`1` or `2`; defaults to `2` for Retina capture). */
  readonly deviceScaleFactor?: 1 | 2 | undefined;
  /** Set `true` if the scene supports `--rehearse` dry runs. */
  readonly supportsRehearse?: boolean | undefined;
  /** Optional typed fixture JSON schema and default filename under `fixturesDir`. */
  readonly fixture?: FixtureSpec<F> | undefined;
  /** Named UI regions to track alongside automatic `[data-cut-region]` discovery (use `regions.only(...)` to disable discovery). */
  readonly regions?: Reg | undefined;
  /** Declarative code tracking (`monaco(...)`), custom observer, or `false`. */
  readonly code?: CodeSpec | undefined;
  /** Composable capability plugins adding regions, preflight checks, provenance metadata, and `run` helpers. */
  readonly use?: Caps | undefined;
  /** Presentation and pacing policy embedded into the take's `take.json`. */
  readonly policy?: PresentationPolicy | undefined;
  readonly metadata?: (ctx: {
    readonly fixture: F;
    readonly url?: string | undefined;
    readonly rehearse: boolean;
    readonly root: string;
  }) => Record<string, JsonValue> | Promise<Record<string, JsonValue>>;
  /**
   * Optional pre-navigation hook (e.g., start an ephemeral dev server on port `0`).
   * Return `{ url, cleanup }` (or a cleanup function) so Cut Studio navigates to `url`
   * and always tears down the server after recording finishes or fails.
   */
  readonly setup?: (
    ctx: WebSceneContext<F>,
  ) => Promise<void | (() => Promise<void>) | WebSceneSetupResult>;
  /** Readiness assertions executed after navigation and before frame recording begins. */
  readonly preflight?: (
    ctx: PrepareScene<EffectiveRegionId<never, Reg, Caps, true>, F>,
  ) => Promise<void>;
  /** Recorded scene performance executed while CDP screencast and DOM region sampling are active. */
  run(
    ctx: Scene<EffectiveRegionId<never, Reg, Caps, true>, F>
      & CapabilitiesHelpers<Caps>,
  ): Promise<void>;
}

export interface WebSnapshotApiConfig<
  F = undefined,
  Reg extends RegionInput<any, any> = EmptyRegionMap,
  Caps extends readonly Capability<any, any, any, any>[] = readonly [],
> {
  /** Target URL to open before `preflight` and `prepare` (can also be returned dynamically by `setup`). */
  readonly url?:
    | string
    | ((ctx: { readonly fixture: F; readonly root: string }) => string | Promise<string>)
    | undefined;
  readonly gotoOptions?: {
    readonly waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' | undefined;
    readonly timeout?: number | undefined;
  } | undefined;
  readonly pageMatch?: string | RegExp | ((page: Page) => boolean) | undefined;
  /** Logical CSS viewport dimensions (defaults to `1280x720`). */
  readonly viewport?: { readonly width: number; readonly height: number } | undefined;
  /** Display scale factor (`1` or `2`; defaults to `2` for Retina PNG capture). */
  readonly deviceScaleFactor?: 1 | 2 | undefined;
  /** Default playback duration in milliseconds for the still clip (defaults to `5000`). */
  readonly durationMs?: number | undefined;
  readonly fixture?: FixtureSpec<F> | undefined;
  /** Named UI regions to track alongside automatic `[data-cut-region]` discovery (use `regions.only(...)` to disable discovery). */
  readonly regions?: Reg | undefined;
  /** Declarative code tracking (`monaco(...)`), custom observer, or `false`. */
  readonly code?: CodeSpec | undefined;
  /** Composable capability plugins adding regions, preflight checks, provenance metadata, and `prepare` helpers. */
  readonly use?: Caps | undefined;
  readonly policy?: PresentationPolicy | undefined;
  readonly metadata?: (ctx: {
    readonly fixture: F;
    readonly url?: string | undefined;
    readonly root: string;
  }) => Record<string, JsonValue> | Promise<Record<string, JsonValue>>;
  /** Optional pre-navigation hook returning `{ url, cleanup }` or a cleanup callback. */
  readonly setup?: (
    ctx: WebSceneContext<F>,
  ) => Promise<void | (() => Promise<void>) | WebSceneSetupResult>;
  /** Readiness assertions executed after navigation and before `prepare`. */
  readonly preflight?: (
    ctx: PrepareScene<EffectiveRegionId<never, Reg, Caps, true>, F>,
  ) => Promise<void>;
  /** Optional page preparation steps executed right before capturing the Retina PNG still. */
  readonly prepare?: (
    ctx: PrepareScene<EffectiveRegionId<never, Reg, Caps, true>, F>
      & CapabilitiesHelpers<Caps>,
  ) => Promise<void>;
}

/**
 * High-level web scene and snapshot constructors with automatic `[data-cut-region]`
 * discovery, bound scene actions, editorial pacing modifiers, and composable capabilities.
 */
export const web = {
  scene<
    F = undefined,
    const Reg extends RegionInput<any, any> = EmptyRegionMap,
    const Caps extends readonly Capability<any, any, any, any>[] = readonly [],
  >(
    config: WebSceneApiConfig<F, Reg, Caps>,
  ): WebSceneDefinition {
    const capabilities = (config.use ?? []) as readonly Capability<any, any, any, any>[];
    const resolved = resolveRegions(config.regions, { dataRegions: true }, capabilities);
    const codeObserver = resolveCodeSpec(config.code, false);

    return defineWebScene<F>({
      url: config.url,
      gotoOptions: config.gotoOptions,
      pageMatch: config.pageMatch,
      viewport: config.viewport,
      deviceScaleFactor: config.deviceScaleFactor,
      supportsRehearse: config.supportsRehearse,
      fixture: config.fixture,
      selectors: resolved.selectors,
      dataRegions: resolved.dataRegions,
      extraBounds: resolved.extraBounds,
      disabledRegions: resolved.disabled,
      policy: config.policy,
      codeObserver,
      ...(config.setup ? { setup: config.setup } : {}),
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
          const prep = createPrepareScene<EffectiveRegionId<never, Reg, Caps, true>, F>(sceneCtx, resolved);
          await config.preflight(prep);
        }
      },
      async run(runCtx) {
        const scene = createScene<EffectiveRegionId<never, Reg, Caps, true>, F>(runCtx, runCtx.recorder, resolved);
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
    config: WebSnapshotApiConfig<F, Reg, Caps>,
  ): WebSnapshotDefinition {
    const capabilities = (config.use ?? []) as readonly Capability<any, any, any, any>[];
    const resolved = resolveRegions(config.regions, { dataRegions: true }, capabilities);
    const codeObserver = resolveCodeSpec(config.code, false);

    return defineWebSnapshot<F>({
      url: config.url,
      gotoOptions: config.gotoOptions,
      pageMatch: config.pageMatch,
      viewport: config.viewport,
      deviceScaleFactor: config.deviceScaleFactor,
      durationMs: config.durationMs,
      fixture: config.fixture,
      selectors: resolved.selectors,
      dataRegions: resolved.dataRegions,
      extraBounds: resolved.extraBounds,
      disabledRegions: resolved.disabled,
      policy: config.policy,
      codeObserver,
      ...(config.setup ? { setup: config.setup } : {}),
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
          const prep = createPrepareScene<EffectiveRegionId<never, Reg, Caps, true>, F>(sceneCtx, resolved);
          await config.preflight(prep);
        }
      },
      ...(config.prepare ? {
        async prepare(sceneCtx) {
          const prep = createPrepareScene<EffectiveRegionId<never, Reg, Caps, true>, F>(sceneCtx, resolved);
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
