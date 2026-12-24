import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import type { BoundFrame, CodeMap, JsonValue, PresentationPolicy } from '../core/index.ts';
import type { SceneDefinition, SceneRuntimeContext } from '../node/config.ts';
import { cdpCapture, type CaptureHost, type Selectors } from './cdp.ts';
import type { CodeObserver } from './code.ts';
import { assertDomProbes, loadFixture, type FixtureSpec } from './fixtures.ts';
import { currentIpcRecordSink } from './ipc-client.ts';
import {
  recordSnapshot,
  recordTake,
  type EvidenceRecorder,
  type SnapshotCaptureResult,
} from './record.ts';
import type { Encoder } from './sequence.ts';

export type PageCodeObserver = (page: Page) => CodeObserver | Promise<CodeMap | undefined>;

export function toCodeObserver(
  observer: PageCodeObserver,
  page: Page,
): () => Promise<CodeMap | undefined> {
  return async () => {
    const result = observer(page);
    if ('observe' in result) {
      return result.observe();
    }

    return result;
  };
}

export interface WebSceneSetupResult {
  readonly url?: string | undefined;
  readonly cleanup?: (() => Promise<void>) | undefined;
}

export interface WebSceneContext<F> {
  readonly page: Page;
  readonly context: BrowserContext;
  readonly fixture: F;
  readonly rehearse: boolean;
  readonly root: string;
}

export interface WebSceneRunContext<F> extends WebSceneContext<F> {
  readonly recorder: EvidenceRecorder;
}

export interface WebSceneRunOverrides {
  readonly page?: Page | undefined;
  readonly host?: CaptureHost | undefined;
  readonly encoder?: Encoder | undefined;
}

export interface WebSceneConfig<F = undefined> {
  readonly url?:
    | string
    | ((ctx: { readonly fixture: F; readonly root: string; readonly rehearse: boolean }) => string | Promise<string>)
    | undefined;
  readonly gotoOptions?: {
    readonly waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' | undefined;
    readonly timeout?: number | undefined;
  } | undefined;
  readonly pageMatch?: string | RegExp | ((page: Page) => boolean) | undefined;
  readonly viewport?: { readonly width: number; readonly height: number } | undefined;
  readonly deviceScaleFactor?: 1 | 2 | undefined;
  readonly supportsRehearse?: boolean | undefined;
  readonly fixture?: FixtureSpec<F> | undefined;
  readonly selectors?: Selectors | undefined;
  readonly dataRegions?: boolean | undefined;
  readonly extraBounds?: ((page: Page) => Promise<BoundFrame['boxes']> | BoundFrame['boxes']) | undefined;
  readonly disabledRegions?: ReadonlySet<string> | undefined;
  readonly policy?: PresentationPolicy | undefined;
  readonly codeObserver?: PageCodeObserver | undefined;
  readonly metadata?: (ctx: {
    readonly fixture: F;
    readonly url?: string | undefined;
    readonly rehearse: boolean;
    readonly root: string;
  }) => Record<string, JsonValue> | Promise<Record<string, JsonValue>>;
  readonly setup?: (
    ctx: WebSceneContext<F>,
  ) => Promise<void | (() => Promise<void>) | WebSceneSetupResult>;
  readonly preflight?: (ctx: WebSceneContext<F>) => Promise<void>;
  run(ctx: WebSceneRunContext<F>): Promise<void>;
}

export type WebSceneDefinition = SceneDefinition<never, WebSceneRunOverrides>;

function matchesPage(
  page: Page,
  matcher: string | RegExp | ((page: Page) => boolean),
): boolean {
  if (typeof matcher === 'function') return matcher(page);
  if (matcher instanceof RegExp) return matcher.test(page.url());
  return page.url().startsWith(matcher);
}

function sameUrl(actual: string, expected: string): boolean {
  if (actual === expected) return true;
  try {
    return new URL(actual).href === new URL(expected).href;
  } catch {
    return false;
  }
}

