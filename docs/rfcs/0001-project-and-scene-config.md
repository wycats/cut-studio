---
title: "RFC 0001: Project and Scene Configuration"
category: RFCs
stage: recommended
---

# RFC 0001: Project and Scene Configuration

- **Status:** Accepted (pre-`0.1.0`)
- **Target repository:** `wycats/cut-studio`
- **Target entry points:** `cut-studio/node`, `cut-studio/capture`, `cut-studio/vscode`, `cut-studio` CLI

## Summary

This RFC adds a declarative project and scene configuration layer (`cut-studio.config.ts`) to `cut-studio`, moves the browser Monaco DOM extractor (`extractMonacoCodeMap` and `monacoCodeObserver`) into `cut-studio/capture`, and adds built-in VS Code Chat workbench helpers to `cut-studio/vscode`. Projects declare their artifact root, producer identity, optional VS Code stage profiles (including declarative VSIX checks and per-profile presentation policies), and named scenes in one typed TypeScript module.

The `cut-studio` CLI discovers `cut-studio.config.ts` automatically and runs `stage`, `record`, `studio`, `export`, `validate`, `takes`, and `scenes` directly against it. Consumers no longer maintain custom CLI wrappers, redundant JSON scene manifests, repetitive stage-attachment plumbing, or duplicated VS Code Chat DOM selectors.

## Motivation

Distilling `cut-studio` into four layers (`cut-studio`, `cut-studio/node`, `cut-studio/capture`, and `cut-studio/vscode`) separated the recording, composition, and export engine from any single product. When we migrated `vscode-vercel/packages/demo-studio` onto those primitives, however, the resulting "thin adapter" still required more than 500 lines of wiring across five source files and three JSON manifests before expressing any product behavior.

Part of that weight came from missing project-level configuration. Because `cut-studio`'s CLI had no concept of a project config, the consumer had to ship a 105-line CLI wrapper just to bind its artifact `root`, default cut name, stage profiles, and `record` subcommand. Another 180 lines across `stage.ts` and `recorder.ts` turned pure configuration data (stage storage paths, VS Code settings, profile ports, `{ name, publisher }` VSIX checks, and profile-to-`PresentationPolicy` rules) into imperative glue around `createMacStage`, `workbenchCapture`, `monacoCodeObserver`, and `recordTake`. Meanwhile, three `scenes/*.json` manifests declared `profile`, `requires`, and `until` fields that the TypeScript driver registry already hardcoded and cross-checked at runtime.

The rest of the boilerplate came from VS Code's own Chat UI. Roughly half of `drivers.ts` interacted with `.interactive-input-part`, `.interactive-response`, `.chat-confirmation-widget2`, and `.chat-tool-invocation-part` to check the selected model and permissions mode, submit prompts, wait for streaming responses to settle, expand collapsed tool calls, and click Allow or Decline on confirmations. None of those mechanics belong to a specific extension; every VS Code agent or Chat extension demo needs them.

Web application consumers hit a smaller version of the same gap. Recording a browser app in `examples/web/record.ts` still requires manually launching Chromium, opening a CDP session, constructing `cdpCapture`, assembling `provenance`, and nesting `try/finally` teardown blocks around a short Playwright script. Worse, `examples/web/record.ts` had to import `extractMonacoCodeMap` from `cut-studio/vscode` just to spotlight lines in a browser-embedded Monaco editor.

Landing this middle layer before `cut-studio@0.1.0` completes the library's public boundary. `cut-studio` owns project layout, stage lifecycle, browser and workbench attachment, fixture verification, provenance assembly, profile policy inheritance, and VS Code Chat ergonomics; consumer repositories own only their configuration and product-specific scene steps.

## Guide-Level Explanation

A `cut-studio` project begins with a `cut-studio.config.ts` file at the package or repository root. Because `cut-studio` targets Node `>=22.18.0`, the CLI imports `.ts` and `.mts` config files directly through Node's native type stripping, without a build step or external loader. Files loaded this way must use erasable TypeScript syntax and explicit `.ts` extensions on relative imports; CommonJS packages can name the file `cut-studio.config.mts`, and third-party imports from `node_modules` remain compiled JavaScript.

### Recording a web application

A web application with no VS Code dependency registers scenes built with `defineWebScene` from `cut-studio/capture`. Because `extractMonacoCodeMap` moves into `cut-studio/capture`, even browser apps embedding Monaco stay completely inside the web capture layer:

```ts
// cut-studio.config.ts
import { setTimeout as delay } from 'node:timers/promises';
import { defineWebScene, extractMonacoCodeMap, trustedClick } from 'cut-studio/capture';
import { defineConfig } from 'cut-studio/node';

export default defineConfig({
  root: './.demo-takes',
  defaultCut: 'launch',
  producer: { name: 'acme-web', version: '1.0.0' },
  scenes: {
    'deploy-preview': defineWebScene({
      url: 'http://localhost:3000/deploys',
      viewport: { width: 1280, height: 720 },
      selectors: {
        controls: '#controls',
        status: '#status',
        confirm: '#confirm-card',
      },
      codeObserver: page => extractMonacoCodeMap(page, { file: 'deploy.ts' }),
      async run({ page, recorder }) {
        await delay(150);
        await trustedClick(page.locator('#run-build'), recorder);
        recorder.mark('build-started', 'Build');
        recorder.waitStart('preview-check');

        await page.locator('#confirm-card').waitFor({ state: 'visible' });
        recorder.waitEnd();
        recorder.protectStart('approval');
        recorder.mark('approval-visible', 'Approve');
        await delay(200);

        await trustedClick(page.locator('#approve'), recorder);
        await page.locator('#status').getByText('Published preview.').waitFor();
        recorder.protectEnd();
        recorder.mark('verified', 'Published');
        await delay(150);
      },
    }),
  },
});
```

