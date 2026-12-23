---
title: Interacting with the screen
category: Guides
---

# Interacting with the screen

Cut Studio's scene API (`web.scene`, `web.snapshot`, `vscode.scene`, `vscode.snapshot`) gives humans and coding agents a small, typed vocabulary for driving an app and recording editorial cues.

Every scene is built from four concepts:

1. **Targets:** locate elements on screen using real Playwright `Locator`s.
2. **Actions & waiting:** drive the app and synchronize on visible or enabled state.
3. **Default pacing intent:** tell Studio which spans should default to `4×` (`idle`) and which beats are intended for `1×` (`realtime`).
4. **Observations & capabilities:** declare tracked UI `regions`, Monaco `code` maps, and composable plugins via `use: [...]`.

## Complete example

Click any symbol below to inspect its inferred type or jump straight to its definition:

```ts twoslash
import { defineCapability, monaco, web } from 'cut-studio/capture';
import { defineConfig } from 'cut-studio/node';

const toastCapability = defineCapability({
  name: 'toast',
  regions: { toast: '[role="status"]' },
  setup({ page }) {
    return {
      toast: {
        locator: () => page.locator('[role="status"]'),
      },
    };
  },
});

export default defineConfig({
  root: './.demo-takes',
  scenes: {
    'deploy-approval': web.scene({
      url: 'http://localhost:3000',
      regions: {
        pipeline: '#pipeline',
        approval: '.approval-card',
      },
      code: monaco({ file: 'src/deploy.ts', includeText: false }),
      use: [toastCapability],
      async run({ button, text, region, click, idle, realtime, hold, mark, toast }) {
        const approve = button('Approve release');

        await hold(150);
        await click(button('Run checks'));
        await idle('verification').waitFor(approve, 'enabled');

        const approval = realtime('approval');
        await approval.hold(400);
        await approval.click(approve);
        await approval.waitFor(text('Published'));
        await approval.waitFor(toast.locator());
        await approval.hold(400);

        await region('approval').isVisible();
        mark('published', 'Published');
      },
    }),
  },
});
```

## 1. Targets (real Playwright `Locator`s)

Every target helper on the scene context returns a standard Playwright `Locator`. You can store them in variables, chain `.first()`, `.filter(...)`, or `.getByRole(...)`, and pass them to any action or wait:

| Helper | Resolution | Best used for |
| --- | --- | --- |
| `button(name, options?)` | `page.getByRole('button', { name, exact })` | Clicking or awaiting visible buttons (`exact: true` by default for strings; pass `{ exact: false }` or a `RegExp` for badged buttons) |
| `link(name, options?)` | `page.getByRole('link', { name, exact })` | Navigation links (`exact: true` by default for strings) |
| `text(content, options?)` | `page.getByText(content, { exact })` | Status text, headings, confirmations (`exact: true` by default for strings) |
| `label(content, options?)` | `page.getByLabel(content, { exact })` | Form inputs and `<select>` controls (`exact: false` by default so wrapped `<label>Name <select>...</select></label>` works with a plain string) |
| `role(ariaRole, name?, options?)` | `page.getByRole(ariaRole, ...)` | Tabs, dialogs, checkboxes, list items (`exact: true` by default for string names) |
| `testId(id)` | `page.getByTestId(id)` | Elements with explicit `data-testid` hooks |
| `css(selector)` | `page.locator(selector)` | Explicit CSS selector escape hatch |
| `region(id)` | Resolves a declared, host, capability, or `[data-cut-region]` region | Scoping clicks or waits inside a tracked region (e.g. `region('editor-right').getByRole('tab', { name: /test/ })`) |

All target methods are bound to the scene context so destructuring (`async run({ button, region, click })`) works directly. For anything outside these helpers, `page` (Playwright `Page`) and `context` (`BrowserContext`) are always available on the same context object.

## 2. Actions and synchronization

### Recorded actions (`run`)

| Action | Behavior |
| --- | --- |
| `await click(target)` | Performs a trusted pointer click, records `{ kind: 'press', x, y }` for optional press rings, and verifies recorder health. |
| `await fill(target, value)` | Fills an input or textarea while keeping recorder health checks active. |
| `await select(target, value)` | Selects one or more `<option>` entries on a `<select>` control by value, `{ label }`, or `{ index }` (no press ring) while keeping recorder health checks active. |
| `await key(combo, target?)` | Presses a keyboard shortcut (`'Enter'`, `'Escape'`, `'Meta+K'`) on `target` or the focused page. |
| `await hold(ms)` | Deliberate authored screen time (pauses in bounded increments with recorder health checks). Plays at `1×` by default unless wrapped in `idle` or sped up later in Studio. |
| `mark(name, label?)` | Records a named timeline anchor in `events.jsonl` that Studio can snap captions, spotlights, and punch-ins to. |

