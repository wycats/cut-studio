# Cut Studio

Reproducible demo recording, non-destructive cut editing, and deterministic 1×/2× Retina video export.

Cut Studio separates **immutable recorded evidence** (video or still capture, timestamped semantic events, tracked DOM bounds, and optional static code maps) from **non-destructive editorial cuts** (captions, tracked spotlights, eased punch-ins, code-range highlights, chapter cards, optional press rings, and honest 4× speed adjustments). One shared Rust core (`cut-studio-core`, compiled natively for the CLI/exporter and to WebAssembly for the Studio browser UI) drives both live preview and built-in H.264/MP4 export — with **no external `ffmpeg`, `ffprobe`, or headless Chromium required for Studio or export**.

## Installation

### Native `cut-studio` CLI (Studio, validation, stage management, export)

```sh
# Homebrew (macOS / Linux)
brew install wycats/tap/cut-studio

# Shell installer (macOS / Linux)
curl --proto '=https' --tlsv1.2 -LsSf https://github.com/wycats/cut-studio/releases/latest/download/cut-studio-cli-installer.sh | sh

# PowerShell installer (Windows)
powershell -ExecutionPolicy Bypass -c "irm https://github.com/wycats/cut-studio/releases/latest/download/cut-studio-cli-installer.ps1 | iex"
```

### Project-local Capture SDK (required only in repos that `record` scenes)

```sh
pnpm add -D cut-studio playwright-core
pnpm exec playwright-core install chromium --only-shell
```

Recording scenes requires Node.js `>= 22.18.0` and Playwright Chromium in the consumer repository. Opening Studio, validating cuts, managing VS Code stages, and exporting Retina MP4 videos run natively in the `cut-studio` binary with zero Node or FFmpeg dependencies.

## Quick start

```sh
# Open the bundled synthetic example in the local Studio UI (http://127.0.0.1:4178)
cut-studio studio

# Validate a cut and print its output dimensions and frame count
cut-studio validate example

# Export an MP4 and synchronized WebVTT sidecar
cut-studio export example --out ./example.mp4
```

Place a `cut-studio.toml` at your package or repository root so the CLI automatically discovers your project `root`, `default_cut`, optional VS Code `stage` profiles, and named `scenes` (see [RFC 0004](https://github.com/wycats/cut-studio/blob/main/docs/rfcs/0004-native-cli-wasm-core-and-media-engine.md) and the [0.2 → 0.3 migration guide](https://github.com/wycats/cut-studio/blob/main/docs/guides/migrating-to-0.3.md)). You can override `--root <dir>` (`CUT_STUDIO_ROOT`), default cut (`CUT_STUDIO_CUT`), or `--config <path>` (`CUT_STUDIO_CONFIG`) at any time.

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

## Architecture

| Component | Runtime | Purpose |
| --- | --- | --- |
| `cut-studio` CLI binary | Native Rust (macOS, Linux, Windows) | `cut-studio.toml` loader, `ProjectStore` (ETag/409 optimistic concurrency), embedded Studio UI HTTP server, macOS VS Code stage manager (native `.vsix` inspection, `.busy` lock, loopback CDP Do Not Disturb warming), built-in H.264/MP4 + `tiny-skia`/`parley` Geist media engine (`VideoToolbox` / `Media Foundation` / `openh264`), and `record` IPC supervisor. |
| `cut-studio` (npm `.`) | Pure JS/TS (browser & Node) | Evidence v2 & Cut schemas, exact integer-tick `Composition` engine, target codec, multi-pane `CodeMap`, still duration overrides, WebVTT formatter, read-only v1 take bridge. Also ships precompiled WASM under `cut-studio/wasm`. |
| `cut-studio/capture` (npm) | Node.js + Playwright | Declarative web video & snapshot scene authoring (`web.scene`, `web.snapshot`, `monaco`, `regions.only`, `defineCapability`), lower-level `defineWebScene` / `defineWebSnapshot`, `[data-cut-region]` bounds sampling, fixture schemas, single/multi-pane Monaco code-map extraction, `cdpCapture`, `trustedClick`, and the `cut-studio record` IPC worker. |
| `cut-studio/vscode` (npm) | Node.js + Playwright + VS Code | Declarative VS Code scenes & snapshots with 21 built-in workbench regions (`vscode.scene`, `vscode.snapshot`, `workbenchSmokeScene`), composable `copilotChat` capability, Chat workbench helpers, and `runWorkbenchCommand`. |

## Project configuration

### Web application (`cut-studio.toml` + scene module)

```toml
# cut-studio.toml
root = "./.demo-takes"
default_cut = "launch"

[producer]
name = "acme-web"
version = "1.0.0"

[scenes.deploy-preview]
file = "./scenes/deploy-preview.ts"
```

```ts
// scenes/deploy-preview.ts
import { monaco, web } from 'cut-studio/capture';

export default web.scene({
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
});
```

`web.scene` captures `1280×720` at `2×` Retina by default (`deviceScaleFactor: 2`), skips hidden `regions` until they become visible, and exposes `button`, `link`, `text`, `label`, `role`, `testId`, `region`, and `css` target helpers (`label` matches non-exact by default for wrapped `<label><select>` controls; pass `{ exact: false }` on others as needed) alongside `click`, `fill`, `select`, `key`, `waitFor` (`'visible' | 'hidden' | 'enabled' | 'disabled' | 'attached' | 'detached'`), `hold`, `mark`, `idle`, and `realtime`. After recording, run `cut-studio studio` to open the latest takes immediately in the editor, or `cut-studio cut init && cut-studio validate` for headless workflows.

See [examples/web/](https://github.com/wycats/cut-studio/tree/main/examples/web) for a complete runnable web example, [RFC 0002](https://github.com/wycats/cut-studio/blob/main/docs/rfcs/0002-snapshots-multipane-and-multitarget.md) for declarative snapshots and multi-target spotlights/punches, [RFC 0003](https://github.com/wycats/cut-studio/blob/main/docs/rfcs/0003-honest-pacing-defaults.md) for honest pacing defaults, and [RFC 0004](https://github.com/wycats/cut-studio/blob/main/docs/rfcs/0004-native-cli-wasm-core-and-media-engine.md) for the native CLI & media engine design.

### Multi-profile VS Code extension (`cut-studio.toml` + scene module)

```toml
# cut-studio.toml
root = "./.demo-takes"
default_cut = "release"

[producer]
name = "acme-vscode"

[stage.vscode]
storage_root = "~/.cache/acme-vscode-demo"

[stage.vscode.profiles.marketplace]
default_port = 9322
vsix = { name = "acme-vscode", publisher = "acme" }

[stage.vscode.profiles.internal]
default_port = 9323
build_scope = "internal-preview"
proposed_api_extensions = ["acme.acme-vscode"]
vsix = { name = "acme-vscode", publisher = "acme-internal" }

[stage.vscode.profiles.internal.policy.disclosure]
text = "Internal preview · Not in Marketplace"
tint = "preview"

[scenes.workbench-smoke]
file = "./scenes/workbench-smoke.ts"
profile = "marketplace"
```

```ts
// scenes/workbench-smoke.ts
import { workbenchSmokeScene } from 'cut-studio/vscode';

export default workbenchSmokeScene();
```

See [examples/vscode/](https://github.com/wycats/cut-studio/tree/main/examples/vscode) for a complete runnable VS Code example.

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
pnpm run build:wasm
pnpm run build
cargo test --workspace
pnpm run typecheck
pnpm run test
pnpm run test:render
```