With that file in place, the standard CLI commands work without repeating `--root`, cut names, or wrapper scripts:

```bash
cut-studio record deploy-preview
cut-studio studio
cut-studio export
```

Running `cut-studio record deploy-preview` launches headless Chromium at Retina `2×` scale by default, runs any `setup` hook before navigating to `url`, runs `preflight` checks, executes `run(...)` inside `recordTake`, writes a v2 `take.json` carrying `producer` provenance, and tears down the browser cleanly. Passing `--cdp http://127.0.0.1:9222` attaches to an existing browser instead of launching a fresh one.

### Recording a VS Code extension with multiple profiles

A VS Code extension project adds a `stage` built with `defineVscodeStage` and registers scenes built with `defineVscodeScene` and `workbenchSmokeScene` from `cut-studio/vscode`. The stage configuration captures each isolated profile's port, settings, proposed API flags, VSIX identity check, and presentation policy as data:

```ts
// cut-studio.config.ts
import { defineConfig } from 'cut-studio/node';
import { defineVscodeStage, workbenchSmokeScene } from 'cut-studio/vscode';
import { blobConnectScene } from './src/scenes/blob.ts';
import { copilotGatewayScene } from './src/scenes/gateway.ts';

export default defineConfig({
  root: '../../.local/demo-takes',
  defaultCut: 'release',
  producer: { name: 'vscode-vercel' },
  stage: defineVscodeStage({
    storageRoot: '~/Library/Application Support/vscode-vercel-demo',
    settings: {
      'chat.tools.global.autoApprove': false,
      'chat.tools.eligibleForAutoApproval': {
        vercel_connect_blob_store: false,
        connectBlobStore: false,
      },
    },
    profiles: {
      marketplace: {
        defaultPort: 9322,
        vsix: { name: 'vscode-vercel', publisher: 'vercel' },
      },
      internal: {
        defaultPort: 9323,
        buildScope: 'internal-preview',
        proposedApiExtensions: ['wycats.vscode-vercel'],
        vsix: { name: 'vscode-vercel', publisher: 'wycats' },
        policy: {
          disclosure: {
            text: 'Internal preview · Not in Marketplace',
            tint: 'preview',
          },
        },
      },
    },
  }),
  scenes: {
    'workbench-smoke': workbenchSmokeScene({ profile: 'marketplace' }),
    'copilot-gateway': copilotGatewayScene,
    'blob-connect': blobConnectScene,
  },
});
```

Placing `policy` on the `internal` profile means every take recorded on that profile inherits the locked disclosure pill and preview tint automatically. Individual scenes cannot accidentally drop the internal-preview disclaimer, and newly added scenes get the same guarantee for free.

Each product scene then lives in a compact module that declares its fixture schema, DOM readiness requirements, and product steps. Here is `copilot-gateway`:

```ts
// src/scenes/gateway.ts
import { setTimeout as delay } from 'node:timers/promises';
import { baseChatFixtureSchema, defineVscodeScene, runWorkbenchCommand } from 'cut-studio/vscode';
import { z } from 'zod';

const gatewayFixtureSchema = baseChatFixtureSchema.extend({
  receipt: z.string().trim().min(1).max(160),
  prompt: z.string().trim().min(1).max(400).optional(),
  expectText: z.string().trim().min(1).max(160).optional(),
});

export const copilotGatewayScene = defineVscodeScene({
  profile: 'marketplace',
  requireVsix: true,
  chat: true,
  fixture: {
    name: 'gateway',
    schema: gatewayFixtureSchema,
    requires: ['account-active'],
  },
  metadata: ({ fixture }) => ({ modelId: fixture.modelId }),
  async run({ page, chat, recorder, fixture }) {
    const before = await chat.responseCount();
    const prompt = fixture.prompt
      ?? 'How should I set up private file uploads with Vercel Blob in this Next.js app?';

    await chat.submit(prompt, recorder);
    recorder.waitStart('model');
    await chat.waitForResponse(recorder, {
      afterCount: before,
      ...(fixture.expectText ? { expectText: fixture.expectText } : {}),
    });
    recorder.waitEnd();
    recorder.mark('state-change');
    await delay(1200);

    await runWorkbenchCommand(page, 'Vercel: Configure', recorder);
    recorder.protectStart('verification');
    recorder.mark('verification-started');

    const deadline = performance.now() + 15_000;
    while (performance.now() < deadline) {
      recorder.check();
      for (const frame of page.frames()) {
        if (frame === page.mainFrame() || !frame.url().startsWith('vscode-webview:')) continue;
        if (await frame.getByText(fixture.receipt, { exact: true }).isVisible()) {
          recorder.protectEnd();
          recorder.mark('verified', 'Verified');
          await delay(1500);
          return;
        }
      }

      await delay(200);
    }

    throw new Error('Expected Configure receipt was not visible');
  },
});
```

A write-capable scene like `blob-connect` opts into `supportsRehearse: true`, fails fast in `preflight` when live writes are not authorized, and uses `chat.waitForConfirmation` and `chat.decideConfirmation` while keeping its own safety invariants (`performBlob`) unit-testable in isolation:

```ts
// src/scenes/blob.ts
import { setTimeout as delay } from 'node:timers/promises';
import { baseChatFixtureSchema, defineVscodeScene } from 'cut-studio/vscode';
import { z } from 'zod';
import { performBlob, waitForDevelopmentReceipt } from './blob-safety.ts';

const blobFixtureSchema = baseChatFixtureSchema.extend({
  store: z.string().trim().min(1).max(160),
  storeId: z.string().trim().min(1).max(512),
  team: z.string().trim().min(1).max(160),
  teamId: z.string().trim().min(1).max(160),
  project: z.string().trim().min(1).max(160),
  projectId: z.string().trim().min(1).max(160),
  prompt: z.string().trim().min(1).max(400).optional(),
  authorizeDevelopmentWrite: z.boolean().default(false),
});

export const blobConnectScene = defineVscodeScene({
  profile: 'internal',
  requireVsix: true,
  chat: true,
  supportsRehearse: true,
  fixture: {
    name: 'linked-app-unused-store',
    schema: blobFixtureSchema,
    requires: ['account-active', 'kit-ready', 'store-unconnected'],
  },
  metadata: ({ fixture }) => ({ modelId: fixture.modelId }),
  async preflight({ fixture, rehearse }) {
    if (!rehearse && !fixture.authorizeDevelopmentWrite) {
      throw new Error('Development write not authorized; use --rehearse');
    }
  },
  async run({ chat, recorder, fixture, rehearse }) {
    let confirmationCard: Awaited<ReturnType<typeof chat.waitForConfirmation>> | undefined;

    await performBlob({
      async request() {
        await chat.submit(
          fixture.prompt ?? `Connect ${fixture.store} to Development for this app.`,
          recorder,
        );
        recorder.waitStart('model');
      },
      async review() {
        confirmationCard = await chat.waitForConfirmation(recorder, {
          match: card => card
            .filter({ hasText: /Connect (?:this )?Blob store/i })
            .filter({ hasText: fixture.store })
            .filter({ hasText: fixture.project })
            .filter({ hasText: fixture.team })
            .filter({ hasText: fixture.projectId })
            .filter({ hasText: fixture.teamId })
            .filter({ hasText: fixture.storeId })
            .filter({ hasText: 'Development' }),
        });
        recorder.waitEnd();
        recorder.protectStart('approval');
        recorder.mark('approval-visible', 'Approval');
        await delay(3500);
      },
      async decide(action) {
        if (!confirmationCard) throw new Error('Missing confirmation card');
        await chat.decideConfirmation(confirmationCard, action, recorder);
      },
      result: () => waitForDevelopmentReceipt(chat, recorder, fixture.store),
    }, recorder, fixture, rehearse);

    await delay(rehearse ? 1000 : 2000);
  },
});
```

With this configuration in place, `packages/demo-studio` deletes `cli.ts`, `stage.ts`, `recorder.ts`, `scene.ts`, and `scenes/*.json` altogether, and its `package.json` scripts call `cut-studio` directly:

```bash
cut-studio stage open internal /path/to/workspace --vsix ./extension.vsix
cut-studio record blob-connect --rehearse
cut-studio record blob-connect
cut-studio studio
cut-studio export
```

## Reference-Level Explanation

### Acyclic four-layer protocol

`cut-studio`'s four entry points currently form a strict directed acyclic graph: `core` has no environment dependencies, `node` and `capture` each build on `core`, `vscode` builds on `capture` and `core`, and `cli` sits above all four. Introducing project configuration and `runScene` preserves that graph so `cut-studio/node` never imports `cut-studio/capture` or `cut-studio/vscode` at runtime or in generated `.d.ts` files.

Instead of switching on scene kinds inside `cut-studio/node`, the Node layer defines minimal protocol interfaces (`StageDefinition`, `SceneDefinition`, and `SceneRuntimeContext`) and delegates execution polymorphically to the stage and scene objects returned by `cut-studio/capture` and `cut-studio/vscode`. At the same time, `extractMonacoCodeMap` and `monacoCodeObserver` move from `cut-studio/vscode` into `cut-studio/capture` (with re-exports kept in `cut-studio/vscode` for compatibility) because Monaco is a general browser DOM editor rather than a VS Code-only dependency.

| Entry point | Runtime boundary | Additions and moves in this RFC |
| --- | --- | --- |
| `cut-studio` | Pure, browser-safe | None |
| `cut-studio/node` | Node runtime (no `capture`/`vscode` imports) | `defineConfig`, `loadProjectConfig`, `resolveProjectPaths`, `runScene`, `ProjectConfig`, `SceneDefinition`, `StageDefinition`, `SceneRuntimeContext` |
| `cut-studio/capture` | Playwright / CDP (type-only import from `node`) | `defineWebScene`, `WebSceneDefinition`, `WebSceneConfig`, `WebSceneRunOverrides`, `FixtureSpec`, `domProbeSchema`, `baseFixtureSchema`, `loadFixture`, `extractMonacoCodeMap`, `monacoCodeObserver` |
| `cut-studio/vscode` | VS Code stage & workbench | `defineVscodeStage`, `VscodeStageDefinition`, `defineVscodeScene`, `VscodeSceneDefinition`, `VscodeSceneRunOverrides`, `workbenchSmokeScene`, `baseVscodeFixtureSchema`, `baseChatFixtureSchema`, `createChatWorkbench`, `chatSelectors`, `readCopilotVersion`, `runWorkbenchCommand` (plus re-exports of Monaco helpers) |

The protocol interfaces in `cut-studio/node` stay deliberately small:

```ts
// cut-studio/node
export interface StageProfileSummary {
  readonly defaultPort: number;
  readonly buildScope?: string | undefined;
  readonly policy?: PresentationPolicy | undefined;
}

export interface StageDefinition<P extends string = string> {
  readonly kind: string;
  readonly profiles: Readonly<Record<P, StageProfileSummary>>;
  openProfile(
    profile: P,
    workspace: string,
    options?: { configDir?: string; port?: number; vsix?: string },
  ): Promise<{ cdpUrl: string; pid: number }>;
  statusProfile(profile: P, options?: { configDir?: string }): Promise<{ cdpUrl: string; pid: number } | undefined>;
  closeProfile(profile: P, options?: { configDir?: string }): Promise<void>;
}

export interface SceneRuntimeContext {
  readonly sceneId: string;
  readonly configDir?: string | undefined;
  readonly root: string;
  readonly fixturesDir: string;
  readonly producer?: { readonly name: string; readonly version?: string } | undefined;
  readonly stage?: StageDefinition<any> | undefined;
  readonly cdp?: string | undefined;
  readonly rehearse: boolean;
  readonly fixtureOverride?: string | undefined;
}

export interface SceneDefinition<
  out P extends string = never,
  O extends Record<string, unknown> = Record<string, never>,
> {
  readonly kind: string;
  readonly profile?: P | undefined;
  readonly supportsRehearse?: boolean | undefined;
  readonly fixtureName?: string | undefined;
  readonly policy?: PresentationPolicy | undefined;
  execute(runtime: SceneRuntimeContext, overrides?: O): Promise<string>;
}
```

Because `SceneDefinition` is covariant in `P` (`out P`) and `WebSceneDefinition` instantiates `P = never`, `ProjectConfig` enforces profile membership statically through `NoInfer<P>` (available in TypeScript 5.9, which `cut-studio` already targets):

```ts
// cut-studio/node
export interface ProjectConfig<
  P extends string = never,
  S extends Record<string, SceneDefinition<NoInfer<P>, any>> = Record<string, SceneDefinition<NoInfer<P>, any>>,
> {
  /** Directory storing takes/, cuts/, exports/, and fixtures/. Resolved relative to config file. */
  root?: string;
  /** Default cut name when omitted on `studio`, `export`, or `validate`. Defaults to `'example'`. */
  defaultCut?: string;
  /** Directory storing fixture JSON files. Defaults to `join(effectiveRoot, 'fixtures')`. */
  fixturesDir?: string;
  /** Default producer block written into Evidence v2 `take.json`. */
  producer?: { name: string; version?: string };
  /** Optional stage definition (e.g. `defineVscodeStage(...)`). */
  stage?: StageDefinition<P>;
  /** Named scenes keyed by scene ID (validated by `NameSchema`). */
  scenes?: S;
}

export function defineConfig<
  P extends string = never,
  S extends Record<string, SceneDefinition<NoInfer<P>, any>> = Record<string, SceneDefinition<NoInfer<P>, any>>,
>(config: ProjectConfig<P, S>): ProjectConfig<P, S> {
  return config;
}
```

When `stage` is omitted, `P` defaults to `never`, so registering a VS Code scene without a stage fails at compile time. When `stage` declares profiles `'marketplace' | 'internal'`, TypeScript allows only scenes targeting `'marketplace'`, `'internal'`, or `never` (web scenes).

`loadProjectConfig` enforces the same invariants at runtime: every scene key and `defaultCut` must satisfy `NameSchema`, every scene declaring `profile` must reference a profile on `config.stage`, and any scene targeting a profile that defines `policy` must not declare a conflicting `scene.policy`. Failing fast on policy overlap avoids any ambiguity about whether a scene can weaken a mandatory channel disclosure.

### Config discovery and path resolution

Config modules must export their configuration as `export default defineConfig(...)`. When any CLI command runs, `loadProjectConfig` first checks `--config <path>` and `CUT_STUDIO_CONFIG` (resolved relative to `process.cwd()`), failing immediately if an explicitly requested file is missing or invalid.

When no explicit path is given, `loadProjectConfig` searches upward from `process.cwd()` for `cut-studio.config.ts`, `cut-studio.config.mts`, `cut-studio.config.mjs`, or `cut-studio.config.js`. If two candidate files exist in the same directory, loading fails with an ambiguity error so sibling configs never shadow each other silently. In each directory, config files are checked before `.git`, and upward traversal stops at that `.git` boundary (handling both normal repositories and git worktrees where `.git` is a file).

If no config file is found, `studio`, `export`, `validate`, `takes`, and `vscode stage` continue working in zero-config mode (`root = process.cwd()`, `defaultCut = 'example'`). Commands that depend on declared scenes or stage profiles (`record`, `scenes`, and `stage` without `vscode`) exit with an error pointing to `cut-studio.config.ts`.

Relative paths declared inside `cut-studio.config.ts` (`root`, `fixturesDir`, and `stage.storageRoot`) resolve relative to the directory containing the config file, with a leading `~/` in `storageRoot` expanding against `os.homedir()`. Path arguments and flags passed on the CLI (`--config`, `--root`, `--out`, `--vsix`, `<workspace>`, and path-form `--fixture`) always resolve relative to `process.cwd()`. Effective settings follow a single override hierarchy:

| Setting | Precedence |
| --- | --- |
| Project root | `--root` > `CUT_STUDIO_ROOT` > `config.root` > `process.cwd()` |
| Fixtures directory | `config.fixturesDir` > `join(effectiveRoot, 'fixtures')` |
| Default cut name | positional `[cut]` > `CUT_STUDIO_CUT` > `config.defaultCut` > `'example'` |
| Studio port | `--port` > `PORT` > `4178` |

### Declarative VS Code stage (`defineVscodeStage`)