### Waiting (`waitFor`)

Synchronization is separate from pacing: calling `waitFor(...)` waits in ordinary recorded footage until you attach `idle(...)` or `realtime(...)`:

```ts
await waitFor(button('Approve'));               // visible (default)
await waitFor(button('Approve'), 'hidden');
await waitFor(button('Approve'), 'enabled');    // bounded polling for visible + enabled
await waitFor(button('Approve'), 'disabled');   // bounded polling for visible + disabled
await waitFor(button('Approve'), 'attached');
await waitFor(button('Approve'), 'detached');
```

All six states accept an optional `{ timeoutMs }` third argument (default `10_000` ms).

In `preflight` and snapshot `prepare`, the scene provides the same target helpers, `waitFor`, and uninstrumented `click`/`fill`/`select`/`key` without editorial pacing (`idle`, `realtime`, `hold`, `mark`), since snapshots capture a single state rather than a timed performance.

## 3. Default pacing intent: `idle` vs. `realtime`

Recording captures immutable footage alongside your pacing intent, while Studio lets you tweak final pacing afterward. Every frame exported above `1×` always renders a visible `4×` badge in the top gutter.

| Footage | Authoring | Default cut & Studio behavior |
| --- | --- | --- |
| **Ordinary** | Plain `click`, `fill`, `waitFor`, `hold` | Plays at `1×` by default; can be sped up to `4×` afterward in Studio (under default `'advisory'` pacing). |
| **Idle latency** | `idle(reason)` | Emits `wait-start` / `wait-end`. New cuts seed `4×` compression automatically; any removed portion stays available as a one-click `+ 4×` suggestion in Studio. |
| **Realtime beat** | `realtime(reason)` | Emits `protect-start` / `protect-end` to mark beats intended for `1×`. Speeding across it later succeeds with an explicit `realtime-override` warning in Studio and the CLI (or is hard-blocked when `policy: { pacing: 'strict' }` is set). |

### Single-operation and multi-step beats

`idle(reason)` and `realtime(reason)` return lightweight, reusable modifier handles that attach pacing directly to each awaited step:

```ts
// Single-operation idle wait
await idle('verification').waitFor(approve, 'enabled');

// Multi-step realtime beat (coalesces into one continuous protect window)
const approval = realtime('approval');
await approval.hold(500);
await approval.click(approve);
await approval.waitFor(text('Published'));
await approval.hold(500);
```

When consecutive operations run on a `realtime(reason)` handle with the same `reason` and no intervening events, Cut Studio automatically coalesces them into a single continuous `protect-start` → `protect-end` span in `events.jsonl`.

### Custom operations and safety guards

- **`.run(fn)` escape valve:** Wrap any capability method or raw Playwright sequence inside a pacing window:
  ```ts
  await idle('model').run(() => turn.waitForResponse({ expectText: /approval/i }));
  await realtime('command').run(() => workbench.command('View: Focus Second Editor Group'));
  ```
- **Uninterrupted `idle` invariant:** `idle(reason)` intentionally exposes only `.waitFor(...)` and `.run(...)` (not `.click()`), and calling `click()`, `fill()`, `select()`, `key()`, or `mark()` inside an active `idle(...)` throws immediately. Likewise, nesting `idle` and `realtime` throws rather than emitting ambiguous overlapping spans.

## 4. Observations: `regions` and `code: monaco(...)`

### Named UI regions

Regions are sampled continuously into `bounds.jsonl` in a single browser-side evaluation (~30 Hz) so Studio can spotlight or punch into named UI surfaces without manual keyframes.

Precedence from lowest to highest:

1. **Host & capability defaults** (e.g. VS Code workbench regions, `copilotChat()` regions)
2. **Automatic `[data-cut-region="<id>"]` discovery** (enabled by default in `web.scene` and `web.snapshot`)
3. **Explicit `regions` overrides** passed on the scene

To suppress a single inherited region, set it to `false`; to replace all defaults and disable `[data-cut-region]` discovery completely, use `regions.only({ ... })`:

```ts
regions: {
  sidebar: false,              // disable an inherited region (also removed from region() autocomplete)
  inspector: '.my-inspector',  // add or override a CSS-tracked region
}

// Or track exclusively these regions:
regions: regions.only({
  pipeline: '#pipeline',
  approval: '.approval-card',
})
```