async function selectAttachedPage(
  browser: Browser,
  config: { readonly pageMatch?: WebSceneConfig['pageMatch']; readonly url?: unknown },
): Promise<{ page: Page; context: BrowserContext; openedPage: boolean }> {
  const contexts = browser.contexts();
  const pages = contexts.flatMap(context => context.pages());

  if (config.pageMatch !== undefined) {
    const matched = pages.find(page => matchesPage(page, config.pageMatch!));
    if (matched) {
      return { page: matched, context: matched.context(), openedPage: false };
    }

    throw new Error('No open browser tab matched pageMatch on the attached --cdp endpoint.');
  }

  if (typeof config.url === 'string') {
    const exactOrPrefix = pages.find(page => sameUrl(page.url(), config.url as string) || page.url().startsWith(config.url as string));
    if (exactOrPrefix) {
      return { page: exactOrPrefix, context: exactOrPrefix.context(), openedPage: false };
    }

    try {
      const targetOrigin = new URL(config.url).origin;
      const byOrigin = pages.find(page => {
        try {
          return new URL(page.url()).origin === targetOrigin;
        } catch {
          return false;
        }
      });
      if (byOrigin) {
        return { page: byOrigin, context: byOrigin.context(), openedPage: false };
      }
    } catch {
      // Non-URL strings fall through to sole-tab check.
    }
  }

  if (pages.length === 1) {
    const sole = pages[0]!;
    return { page: sole, context: sole.context(), openedPage: false };
  }

  if (pages.length === 0) {
    const context = contexts[0] ?? await browser.newContext();
    const page = await context.newPage();
    return { page, context, openedPage: true };
  }

  throw new Error(
    `Attached --cdp browser has ${pages.length} open tabs and none matched. Configure pageMatch on the scene or close extra tabs.`,
  );
}

export function defineWebScene<F = undefined>(config: WebSceneConfig<F>): WebSceneDefinition {
  return {
    kind: 'web',
    supportsRehearse: config.supportsRehearse,
    fixtureName: config.fixture?.name,
    policy: config.policy,
    async execute(runtime: SceneRuntimeContext, overrides?: WebSceneRunOverrides): Promise<string> {
      if (runtime.rehearse && !config.supportsRehearse && !currentIpcRecordSink()) {
        throw new Error(`Scene "${runtime.sceneId}" does not support --rehearse.`);
      }

      const loadedFixture = config.fixture
        ? await loadFixture(config.fixture, runtime.fixturesDir, runtime.fixtureOverride)
        : undefined;
      const fixture = loadedFixture?.data as F;

      const scale = config.deviceScaleFactor ?? 2;
      const attached = runtime.cdp !== undefined;
      const ownedBrowser = !overrides?.page;
      const browser = ownedBrowser
        ? (attached
            ? await chromium.connectOverCDP(runtime.cdp!)
            : await chromium.launch({ args: [`--force-device-scale-factor=${scale}`] }))
        : undefined;

      let page: Page | undefined = overrides?.page;
      let openedPage = false;
      let cleanup: (() => Promise<void>) | undefined;

      try {
        let context: BrowserContext;
        if (page) {
          context = page.context();
        } else if (attached) {
          const selected = await selectAttachedPage(browser!, config);
          page = selected.page;
          context = selected.context;
          openedPage = selected.openedPage;
        } else {
          page = await browser!.newPage({
            viewport: config.viewport ?? { width: 1280, height: 720 },
            deviceScaleFactor: scale,
          });
          context = page.context();
          openedPage = true;
        }

        const sceneCtx: WebSceneContext<F> = {
          page,
          context,
          fixture,
          rehearse: runtime.rehearse,
          root: runtime.root,
        };

        let setupUrl: string | undefined;
        if (config.setup) {
          const setupResult = await config.setup(sceneCtx);
          if (typeof setupResult === 'function') {
            cleanup = setupResult;
          } else if (setupResult) {
            setupUrl = setupResult.url;
            cleanup = setupResult.cleanup;
          }
        }

        const resolvedUrl = setupUrl ?? (
          typeof config.url === 'function'
            ? await config.url({ fixture, root: runtime.root, rehearse: runtime.rehearse })
            : config.url
        );

        if (resolvedUrl !== undefined) {
          const alreadyThere = attached && !openedPage && sameUrl(page.url(), resolvedUrl);
          if (!alreadyThere) {
            const gotoOptions = {
              waitUntil: config.gotoOptions?.waitUntil ?? 'load',
              ...(config.gotoOptions?.timeout !== undefined ? { timeout: config.gotoOptions.timeout } : {}),
            };
            await page.goto(resolvedUrl, gotoOptions);
          }
        }

        const sceneMetadata = config.metadata
          ? await config.metadata({ fixture, url: resolvedUrl, rehearse: runtime.rehearse, root: runtime.root })
          : undefined;
        if (sceneMetadata && Object.hasOwn(sceneMetadata, 'rehearse')) {
          throw new Error('Scene metadata cannot use reserved key "rehearse".');
        }

        const metadata: Record<string, JsonValue> = {
          ...(sceneMetadata ?? {}),
          ...(runtime.rehearse ? { rehearse: true } : {}),
        };

        const cdp = overrides?.host ? undefined : await context.newCDPSession(page);
        try {
          const host = overrides?.host ?? cdpCapture(page, cdp!, {
            dataRegions: config.dataRegions,
            extraBounds: config.extraBounds,
            disabledRegions: config.disabledRegions,
          });
          return await recordTake({
            root: runtime.root,
            scene: runtime.sceneId,
            host,
            ...(overrides?.encoder ? { encoder: overrides.encoder } : {}),
            selectors: config.selectors ?? {},
            async preflight() {
              await assertDomProbes(page!, fixture, config.fixture?.requires);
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
              ...(Object.keys(metadata).length ? { metadata } : {}),
            },
            ...(config.policy ? { policy: config.policy } : {}),
            ...(config.codeObserver ? { codeObserver: toCodeObserver(config.codeObserver, page) } : {}),
          });
        } finally {
          await cdp?.detach();
        }
      } finally {
        try {
          await cleanup?.();
        } finally {
          if (attached && openedPage && page) {
            await page.close().catch(() => undefined);
          }
          if (ownedBrowser && browser) {
            await browser.close();
          }
        }
      }
    },
  };
}