`defineVscodeStage` wraps `createMacStage` into a `VscodeStageDefinition<P>` that implements `StageDefinition<P>`:

```ts
// cut-studio/vscode
export interface VsixIdentity {
  readonly name: string;
  readonly publisher: string;
}

export interface VscodeStageProfileConfig {
  readonly defaultPort: number;
  readonly proposedApiExtensions?: readonly string[];
  readonly settings?: Readonly<Record<string, unknown>>;
  /** Declarative VSIX `{ name, publisher }` check or custom validator function. */
  readonly vsix?: VsixIdentity | ((manifest: Record<string, unknown>, vsixPath: string) => void);
  /** Label recorded in `provenance.build.scope`. Defaults to the profile key. */
  readonly buildScope?: string;
  /** PresentationPolicy automatically attached to every take recorded on this profile. */
  readonly policy?: PresentationPolicy;
}

export interface VscodeStageDefinitionConfig<P extends string> {
  readonly storageRoot?: string;
  readonly appContentsPath?: string;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly profiles: Readonly<Record<P, VscodeStageProfileConfig>>;
}

export interface VscodeStageDefinition<P extends string = string> extends StageDefinition<P> {
  readonly kind: 'vscode';
  readonly appContentsPath: string;
  readonly settings?: Readonly<Record<string, unknown>> | undefined;
  readonly profiles: Readonly<Record<P, VscodeStageProfileConfig>>;
  validateVsix(profile: P, manifest: Record<string, unknown>, vsixPath?: string): void;
  create(options?: { configDir?: string; storageRoot?: string; host?: StageHost<P> }): DemoStage<P>;
}
```

Keeping the property name `appContentsPath` consistent with `MacStageConfig` avoids naming drift across `cut-studio/vscode`, while naming the stage directory `storageRoot` prevents confusion with `ProjectConfig.root`. When `vsix` is a `{ name, publisher }` object, `defineVscodeStage` compiles it into a strict `package.json` identity check; exposing `validateVsix(profile, manifest, vsixPath?)` allows consumer test suites to verify their VSIX rules directly without invoking `unzip` or `bin/code`.

To keep stage and recording tests hermetic without touching real macOS VS Code or live CDP sockets, `StageHost<P>` gains two optional hooks: `attach?(cdpUrl: string, browserPath: string): Promise<StageSession>` (defaulting to `connectWorkbench`), and an optional `bundledExtensions?: InstalledExtension[]` field on `StageHost.inspect(...)`. When a fake `StageHost` is supplied in tests, `readCopilotVersion` consults `handle.extensions` and `bundledExtensions` rather than falling back to the developer's `/Applications/Visual Studio Code.app`.

### Built-in VS Code Chat and workbench helpers (`cut-studio/vscode`)

`cut-studio/vscode` adds a `chat.ts` module encapsulating VS Code's built-in Chat DOM and interaction rhythms, with optional selector overrides so consumers can adapt quickly if an Insiders build changes a class name ahead of a `cut-studio` release:

```ts
export const chatSelectors = {
  chat: '.interactive-input-part',
  response: '.interactive-response',
  confirmation: ':is(.chat-confirmation-widget2, .chat-confirmation-widget)',
  tool: '.chat-tool-invocation-part',
} as const;

export interface ChatSelectorOverrides {
  chat?: string;
  response?: string;
  confirmation?: string;
  tool?: string;
}

export interface ChatSceneOptions {
  /** Override expected model label (`false` opts out of model picker verification). */
  modelLabel?: string | false;
  requireDefaultPermissions?: boolean;
  requireEmptyDraft?: boolean;
  requireNoPendingConfirmations?: boolean;
  selectors?: ChatSelectorOverrides;
}
```

`readCopilotVersion(handle, appResourcesDir?)` looks up `github.copilot-chat` in `handle.extensions` and falls back to `readBundledExtensionVersion(appResourcesDir, 'copilot')` (derived from `stage.appContentsPath` when run through `runScene`), returning `undefined` when neither is present.

`createChatWorkbench(page, selectorOverrides?)` returns a `ChatWorkbench` helper for preflight, prompt submission, streaming responses, and tool confirmations. `assertReady(options)` verifies the model picker matches `modelLabel` (by visible label text or `aria-label="Models, <modelLabel>"`), confirms default or manual permissions are active when `requireDefaultPermissions` is true (default), and rejects non-empty drafts or leftover visible confirmation cards with active Allow, Decline, or Skip buttons. `submit(prompt, recorder)` moves the pointer to `(0, 0)`, clicks the visible Monaco chat input via `trustedClick`, waits for focus, inserts `prompt`, calls `recorder.check()`, presses `Enter`, and records `recorder.mark('prompt-submitted', 'Prompt')`.

For streaming replies, `responseCount()` and `lastResponse()` inspect visible `.interactive-response` containers while `waitForResponse(recorder, { afterCount, expectText?, minLength?, settleMs?, timeoutMs? })` waits for completion. It polls until `responseCount() > afterCount`, checks `expectText` (substring or `RegExp`) or `minLength` (default `40`), confirms no Cancel or Stop button remains visible inside the chat input area, and requires the response text to stay unchanged for `settleMs` (default `800`). It calls `recorder.check()` on every poll and throws if `timeoutMs` (default `90_000`) elapses before the response settles, returning `{ locator, text }`.