### Built-in VS Code workbench regions

`vscode.scene` and `vscode.snapshot` track 21 semantic VS Code workbench surfaces out of the box with full TypeScript autocomplete on `region(...)`:

| Region ID | Surface |
| --- | --- |
| `workbench` | Entire VS Code workbench (`.monaco-workbench`) |
| `titlebar`, `command-center`, `statusbar` | Top window title bar, Command Center trigger, and bottom status bar |
| `activity-bar`, `sidebar`, `secondary-sidebar`, `explorer` | Activity bar, primary/secondary sidebars, and Explorer tree |
| `editor`, `editor-active`, `tabs`, `breadcrumbs` | Editor area, active editor group, tab strip, and breadcrumbs |
| `editor-left`, `editor-right` | Geometrically left and right editor groups in a 2-pane horizontal split |
| `editor-top`, `editor-bottom` | Geometrically top and bottom editor groups in a 2-pane vertical split |
| `panel`, `terminal`, `output`, `problems` | Bottom/side panel and active Terminal, Output, and Problems views |
| `quick-input` | Command Palette / Quick Input overlay |

Hidden or closed views are simply absent from frames where they aren't visible; they never cause capture errors unless you explicitly `await waitFor(region(...))` in `preflight`.

### Monaco code observation (`monaco(...)`)

Declare code line-geometry tracking with `code: monaco(options)`:

- **Web scenes:** opt in with `code: monaco()` (or `monaco({ file: 'src/deploy.ts' })`, `monaco({ panes: ['before', 'after'] })`).
- **VS Code scenes:** enabled by default; pass `code: monaco({ panes: ['impl', 'tests'] })` to customize or `code: false` to disable.
- **Privacy & redaction (`includeText: false`):** By default `includeText: true` stores line text alongside line geometry so Studio can display code previews and infer top-level symbol chips (`function`, `class`, `const`, etc.). When you pass `monaco({ includeText: false })`, Cut Studio still infers top-level `symbols` transiently before stripping `line.text` from `code.json`, so Studio still offers clickable symbol chips while keeping source text off disk. Pass `includeSymbols: false` as well if you want purely geometric line spans.

## 5. Composable capabilities (`use: [...]`)

Domain-specific helpers compose into any scene through capabilities passed in `use: [...]`.

### Built-in `copilotChat(options?)`

Import `copilotChat` from `cut-studio/vscode` and add it to `use: [...]`:

- **Contributes 5 regions:** `chat`, `chat-input`, `chat-response`, `chat-tool`, and `chat-confirmation` (automatically added to `region(...)` autocomplete).
- **Preflight readiness:** Verifies Copilot is installed on the stage, checks the expected `modelLabel` (from `copilotChat({ modelLabel })` or `fixture.modelLabel`, or `modelLabel: false` to opt out), and checks default permissions, empty draft, and no pending confirmations.
- **Bound `chat` helper in `run({ chat })`:**
  - `const turn = await chat.submit(prompt)` automatically records the pre-submission response count and submits the prompt.
  - `await turn.waitForResponse({ expectText?, minLength?, settleMs?, timeoutMs? })` waits for that turn's streamed response to settle.
  - `const card = await turn.waitForConfirmation({ match, expandCollapsed?, timeoutMs? })` returns a `ChatConfirmation` with `card.locator`, `await card.allow()`, and `await card.decline()`.

### Authoring your own capability (`defineCapability`)

Any reusable app or extension harness can be packaged with `defineCapability`:

```ts
import { defineCapability } from 'cut-studio/capture';

export const deployConsole = defineCapability({
  name: 'deploy-console',
  regions: {
    logs: '[data-testid="build-logs"]',
    banner: '[data-testid="deploy-banner"]',
  },
  async preflight({ page }) {
    await page.getByTestId('build-logs').waitFor();
  },
  metadata: () => ({ harness: 'deploy-console' }),
  setup({ page }) {
    return {
      console: {
        logs: () => page.getByTestId('build-logs'),
      },
    };
  },
});
```

Passing `use: [deployConsole]` merges its `regions`, runs its `preflight` before the scene's own `preflight`, attaches its provenance `metadata`, and injects its typed `setup` helpers directly into `run(...)` (and snapshot `prepare(...)`).

---

*Need direct access to `EvidenceRecorder` or custom capture hosts? The lower-level primitives `defineWebScene`, `defineWebSnapshot`, `defineVscodeScene`, `defineVscodeSnapshot`, `recordTake`, and `trustedClick` remain fully exported from `cut-studio/capture` and `cut-studio/vscode`.*