export interface WebSnapshotRunOverrides {
  readonly page?: Page | undefined;
  readonly capture?: (() => Promise<SnapshotCaptureResult>) | undefined;
}

export interface WebSnapshotConfig<F = undefined> {
  readonly url?:
    | string
    | ((ctx: { readonly fixture: F; readonly root: string }) => string | Promise<string>)
    | undefined;
  readonly gotoOptions?: {
    readonly waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' | undefined;
    readonly timeout?: number | undefined;
  } | undefined;
  readonly pageMatch?: string | RegExp | ((page: Page) => boolean) | undefined;
  readonly viewport?: { readonly width: number; readonly height: number } | undefined;
  readonly deviceScaleFactor?: 1 | 2 | undefined;
  readonly durationMs?: number | undefined;
  readonly fixture?: FixtureSpec<F> | undefined;
  readonly selectors?: Selectors | undefined;
  /** Defaults to `true` so `[data-cut-region="<id>"]` elements are captured automatically. */
  readonly dataRegions?: boolean | undefined;
  readonly extraBounds?: ((page: Page) => Promise<BoundFrame['boxes']> | BoundFrame['boxes']) | undefined;
  readonly disabledRegions?: ReadonlySet<string> | undefined;
  readonly policy?: PresentationPolicy | undefined;
  readonly codeObserver?: PageCodeObserver | undefined;
  readonly metadata?: (ctx: {
    readonly fixture: F;
    readonly url?: string | undefined;
    readonly root: string;
  }) => Record<string, JsonValue> | Promise<Record<string, JsonValue>>;
  readonly setup?: (
    ctx: WebSceneContext<F>,
  ) => Promise<void | (() => Promise<void>) | WebSceneSetupResult>;
  readonly preflight?: (ctx: WebSceneContext<F>) => Promise<void>;
  readonly prepare?: (ctx: WebSceneContext<F>) => Promise<void>;
}

export type WebSnapshotDefinition = SceneDefinition<never, WebSnapshotRunOverrides>;