For tool approvals, `waitForConfirmation(recorder, { match, expandCollapsed?, timeoutMs? })` scopes its base locator to `${tool} ${confirmation}:visible` inside `lastResponse()` so confirmations from earlier turns never false-match, polling up to `timeoutMs` (default `90_000`) for a card matching `match` (`string`, `RegExp`, or `(base: Locator) => Locator`). When `expandCollapsed` is true (default), it clicks any `"unfinished tool call"` disclosure button with Playwright's regular `.click()` rather than `trustedClick`, so expanding collapsed chrome never emits a bogus press ring. `decideConfirmation(card, action: 'Allow' | 'Decline', recorder)` then clicks the matching Allow or Decline/Skip button via `trustedClick` and waits for the card to hide.

Outside Chat, `src/vscode/workbench.ts` exports `runWorkbenchCommand(page, command: string, recorder, options?: { match?: RegExp })`. It calls `recorder.check()`, presses `F1`, fills `>${command}` into `.quick-input-widget input:visible` so VS Code's virtualized Quick Input list filters to the command, and clicks the matching `.monaco-list-row` via `trustedClick` (defaulting to an exact label match so shared prefixes do not trigger Playwright strict-mode collisions).

### Shared fixture schemas and DOM probes (`cut-studio/capture`)

Because both web and VS Code scenes validate JSON fixtures and check preflight DOM probes, `domProbeSchema`, `baseFixtureSchema`, `FixtureSpec`, and `loadFixture` live in `cut-studio/capture`:

```ts
// cut-studio/capture
export const domProbeSchema = z.strictObject({
  selector: z.string().trim().min(1).max(160),
  text: z.string().trim().min(1).max(160),
});

export const baseFixtureSchema = z.strictObject({
  checks: z.record(NameSchema, domProbeSchema).default({}),
});

export interface FixtureSpec<F> {
  /** Default fixture filename (without `.json`) inside `fixturesDir`. */
  readonly name: string;
  /** Zod schema validating the JSON fixture file. */
  readonly schema: z.ZodType<F>;
  /** Named DOM checks from `fixture.checks` that must match during preflight. */
  readonly requires?: readonly string[];
}
```

`cut-studio/vscode` extends `baseFixtureSchema` with `baseVscodeFixtureSchema` (adding `workspace: z.string().min(1)`) and `baseChatFixtureSchema` (adding `modelId` and `modelLabel`). When `--fixture <value>` is passed on the CLI, resolution is unambiguous because `NameSchema` excludes `/`, `\`, and `.`: values containing a path separator or ending in `.json` resolve relative to `process.cwd()`, while bare names validate against `NameSchema` and resolve inside `fixturesDir`.

### VS Code scenes (`defineVscodeScene`)

```ts
export interface VscodeScenePreflightContext<P extends string, F, Chat> {
  readonly page: Page;
  readonly session: StageSession;
  readonly handle: StageHandle<P>;
  readonly fixture: F;
  readonly chat: Chat;
  readonly rehearse: boolean;
  readonly root: string;
}

export interface VscodeSceneRunContext<P extends string, F, Chat>
  extends VscodeScenePreflightContext<P, F, Chat> {
  readonly recorder: EvidenceRecorder;
}

export interface VscodeSceneMetadataContext<P extends string, F> {
  readonly handle: StageHandle<P>;
  readonly fixture: F;
  readonly rehearse: boolean;
}

export interface VscodeSceneRunOverrides<P extends string = string> {
  readonly host?: CaptureHost;
  readonly encoder?: Encoder;
  readonly stageHost?: StageHost<P>;
  readonly stageRoot?: string;
  readonly stage?: DemoStage<P>;
  readonly session?: StageSession;
}

export interface VscodeSceneConfig<
  P extends string = string,
  F = undefined,
  C extends boolean | ChatSceneOptions | undefined = false,
> {
  readonly profile: P;
  readonly requireVsix?: boolean;
  readonly chat?: C;
  readonly supportsRehearse?: boolean;
  readonly fixture?: FixtureSpec<F>;
  readonly selectors?: Selectors;
  readonly policy?: PresentationPolicy;
  readonly codeObserver?: boolean | ((page: Page) => CodeObserver | Promise<CodeMap | undefined>);
  readonly metadata?: (ctx: VscodeSceneMetadataContext<P, F>) => Record<string, JsonValue>;
  readonly preflight?: (
    ctx: VscodeScenePreflightContext<P, F, C extends true | ChatSceneOptions ? ChatWorkbench : undefined>,
  ) => Promise<void>;
  run(
    ctx: VscodeSceneRunContext<P, F, C extends true | ChatSceneOptions ? ChatWorkbench : undefined>,
  ): Promise<void>;
}
```

Before touching CDP, `execute` rejects `--rehearse` if `supportsRehearse` is not `true`, resolves the stage (`overrides.stage ?? stageDef.create({ configDir: runtime.configDir, storageRoot: overrides.stageRoot, host: overrides.stageHost })`), and confirms `stage.status(scene.profile)` is open and matches `--cdp` when provided. It then enforces `requireVsix`, verifies Copilot is installed when `chat` is enabled, and loads and validates `fixture` (requiring `realpath(fixture.workspace) === handle.workspace` when `workspace` is present).

Next, `execute` attaches via `overrides.session ?? await stage.attach(handle.cdpUrl)` inside a `try/finally` that closes any session it opened. When running against a live workbench (rather than a unit test injecting a fake `CaptureHost` without a Playwright page), it checks `page.title() === basename(handle.workspace)` whenever the stage has not overridden `defaultStageSettings`'s `'window.title': '${rootName}'`, and waits for Do Not Disturb (`.codicon-bell-slash`). Tracked `selectors` automatically include resolved `chatSelectors` when `chat` is enabled, with `scene.selectors` merged on top.

Inside `recordTake`'s `preflight`, `execute` runs `chat.assertReady(...)` when `chat` is enabled (requiring an explicit `modelLabel` from `ChatSceneOptions.modelLabel` or `fixture.modelLabel` unless `modelLabel: false` opts out), verifies every DOM probe in `fixture.requires`, and calls `scene.preflight(ctx)` if provided. It invokes `recordTake` with `host: overrides.host ?? workbenchCapture(session)`, `codeObserver` defaulting to `monacoCodeObserver(session.page)` unless `codeObserver: false`, and `policy: profileConfig.policy ?? scene.policy`. Evidence v2 `provenance` combines `config.producer`, a `build` block from `profileConfig.buildScope ?? profile` and `handle.vsixSha256`, and `metadata` merging `scene.metadata?.(ctx)` with reserved `vscode` (`vscodeVersion`, optional `copilotVersion`) and `rehearse` keys (failing fast if `scene.metadata` attempts to overwrite either reserved key).

`workbenchSmokeScene({ profile, selectors? })` returns a ready-to-use `VscodeSceneDefinition<P>` preconfigured with `{ command, quick }` selectors, Quick Input dismissal preflight, opening Quick Access via `trustedClick`, typing `>View: Toggle`, dismissing with `Escape`, and marking `state-change` and `verified`.

### Web scenes (`defineWebScene`)

```ts
export interface WebSceneSetupResult {
  readonly url?: string;
  readonly cleanup?: () => Promise<void>;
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
  readonly host?: CaptureHost;
  readonly encoder?: Encoder;
}

