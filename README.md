# Cut Studio

Reproducible demo recording, non-destructive cut editing, and deterministic 1×/2× Retina video export.

Cut Studio separates **immutable recorded evidence** (video or still capture, timestamped semantic events, tracked DOM bounds, and optional static code maps) from **non-destructive editorial cuts** (captions, tracked spotlights, eased punch-ins, code-range highlights, chapter cards, optional press rings, and honest 4× speed adjustments). Both the live browser preview and the offline FFmpeg renderer evaluate the exact same pure `Composition` model and SVG overlay renderer.

## Requirements

- Node.js `>= 22.18.0`
- For recording and offline MP4 export: `ffmpeg` (with `libx264`) and `ffprobe` on `PATH`, plus Playwright Chromium (`npx playwright-core install chromium --only-shell`)

## Quick start

```sh
# Open the bundled synthetic example in the local Studio UI (http://127.0.0.1:4178)
npx cut-studio studio

# Validate a cut and print its output dimensions and frame count
npx cut-studio validate example

# Export an MP4 and synchronized WebVTT sidecar
npx cut-studio export example --out ./example.mp4
```

Place a `cut-studio.config.ts` (or `.mts`, `.mjs`, `.js`) at your package or repository root so the CLI automatically discovers your project `root`, `defaultCut`, optional VS Code `stage` profiles, and named `scenes` (see [RFC 0001](https://github.com/wycats/cut-studio/blob/main/docs/rfcs/0001-project-and-scene-config.md)). You can override `--root <dir>` (`CUT_STUDIO_ROOT`), default cut (`CUT_STUDIO_CUT`), or `--config <path>` (`CUT_STUDIO_CONFIG`) at any time.

### CLI commands

```sh
cut-studio record <scene> [--cdp <url>] [--rehearse] [--fixture <name-or-path>] [--root <dir>] [--config <path>]
cut-studio scenes [--config <path>]
cut-studio cut init [cut] [pins...] [--force] [--root <dir>] [--config <path>]
cut-studio stage open <profile> <workspace> [--vsix <path>] [--port <port>] [--config <path>]
cut-studio stage status [profile] [--config <path>]
cut-studio stage close <profile> [--config <path>]
cut-studio studio [cut] [pins...] [--root <dir>] [--port <port>] [--config <path>]
cut-studio export [cut] [pins...] [--root <dir>] [--out <file.mp4>] [--config <path>]
cut-studio validate [cut] [--root <dir>] [--config <path>]
cut-studio takes [--root <dir>] [--sample] [--config <path>]
cut-studio vscode stage <open|status|close> ...   # zero-config fallback
```

## Package architecture

`cut-studio` ships four focused entry points with strict acyclic layering:

| Entry point | Environment | Purpose |
| --- | --- | --- |
| `cut-studio` | Pure (browser & Node) | Evidence v2 & Cut schemas, exact integer-tick `Composition` engine, target codec (`region`, `[<pane>:]lines:<start>[:<col>]-<end>[:<col>]`, single or simultaneous multi-target arrays), multi-pane `CodeMap`, still clip duration overrides, SVG overlay renderer, WebVTT formatter, read-only v1 take bridge. Zero Node/Playwright/FFmpeg deps. |
| `cut-studio/node` | Node.js | Project config & scene runner (`defineConfig`, `loadProjectConfig`, `runScene`), filesystem `openProject` store (ETag/409 optimistic concurrency, lazy media loading), local Studio HTTP server (`startStudio`), deterministic FFmpeg + Playwright exporter (`exportCut`, `openExportHost`). |
| `cut-studio/capture` | Node.js + Playwright | Ergonomic web video & snapshot scenes (`web.scene`, `web.snapshot`, `monaco`, `regions.only`, `defineCapability`), lower-level primitives (`defineWebScene`, `defineWebSnapshot`), `[data-cut-region]` bounds sampling (`dataRegionBounds`), shared fixture schemas (`baseFixtureSchema`, `domProbeSchema`, `loadFixture`), single- and multi-pane Monaco code-map extraction (`extractMonacoCodeMap`, `monacoCodeObserver`), CDP screencast capture (`cdpCapture`), constant-frame-rate PNG resampler (`Sequence`), `trustedClick`, and atomic v2 take writers (`recordTake`, `recordSnapshot`). |
| `cut-studio/vscode` | macOS + VS Code + Playwright | Ergonomic VS Code scenes & snapshots with built-in workbench regions (`vscode.scene`, `vscode.snapshot`, `vscodeWorkbenchRegions`), composable Copilot Chat capability (`copilotChat`), declarative stages (`defineVscodeStage`, `defineVscodeScene`, `defineVscodeSnapshot`, `workbenchSmokeScene`), Chat workbench helpers (`createChatWorkbench`, `chatSelectors`, `readCopilotVersion`), Command Palette helper (`runWorkbenchCommand`), low-level `createMacStage`, `workbenchCapture`, and VSIX inspection. |

## Project configuration

### Web application (`cut-studio.config.ts`)

```ts
import { monaco, web } from 'cut-studio/capture';
import { defineConfig } from 'cut-studio/node';

export default defineConfig({
  root: './.demo-takes',
  defaultCut: 'launch',
  producer: { name: 'acme-web', version: '1.0.0' },
  scenes: {
    'deploy-preview': web.scene({
      url: 'http://localhost:3000/deploys',
      // Or use setup() to start an ephemeral dev server on port 0 and return { url, cleanup }.
      regions: { controls: '#controls', confirm: '#confirm-card' },
      code: monaco({ file: 'deploy.ts' }),
      async preflight({ button, waitFor }) {
        await waitFor(button('Run build'), 'enabled');
      },
      async run({ button, label, region, click, fill, select, idle, realtime, hold, mark }) {
        await hold(150);
        await fill(label('Branch'), 'feat/preview');
        await select(label('Region'), 'iad1');
        await click(button('Run build'));
        await idle('preview-check').waitFor(region('confirm'), 'visible');

        const approval = realtime('approval');
        mark('approval-visible', 'Approve');
        await approval.click(button('Approve'));
        await approval.hold(300);

        mark('verified', 'Published');
      },
    }),
  },
});
```

`web.scene` captures `1280×720` at `2×` Retina by default (`deviceScaleFactor: 2`), skips hidden `regions` until they become visible, and exposes `button`, `link`, `text`, `label`, `role`, `testId`, `region`, and `css` target helpers (`label` matches non-exact by default for wrapped `<label><select>` controls; pass `{ exact: false }` on others as needed) alongside `click`, `fill`, `select`, `key`, `waitFor` (`'visible' | 'hidden' | 'enabled' | 'disabled' | 'attached' | 'detached'`), `hold`, `mark`, `idle`, and `realtime`. After recording, run `cut-studio studio` to open the latest takes immediately in the editor, or `cut-studio cut init && cut-studio validate` for headless workflows.

See [examples/web/record.ts](https://github.com/wycats/cut-studio/blob/main/examples/web/record.ts) for the lower-level `recordTake` API, [RFC 0002](https://github.com/wycats/cut-studio/blob/main/docs/rfcs/0002-snapshots-multipane-and-multitarget.md) for declarative diagram/editor snapshots, `[data-cut-region]` bounds sampling, multi-pane code maps, still clip duration overrides, and simultaneous multi-target spotlights/punches, and [RFC 0003](https://github.com/wycats/cut-studio/blob/main/docs/rfcs/0003-honest-pacing-defaults.md) for honest pacing defaults and post-recording speed adjustments.

### Multi-profile VS Code extension (`cut-studio.config.ts`)

```ts
import { defineConfig } from 'cut-studio/node';
import { defineVscodeStage, workbenchSmokeScene } from 'cut-studio/vscode';

export default defineConfig({
  root: './.demo-takes',
  defaultCut: 'release',
  producer: { name: 'acme-vscode' },
  stage: defineVscodeStage({
    storageRoot: '~/Library/Application Support/acme-vscode-demo',
    profiles: {
      marketplace: {
        defaultPort: 9322,
        vsix: { name: 'acme-vscode', publisher: 'acme' },
      },
      internal: {
        defaultPort: 9323,
        buildScope: 'internal-preview',
        proposedApiExtensions: ['acme.acme-vscode'],
        vsix: { name: 'acme-vscode', publisher: 'acme-internal' },
        policy: {
          disclosure: { text: 'Internal preview · Not in Marketplace', tint: 'preview' },
        },
      },
    },
  }),
  scenes: {
    'workbench-smoke': workbenchSmokeScene({ profile: 'marketplace' }),
  },
});
```

See [examples/vscode/smoke.ts](https://github.com/wycats/cut-studio/blob/main/examples/vscode/smoke.ts) for the lower-level `createMacStage` API.

## Evidence v2 directory format

Each immutable take lives at `<root>/takes/<scene>/<id>/` and is addressed by its pin `scene@id`:

- `take.json` — `schemaVersion: 2`, discriminated `media` (`video` with exact `frameCount` at 30 fps, or `still` with `durationMs`; `scale` `1` or `2`), generic `provenance`, and optional `policy` (e.g., locked `disclosure` badge and palette `tint`).
- `events.jsonl` — ordered semantic events (`marker`, `wait-start` / `wait-end`, `protect-start` / `protect-end`, `press`). Uninterrupted `wait` windows seed default 4× compression in new cuts; compressing across a `protect` window emits a `realtime-override` warning (or fails validation when `policy.pacing` is `'strict'`).
- `bounds.jsonl` — strictly increasing `{ tMs, boxes }` snapshots mapping target names to normalized `[0, 1]` rectangles.
- `code.json` (optional) — static code geometry in either single-pane (`mode: 'static'`, `lines:10:3-12:14`) or multi-pane (`mode: 'multi'`, `panes: { left, right }`, `left:lines:10-14`) form. Source text is optional; geometry-only code maps are supported.

Existing v1 takes using `provenance.json` remain readable transparently through the read-only compatibility bridge.

## Studio editor highlights

- **Stage-first editing:** Click captions, opening-card titles/subtitles, or unlocked boundary pills directly on the stage; hover below an active title to add a subtitle; click the empty bottom gutter to add a caption at the playhead.
- **Tracked targeting, multi-pane code & multi-target intervals:** Arm **Spotlight** or **Punch in** to pick tracked DOM/`[data-cut-region]` regions or drag across single- or multi-pane code (`code.json`), or pick symbols directly from the inspector. Shift-click regions/symbols, Shift-drag code panes, or click **+ Target** to highlight multiple regions or code ranges simultaneously (spotlights cut out every rect; punches frame their union box). For still clips, adjust **Duration (s)** in the inspector without re-capturing.
- **Optimistic concurrency:** External edits to `<root>/cuts/<name>.json` reload cleanly when the tab has no unsaved changes (saving pre-reload state in undo history), and surface explicit **Reload theirs** / **Overwrite with mine** actions on 409 conflict.
- **Keyboard shortcuts:** `Space` play/pause, `←`/`→` step one 30 fps output frame, `Esc` deselect/cancel, `Delete`/`Backspace` remove selected detail bar or focused filmstrip clip, `⌘/Ctrl+Z` undo, `⌘/Ctrl+Shift+Z` redo.

## Development

```sh
pnpm install
pnpm run build
pnpm run typecheck
pnpm run test
pnpm run test:render
```