export function defineWebSnapshot<F = undefined>(
  config: WebSnapshotConfig<F>,
): WebSnapshotDefinition {
  return {
    kind: 'web:snapshot',
    fixtureName: config.fixture?.name,
    policy: config.policy,
    async execute(runtime: SceneRuntimeContext, overrides?: WebSnapshotRunOverrides): Promise<string> {
      if (runtime.rehearse) {
        throw new Error(`Snapshot scene "${runtime.sceneId}" does not support --rehearse.`);
      }

      const loadedFixture = config.fixture
        ? await loadFixture(config.fixture, runtime.fixturesDir, runtime.fixtureOverride)
        : undefined;
      const fixture = loadedFixture?.data as F;

      if (overrides?.capture && !overrides.page) {
        const sceneMetadata = config.metadata
          ? await config.metadata({
              fixture,
              url: typeof config.url === 'string' ? config.url : undefined,
              root: runtime.root,
            })
          : undefined;

        return recordSnapshot({
          root: runtime.root,
          scene: runtime.sceneId,
          capture: overrides.capture,
          durationMs: config.durationMs,
          provenance: {
            ...(runtime.producer ? {
              producer: {
                name: runtime.producer.name,
                ...(runtime.producer.version !== undefined ? { version: runtime.producer.version } : {}),
              },
            } : {}),
            ...(sceneMetadata && Object.keys(sceneMetadata).length ? { metadata: sceneMetadata } : {}),
          },
          ...(config.policy ? { policy: config.policy } : {}),
        });
      }

      const scale = config.deviceScaleFactor ?? 2;
      const attached = runtime.cdp !== undefined;
      const ownedBrowser = !overrides?.page;
      const browser = ownedBrowser
        ? (attached
            ? await chromium.connectOverCDP(runtime.cdp!)
            : await chromium.launch({ args: [`--force-device-scale-factor=${scale}`] }))
        : undefined;

      let page: Page | undefined = overrides?.page;
      let openedPage = false;
      let cleanup: (() => Promise<void>) | undefined;

      try {
        let context: BrowserContext;
        if (page) {
          context = page.context();
        } else if (attached) {
          const selected = await selectAttachedPage(browser!, config);
          page = selected.page;
          context = selected.context;
          openedPage = selected.openedPage;
        } else {
          page = await browser!.newPage({
            viewport: config.viewport ?? { width: 1280, height: 720 },
            deviceScaleFactor: scale,
          });
          context = page.context();
          openedPage = true;
        }

        const sceneCtx: WebSceneContext<F> = {
          page,
          context,
          fixture,
          rehearse: false,
          root: runtime.root,
        };

        let setupUrl: string | undefined;
        if (config.setup) {
          const setupResult = await config.setup(sceneCtx);
          if (typeof setupResult === 'function') {
            cleanup = setupResult;
          } else if (setupResult) {
            setupUrl = setupResult.url;
            cleanup = setupResult.cleanup;
          }
        }

        const resolvedUrl = setupUrl ?? (
          typeof config.url === 'function'
            ? await config.url({ fixture, root: runtime.root })
            : config.url
        );

        if (resolvedUrl !== undefined) {
          const alreadyThere = attached && !openedPage && sameUrl(page.url(), resolvedUrl);
          if (!alreadyThere) {
            const gotoOptions = {
              waitUntil: config.gotoOptions?.waitUntil ?? 'load',
              ...(config.gotoOptions?.timeout !== undefined ? { timeout: config.gotoOptions.timeout } : {}),
            };
            await page.goto(resolvedUrl, gotoOptions);
          }
        }

        const sceneMetadata = config.metadata
          ? await config.metadata({ fixture, url: resolvedUrl, root: runtime.root })
          : undefined;

        return await recordSnapshot({
          root: runtime.root,
          scene: runtime.sceneId,
          page,
          ...(overrides?.capture ? { capture: overrides.capture } : {}),
          selectors: config.selectors ?? {},
          dataRegions: config.dataRegions ?? true,
          extraBounds: config.extraBounds,
          disabledRegions: config.disabledRegions,
          durationMs: config.durationMs,
          async preflight() {
            await assertDomProbes(page!, fixture, config.fixture?.requires);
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
            ...(sceneMetadata && Object.keys(sceneMetadata).length ? { metadata: sceneMetadata } : {}),
          },
          ...(config.policy ? { policy: config.policy } : {}),
          ...(config.codeObserver ? { codeObserver: toCodeObserver(config.codeObserver, page) } : {}),
        });
      } finally {
        try {
          await cleanup?.();
        } finally {
          if (attached && openedPage && page) {
            await page.close().catch(() => undefined);
          }
          await browser?.close();
        }
      }
    },
  };
}