export interface WebSceneConfig<F = undefined> {
  readonly url?: string | ((ctx: { readonly fixture: F; readonly root: string; readonly rehearse: boolean }) => string | Promise<string>);
  readonly gotoOptions?: { readonly waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit'; readonly timeout?: number };
  /** Matches an existing tab when attaching via `--cdp`. */
  readonly pageMatch?: string | RegExp | ((page: Page) => boolean);
  readonly viewport?: { readonly width: number; readonly height: number };
  /** Defaults to `2` (Retina) when launching Chromium. */
  readonly deviceScaleFactor?: 1 | 2;
  readonly supportsRehearse?: boolean;
  readonly fixture?: FixtureSpec<F>;
  readonly selectors?: Selectors;
  readonly policy?: PresentationPolicy;
  readonly codeObserver?: (page: Page) => CodeObserver | Promise<CodeMap | undefined>;
  readonly metadata?: (ctx: { readonly fixture: F; readonly url?: string; readonly rehearse: boolean }) => Record<string, JsonValue>;
  /** Runs BEFORE navigation: start local servers, install cookies/page.route, or call page.setContent. */
  readonly setup?: (ctx: WebSceneContext<F>) => Promise<void | (() => Promise<void>) | WebSceneSetupResult>;
  /** Runs AFTER navigation inside recordTake: post-hydration readiness checks. */
  readonly preflight?: (ctx: WebSceneContext<F>) => Promise<void>;
  run(ctx: WebSceneRunContext<F>): Promise<void>;
}
```

When `execute` runs a web scene, it first rejects `--rehearse` if `supportsRehearse` is not `true` and loads and validates `fixture` before launching a browser so malformed JSON fails immediately. By default it launches headless Chromium at `viewport` (`1280×720`) and `deviceScaleFactor` (`2`). When `--cdp <url>` is passed, it connects via `chromium.connectOverCDP` and selects an open tab via `pageMatch`. If `pageMatch` is omitted, it matches a string `url`'s origin or prefix, or attaches to the sole open tab when only one exists, failing with an actionable error if multiple unmatched tabs are open. Attached tabs retain their existing viewport and DPR (failing cleanly if fractional DPR is unsupported by `MediaScaleSchema`), and teardown only closes pages opened by `cut-studio` before disconnecting.

`setup(ctx)` runs before navigation so a scene can start an ephemeral local server (returning `{ url, cleanup }`), install auth cookies or `page.route` handlers, or call `page.setContent(html)` directly when `url` is omitted. If a URL is resolved from `setupResult.url` or `scene.url`, `execute` navigates with `gotoOptions` (default `{ waitUntil: 'load' }`), skipping redundant navigation when `--cdp` attached to a tab already at that URL so in-memory session state stays intact.

With the page ready, `execute` creates a CDP session and calls `recordTake` with `cdpCapture(page, cdp)` (or `overrides.host`) and `codeObserver` if provided. Inside `preflight`, it runs `fixture.requires` DOM probes followed by `scene.preflight(ctx)`. Evidence v2 `provenance` records `config.producer` alongside `scene.metadata?.(ctx)` and `rehearse: true` during rehearsals (rejecting reserved `'rehearse'` overwrites), while a `finally` block guarantees cleanup of `setup`'s teardown hook, the CDP session, and the browser or page.

### Unified CLI and programmatic runner

```text
Usage:
  cut-studio record <scene> [--cdp <url>] [--rehearse] [--fixture <name-or-path>] [--root <dir>] [--config <path>]
  cut-studio scenes [--config <path>]
  cut-studio stage open <profile> <workspace> [--vsix <path>] [--port <port>] [--config <path>]
  cut-studio stage status [profile] [--config <path>]
  cut-studio stage close <profile> [--config <path>]
  cut-studio studio [cut] [pins...] [--root <dir>] [--port <port>] [--config <path>]
  cut-studio export [cut] [pins...] [--root <dir>] [--out <file.mp4>] [--config <path>]
  cut-studio validate [cut] [--root <dir>] [--config <path>]
  cut-studio takes [--root <dir>] [--sample] [--config <path>]
  cut-studio vscode stage <open|status|close> ...   (zero-config fallback)
```

Calling `cut-studio stage status` without a profile checks every profile declared in `config.stage`; if one profile has a stale PID or unreachable CDP endpoint, the CLI prints status for all profiles (reporting the broken profile's error inline) before exiting non-zero. Calling `cut-studio scenes` prints each registered scene ID, its kind (`web` or `vscode:<profile>`), its default fixture name if any, and whether it supports `--rehearse`.

`cut-studio/node` also exports `loadProjectConfig(options)` and `runScene(config, sceneId, options)` so consumer tests and scripts can drive the exact same runner programmatically:

```ts
export async function runScene<
  P extends string,
  S extends Record<string, SceneDefinition<NoInfer<P>, any>>,
  K extends keyof S & string,
>(
  config: ProjectConfig<P, S>,
  sceneId: K,
  options?: {
    configDir?: string;
    root?: string;
    fixturesDir?: string;
    cdp?: string;
    rehearse?: boolean;
    fixture?: string;
    overrides?: S[K] extends SceneDefinition<any, infer O> ? O : never;
  },
): Promise<string>;
```

Because `overrides` is inferred from `S[K]`, web scene tests get typed `{ host?, encoder? }` overrides while VS Code scene tests get typed `{ host?, encoder?, stageHost?, stageRoot?, stage?, session? }` overrides. Consumer integration tests stay deterministic on real filesystems with typed fake hosts, and `cut-studio/node` remains completely decoupled from `capture` and `vscode`.

## Drawbacks

Importing `cut-studio.config.ts` executes project TypeScript inside Node, widening the CLI's trust boundary compared to reading pure JSON. That matches standard Node tooling (`vite.config.ts`, `vitest.config.ts`, `playwright.config.ts`), and `cut-studio` will document clearly that commands should run only inside trusted repositories while local fixture files under `fixturesDir` remain strictly schema-validated JSON data.

Hosting `chatSelectors` and `createChatWorkbench` inside `cut-studio/vscode` also means `cut-studio` takes on maintenance when VS Code changes Chat DOM structure or ARIA labels across releases. Supporting `ChatSelectorOverrides` gives teams an immediate escape hatch for Insiders drift, and maintaining those selectors in one library remains far cheaper than every extension repository patching copies of the same brittle locators.

Finally, holding `cut-studio@0.1.0` for this layer adds one more implementation cycle before the initial npm publish. Accepting that short delay avoids shipping a `0.1.0` whose first real consumers immediately have to build 300–500 lines of CLI, stage, and Chat glue around it.

## Rationale and Alternatives

### TypeScript configuration vs. JSON scene manifests

Earlier `demo-studio` split scene metadata into `scenes/*.json` and behavior into `src/drivers.ts`. Because every scene's `profile`, `requires`, and `until` also had to be known by the TypeScript driver to validate fixtures and enforce safety checks, the JSON manifests became a duplicate source of truth with no independent consumers.

Declaring scene metadata directly on `defineVscodeScene` and `defineWebScene` in TypeScript eliminates manifest-to-driver drift and catches invalid profile names or fixture types at compile time. Environment-specific data (local workspace paths, cloud resource IDs, and `authorizeDevelopmentWrite: false`) remains in untracked JSON files under `fixturesDir`, preserving a clean line between checked-in scene logic and local machine state.

### Placing `defineConfig` in `cut-studio/node` vs. a fifth subpath

An alternative was publishing a dedicated `cut-studio/config` entry point. Because config files always execute in Node alongside `defineWebScene` or `defineVscodeStage`, adding a fifth subpath would increase surface area without protecting a distinct runtime boundary. Keeping `defineConfig`, `loadProjectConfig`, and `runScene` in `cut-studio/node` behind polymorphic protocol interfaces preserves both the four-layer export map and its acyclic dependency graph.

### Hosting Chat helpers in `cut-studio/vscode` and Monaco extraction in `cut-studio/capture`

VS Code's Chat view, tool confirmations, model picker, and permissions indicator are part of VS Code's built-in workbench alongside Quick Input and Notifications, so keeping `chat.ts` inside `cut-studio/vscode` serves modern VS Code extension demos without multiplying packages or leaking VS Code concepts into `cut-studio` or `cut-studio/capture`. By contrast, Monaco editors appear widely in standalone web applications as well as VS Code, so relocating `extractMonacoCodeMap` and `monacoCodeObserver` into `cut-studio/capture` (while re-exporting them from `cut-studio/vscode`) lets web-only projects spotlight code without ever touching the VS Code layer.

### Attaching `policy` to stage profiles rather than only to scenes

Disclosures like `"Internal preview · Not in Marketplace"` describe the build channel running inside a stage profile, not an isolated script. Attaching `policy` to the stage profile ensures every take recorded against that profile, including smoke tests and newly added scenes, inherits the disclosure automatically and cannot silently omit it.

## Prior Art

Playwright (`playwright.config.ts`) and Vitest (`vitest.config.ts`) establish the Node ecosystem conventions this design follows: a typed `defineConfig` identity helper, upward config discovery bounded by the repository root, config-relative path resolution, and CLI flags overriding config defaults. Astro and Vite similarly keep their core package environment-neutral while adapter entry points plug into the central config via small typed factories.

## Future Possibilities

This RFC models `config.stage` as a single stage with named `profiles` (such as `marketplace` and `internal`), which covers every multi-profile VS Code setup we have encountered. If a future project needs both a VS Code stage and a second desktop stage (such as Cursor or a custom Electron host) in one repository, `config.stages` can be added alongside `config.stage` without breaking existing configurations.
