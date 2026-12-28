---
title: "RFC 0004: Native CLI, WASM Core, and Built-in Media Engine"
category: RFCs
stage: recommended
---

# RFC 0004: Native CLI, WASM Core, and Built-in Media Engine

- **Status:** Accepted
- **Target repository:** `wycats/cut-studio`
- **Target entry points:** `cut-studio` native CLI, `cut-studio-core` (Rust + WASM), `cut-studio-media`, `cut-studio` npm Capture SDK (`cut-studio`, `cut-studio/capture`, `cut-studio/vscode`), Studio UI

## Summary

This RFC re-architects `cut-studio` around a clean boundary between Rust and TypeScript. Deterministic domain logic, project and stage operations, the Studio HTTP server, and a built-in H.264/MP4 media and overlay engine move into a single native `cut-studio` binary distributed via `cargo-dist`, with the core engine compiled to WebAssembly for Studio UI and JavaScript consumers. Static project configuration moves from `cut-studio.config.ts` to `cut-studio.toml`, so opening Studio, validating cuts, managing VS Code stages, and exporting Retina MP4 videos run natively with zero Node runtime, zero external `ffmpeg` or `ffprobe`, and zero headless Chromium.

TypeScript stays where browser and Playwright semantics earn it: a lean project-local `cut-studio` npm package for authoring scene scripts (`cut-studio/capture`, `cut-studio/vscode`), and the browser Studio UI consuming `cut-studio-core` through WebAssembly.

Before this RFC, every command evaluates a TypeScript config file under Node `>=22.18.0`, and `export` launches headless Chromium alongside `ffmpeg`:

```ts
// Before: cut-studio.config.ts (evaluated in Node for every CLI command)
import { web } from 'cut-studio/capture';
import { defineConfig } from 'cut-studio/node';

export default defineConfig({
  root: './.takes',
  defaultCut: 'release-tour',
  producer: { name: 'acme-web', version: '1.0.0' },
  scenes: {
    'deploy-preview': web.scene({
      url: 'http://localhost:3000/projects/demo',
      async run({ button, click, text, idle, realtime }) {
        await click(button('Deployments'));
        await click(button('Create preview'));
        await idle('deploy').waitFor(text('Preview ready'), 'visible');
        await realtime('approval').click(button('Approve rollout'));
      },
    }),
  },
});
```

After this RFC, static project metadata lives in `cut-studio.toml`, executable scene scripts live in their own TypeScript modules, and every non-recording command runs directly in the native binary:

```toml
# After: cut-studio.toml (parsed natively by the `cut-studio` binary)
root = "./.takes"
default_cut = "release-tour"

[producer]
name = "acme-web"
version = "1.0.0"

[scenes.deploy-preview]
file = "./scenes/deploy-preview.ts"
```

```ts
// scenes/deploy-preview.ts (invoked only by `cut-studio record deploy-preview`)
import { web } from 'cut-studio/capture';

export default web.scene({
  url: 'http://localhost:3000/projects/demo',
  async run({ button, click, text, idle, realtime }) {
    await click(button('Deployments'));
    await click(button('Create preview'));
    await idle('deploy').waitFor(text('Preview ready'), 'visible');
    await realtime('approval').click(button('Approve rollout'));
  },
});
```

```bash
# Installed once as a native tool (`brew install wycats/tap/cut-studio` or cargo-dist installer)
cut-studio record deploy-preview   # Rust supervisor + project-local Node Capture SDK over IPC
cut-studio studio                  # Standalone native HTTP server + embedded Studio UI
cut-studio export                  # Standalone native H.264/MP4 + tiny-skia/parley export
```

## Motivation

Today `cut-studio` (`0.2.0`) ships as an npm package targeting Node `>=22.18.0`, delegating media encoding and verification to ambient `ffmpeg` and `ffprobe` binaries on `PATH`, and launching Playwright's headless Chromium during `export` to screenshot SVG overlays into PNG files on disk. That stack was a pragmatic starting point when extracting the project from a TypeScript repository, yet four concrete problems emerge as soon as people adopt it across repositories and CI pipelines.

First, machine-level workflows inherit JavaScript project friction. Opening Studio to review a cut, validating a cut in CI, inspecting recorded takes, managing isolated macOS VS Code stages, and exporting a final MP4 are all machine-tool operations over immutable take directories and JSON manifests. Requiring a repository's package manager, Node `>=22.18.0`, a system `ffmpeg` build with `libx264`, and Playwright's Chromium browser binary just to run `cut-studio studio` or `cut-studio export` turns routine review and CI rendering into an environment-setup exercise.

Second, the current export and ingest pipelines are fragile and heavy on temporary disk I/O. During recording, `Sequence` in `src/capture/sequence.ts` writes or hardlinks one PNG file per 30 fps frame into `<temp>/frames/%d.png`, shells out to `ffmpeg` to encode `capture.mp4`, probes the result with `ffprobe`, and deletes the frame directory.

During export, `openExportHost` in `src/node/chromium.ts` spins up headless Chromium with a `1280×721` viewport (an extra transparent guard row so opaque opening-card PNGs remain RGBA and avoid reinitializing FFmpeg's concat graph mid-stream), rasterizes each frame's SVG to `.render-*/<n>.png`, and rasterizes `capture.svg` stills in another Chromium tab. `src/node/export.ts` then opens one `-i` input stream per `FrameRun` inside an FFmpeg `-filter_complex` pipeline, adding `-threads 1` on single-frame transition crops to keep FFmpeg from spawning a decoder thread pool per frame. All of this machinery exists to produce a silent 30 fps constant-frame-rate H.264 MP4.

Third, overlay typography relies on character-class heuristics that drift subtly from real font metrics. In `src/core/overlay.ts`, three separate formulas estimate text dimensions without font metrics: `label()` divides available width by character count, the boundary pill estimates width as `0.68 * chars + 2`, and `lineWidth()` approximates line wrapping using five character-class buckets (`0.32` for narrow glyphs like `i` and `l`, `0.65` for lowercase, `0.82` for uppercase and digits, `1.1` for `m`/`w` and everything else). Because real variable Geist glyph advances and kerning pairs differ from those estimates, Studio's live browser rendering and exported frames can wrap or scale near boundaries in ways the heuristics never predict.

Fourth, storing static project configuration in `cut-studio.config.ts` couples every command to a JavaScript runtime. In `src/node/config.ts`, `loadProjectConfig()` executes `import(pathToFileURL(configPath).href)` via Node's native TypeScript stripping for every invocation of `studio`, `export`, `validate`, `takes`, `cut init`, `scenes`, and `stage`. Only `record` needs to run user TypeScript scene scripts, yet every read-only and rendering command pays the cost and trust boundary of executing arbitrary project code.

## Guide-Level Explanation

### Splitting the system by semantic responsibility

The problems above share one cause: `cut-studio` currently asks Node, Playwright, and `ffmpeg` to act as a single general-purpose runtime across four very different jobs. Separating those jobs by what each substrate is actually good at gives a much cleaner architecture.

Rust owns everything that benefits from deterministic execution, standalone distribution, and direct access to memory and OS media frameworks. At the center sits `cut-studio-core`, a single Rust crate holding the Evidence v2 and Cut v1 schemas (`TakeManifest`, `CutManifest`, `PresentationPolicy`, `EvidenceEvent`, `BoundFrame`, `CodeMap`), exact tick-based timeline math (`TICKS_PER_MS = 12`, `TICKS_PER_FRAME = 400`), `compose`, `initialClip`, `editableTrimLimits`, `planFrames`, `realtime-override` and `mixed-build` diagnostics, WebVTT formatting, target and geometry projection, and typed `OverlayScene` layout computed against real Geist font metrics.

Compiling `cut-studio-core` natively powers the CLI and exporter; compiling the exact same crate to WebAssembly (`cut-studio-wasm`) drives Studio UI and JavaScript SDK callers without duplicating timeline rules across languages.

Alongside the core sits `cut-studio-media`, a built-in native media and 2D rendering engine shared by both recording ingest and cut export. It encodes and decodes H.264 through OS hardware encoders where available (macOS VideoToolbox via pure-Rust `objc2-*` bindings and Windows Media Foundation via the `windows` crate) with a bundled `openh264` software fallback for Linux, CI, and portable decoding. Pure-Rust MP4 demuxing (`re_mp4`) and fast-start muxing (`muxide`), SIMD Lanczos3 crop/zoom scaling (`fast_image_resize`), and direct 2D rasterization of `OverlayScene` (`tiny-skia`, `parley`, `swash`, `wuff`) remove every external dependency on `ffmpeg`, `ffprobe`, and Chromium.

The `cut-studio` native CLI binary packages `cut-studio-core`, `cut-studio-media`, the project store (with optimistic concurrency `ETag` and `If-Match` handling), the local Studio HTTP server (with embedded Studio UI assets and the 29.4 KB variable Geist WOFF2 font), the macOS isolated VS Code stage manager, and the recording supervisor into one native executable installed via `cargo-dist`.

TypeScript stays strictly where JavaScript and browser DOM semantics earn their keep. The project-local Capture SDK (`cut-studio` npm package) provides `cut-studio/capture` and `cut-studio/vscode` for user-authored Playwright scene scripts, Monaco code observers, and VS Code Chat workbench helpers. Keeping that SDK inside the consumer's `package.json` preserves editor autocomplete, TypeScript type checking against scene fixtures and regions, lockfile pinning, and direct imports from the consumer's own repository.

Studio UI (`packages/studio-ui/`, moved from `src/studio-ui/`) likewise remains a browser application for scrubbing `<video>`, dragging timeline handles, inspecting clips, and editing captions, boundary badges, and chapter titles directly on stage. It loads `cut-studio-core` via WebAssembly and projects `OverlayScene` into interactive DOM SVG.

### Walking through `deploy-preview` and an `internal-preview` VS Code stage

To see how the pieces work together in practice, consider a repository (`acme-vscode`) that records both a web scene (`deploy-preview`, familiar from RFC 0003) and a VS Code extension walkthrough on an `internal-preview` stage profile.

#### 1. Declaring project layout, stage profiles, and scenes in `cut-studio.toml`

The repository keeps static project metadata in `cut-studio.toml` at the repository root and puts each executable scene in its own TypeScript module:

```toml
root = "./.takes"
default_cut = "release-tour"
fixtures_dir = "./fixtures"

[producer]
name = "acme-vscode"
version = "1.4.0"

[stage.vscode]
storage_root = "~/.cache/acme-vscode-stage"

[stage.vscode.settings]
"chat.tools.global.autoApprove" = false

[stage.vscode.profiles.marketplace]
default_port = 9322
vsix = { name = "acme-vscode", publisher = "acme" }

[stage.vscode.profiles.internal-preview]
default_port = 9323
build_scope = "internal-preview"
proposed_api_extensions = ["acme.acme-vscode"]
vsix = { name = "acme-vscode", publisher = "acme-preview" }

[stage.vscode.profiles.internal-preview.policy.disclosure]
text = "Internal preview · Not in Marketplace"
tint = "preview"

[scenes.deploy-preview]
file = "./scenes/deploy-preview.ts"

[scenes.preview-walkthrough]
file = "./scenes/preview-walkthrough.ts"
profile = "internal-preview"
fixture = "linked-workspace"
rehearse = true

[scenes.preview-walkthrough.policy]
pacing = "strict"
```

Notice how cleanly responsibilities separate here. `cut-studio stage open internal-preview ./demo-workspace --vsix ./preview.vsix` reads `cut-studio.toml` directly in Rust, validates `extension/package.json` inside the `.vsix` ZIP archive against `{ name = "acme-vscode", publisher = "acme-preview" }`, checks macOS's 103-byte Unix socket path limit for `user-data`, merges `defaultStageSettings` with `[stage.vscode.settings]`, launches the isolated VS Code instance, and drives the Do Not Disturb Command Palette flow over loopback CDP. None of that requires Node, npm, or Playwright.

Meanwhile, `scenes/deploy-preview.ts` and `scenes/preview-walkthrough.ts` remain ordinary TypeScript modules checked by the repository's own `tsc` and pinned to the repository's `cut-studio` and `playwright-core` versions in `package.json`. Each field has a single owner: `cut-studio.toml` owns project metadata (`profile`, `policy`, `rehearse`, default `fixture` name), while the scene module owns executable behavior and typed fixture validation:

```ts
// scenes/preview-walkthrough.ts
import { copilotChat, vscode } from 'cut-studio/vscode';
import { LinkedWorkspaceFixtureSchema } from './fixtures.ts';

export default vscode.scene({
  use: [copilotChat()],
  fixture: {
    schema: LinkedWorkspaceFixtureSchema,
    requires: ['linked-project'],
  },
  async run({ chat, button, click, idle, realtime, fixture, profile }) {
    await chat.submit(`Preview changes for ${fixture.projectName} (${profile})`);
    await idle('agent-plan').waitFor(button('Apply changes'), 'visible');
    await realtime('approval').click(button('Apply changes'));
  },
});
```

#### 2. Recording across the Rust supervisor and Node Capture SDK

When the author runs `cut-studio record deploy-preview`, the native binary acts as the supervisor:

1. It discovers and validates `cut-studio.toml`, resolves `<root>/takes/deploy-preview/`, and creates an atomic `.recording-<uuid>` staging directory.
2. It starts the built-in H.264 ingest session in `cut-studio-media`, ready to accept timestamped compositor frames and quantize them directly into a 30 fps CFR `capture.mp4` in memory (avoiding per-frame PNG writes to disk).
3. It spawns Node in the project workspace with the Capture SDK's worker entry point, passing the resolved module path (`./scenes/deploy-preview.ts`), scene configuration, and a dedicated local IPC channel (leaving `stdout` and `stderr` free for scene logs and error diagnostics).
4. The Capture SDK imports `scenes/deploy-preview.ts`, launches or attaches to Chromium via Playwright, streams screencast frames and sampled `BoundFrame`, `EvidenceEvent`, and `CodeMap` records over the IPC channel, and sends `commit` once `run()` finishes.
5. The Rust supervisor finalizes `capture.mp4`, validates every timestamp and schema invariant through `cut-studio-core`, merges the effective `PresentationPolicy` (such as `internal-preview`'s mandatory disclosure combined with `preview-walkthrough`'s `pacing = "strict"`), writes `take.json`, `events.jsonl`, `bounds.jsonl`, and optional `code.json`, and atomically renames the staging directory to `<root>/takes/deploy-preview/<uuid>`.

For a VS Code scene like `cut-studio record preview-walkthrough --rehearse`, the supervisor also checks the `internal-preview` stage handle up front, acquires the profile's `.busy` lock for the duration of the recording, confirms the CDP endpoint is live, passes the full stage handle and effective profile settings (`cdpUrl`, `browserPath`, `workspace`, `appContentsPath`, `vsixSha256`, `vscodeVersion`, `extensions`, `bundledExtensions`, `buildScope`, `settings`) to the worker in the `config` handshake so the worker can attach lock-free, and rejects `--rehearse` immediately if the scene declaration in `cut-studio.toml` does not enable `rehearse = true`.

#### 3. Reviewing in Studio and exporting natively without Node, `ffmpeg`, or Chromium

Once takes are recorded, the repository no longer needs Node, `playwright-core`, Chromium, or `ffmpeg` to edit or render cuts. A teammate checking out the takes, or a CI runner building release artifacts, installs only the `cut-studio` binary and runs:

```bash
cut-studio cut init release-tour
cut-studio studio release-tour
cut-studio validate release-tour
cut-studio export release-tour --out ./dist/release-tour.mp4
```

`cut-studio studio` serves the embedded Studio UI and `/geist.woff2` from inside the binary, streams `capture.mp4` with HTTP `Range` support, and enforces optimistic concurrency via `ETag` and `If-Match`. In the browser, Studio loads the WASM build of `cut-studio-core` so timeline scrubbing, `4×` trim limits, `realtime-override` diagnostics, and `OverlayScene` layout execute the exact same Rust code as the exporter.

When `cut-studio export` runs, `cut-studio-media` demuxes `capture.mp4` with `re_mp4`, decodes frames via `openh264`, applies SIMD Lanczos3 crop and zoom transitions with `fast_image_resize`, rasterizes each distinct `OverlayScene` in memory with `tiny-skia` + `parley` + `swash` using the embedded variable Geist font, composites the overlay over the scaled video frame, encodes H.264 through VideoToolbox (macOS), Media Foundation (Windows), or `openh264` (Linux/CI), muxes a fast-start MP4 (`ftyp → moov → mdat`) via `muxide`, and atomically writes both `release-tour.mp4` and `release-tour.vtt`.

#### 4. Edge cases and failure modes

Three failure paths illustrate how the boundary behaves when something goes wrong.

Suppose a developer updates the global `cut-studio` binary via Homebrew while working in an older branch whose `node_modules/cut-studio` speaks an older IPC protocol version. During the initial `hello` handshake, the supervisor compares its supported protocol range against the worker's reported `protocolVersion`, aborts before launching Chromium or creating partial take files, and prints an actionable error naming both versions and whether to upgrade the project's `cut-studio` package or switch CLI versions.

In another common case, a contributor clones the repository on a fresh laptop without running `pnpm install` (or on a machine without Node installed). Running `cut-studio studio`, `cut-studio validate`, `cut-studio takes`, `cut-studio stage status`, and `cut-studio export` all succeed natively. Running `cut-studio record deploy-preview` detects that `node` or the project's `cut-studio` SDK worker cannot be resolved, removes the empty `.recording-*` staging directory, and explains how to install the project's JS dependencies before recording.

Finally, suppose a scene in `cut-studio.toml` declares `profile = "internal"` when `[stage.vscode.profiles]` defines `internal-preview`, or declares `policy.disclosure` on a scene whose profile already mandates a disclosure. Because `cut-studio-core` validates `cut-studio.toml` on load (applying the same `NameSchema` and `mergePresentationPolicy` rules established in RFC 0001 and RFC 0003), `cut-studio scenes`, `cut-studio stage status`, and `cut-studio record` fail immediately with a precise TOML-level diagnostic listing the configured profiles or conflicting policy field before spawning any child process.

## Reference-Level Explanation

### Workspace layout and crate boundaries

`wycats/cut-studio` remains a single repository housing both a Cargo workspace and a pnpm workspace so schema changes, WASM bindings, Studio UI, and Capture SDK updates ship atomically in one pull request and test suite:

```text
wycats/cut-studio/
  Cargo.toml
  crates/
    cut-studio-core/     # Pure Rust: schemas, ticks, compose, targets, OverlayScene + Geist metrics
    cut-studio-media/    # Native media: H264Encoder/Decoder, re_mp4, muxide, fast_image_resize, tiny-skia/parley
    cut-studio-wasm/     # wasm-bindgen surface exposing cut-studio-core to Studio UI and npm SDK
    cut-studio-cli/      # Single native binary: CLI, cut-studio.toml, ProjectStore, Studio HTTP, stage, IPC supervisor
  packages/
    cut-studio/          # Lean npm package: WASM core re-exports, capture/ (Playwright/CDP), vscode/ (Chat/workbench), IPC worker
    studio-ui/           # Browser Studio app built with esbuild and embedded into cut-studio-cli at compile time
  sample/                # Bundled studio@example synthetic take embedded into cut-studio-cli
```

Dependency direction remains strictly acyclic:

| Component | Target runtime | Depends on |
| --- | --- | --- |
| `cut-studio-core` | Native Rust & `wasm32-unknown-unknown` | Pure Rust crates + embedded Geist font metrics |
| `cut-studio-media` | Native Rust (macOS, Linux, Windows) | `cut-studio-core`, OS codec bindings, `openh264`, `re_mp4`, `muxide`, `fast_image_resize`, `tiny-skia`, `parley`, `swash`, `wuff`, `resvg` (static `capture.svg` stills only) |
| `cut-studio-wasm` | Browser & Node WASM | `cut-studio-core` |
| `cut-studio-cli` | Native binary (`cargo-dist`) | `cut-studio-core`, `cut-studio-media`, embedded `studio-ui` + `sample` + `geist.woff2` |
| `cut-studio` (npm) | Project-local Node + Playwright | `cut-studio-wasm` (precompiled `.wasm`), `playwright-core` |
| `studio-ui` | Browser DOM | `cut-studio-wasm` |

The previous `cut-studio/node` entry point and npm `"bin"` script are retired as part of this pre-1.0 architecture cutover, because the native `cut-studio` binary replaces the Node CLI, `ProjectStore`, Studio HTTP server, `openExportHost`, and `ffmpeg` orchestration. Likewise, `cut-studio/capture` and `cut-studio/vscode` narrow to declarative scene authoring (`web.*`, `vscode.*`, `extractMonacoCodeMap`, `monacoCodeObserver`, `trustedClick`, and VS Code Chat/workbench helpers) invoked through the `cut-studio record` IPC worker, retiring standalone `recordTake()`, `recordSnapshot()`, `defineVscodeStage()`, and `createMacStage()`.

`cut-studio-core` retains read-only Evidence v1 (`provenance.json`, currently `src/core/legacy-v1.ts`) loading so teams with pre-v2 takes on disk can continue inspecting, editing, and exporting them seamlessly.

### Project configuration (`cut-studio.toml`)

This RFC makes a clean pre-1.0 cutover from `cut-studio.config.ts` to `cut-studio.toml`. Static configuration no longer embeds executable JavaScript, which lets the native CLI load project metadata in microseconds without invoking Node.

#### Schema

```toml
# Optional artifact root for takes/, cuts/, exports/, and default fixtures/.
# Resolved relative to the directory containing cut-studio.toml.
root = "./.takes"

# Default cut name when omitted on `studio`, `export`, `validate`, or `cut init`.
# Defaults to "default" when cut-studio.toml is present, or "example" in zero-config mode.
default_cut = "release-tour"

# Optional fixture JSON directory. Defaults to "<effective_root>/fixtures".
fixtures_dir = "./fixtures"

[producer]
name = "acme-vscode"
version = "1.4.0"

[stage.vscode]
storage_root = "~/.cache/acme-vscode-stage"
app_contents_path = "/Applications/Visual Studio Code.app/Contents"

[stage.vscode.settings]
"chat.tools.global.autoApprove" = false

[stage.vscode.profiles.internal-preview]
default_port = 9323
build_scope = "internal-preview"
proposed_api_extensions = ["acme.acme-vscode"]
vsix = { name = "acme-vscode", publisher = "acme-preview" }

[stage.vscode.profiles.internal-preview.settings]
"workbench.statusBar.visible" = true

[stage.vscode.profiles.internal-preview.policy.disclosure]
text = "Internal preview · Not in Marketplace"
tint = "preview"

[stage.vscode.profiles.internal-preview.policy]
pacing = "advisory"

[scenes.deploy-preview]
file = "./scenes/deploy-preview.ts"
fixture = "deploy"
rehearse = false

[scenes.deploy-preview.policy]
pacing = "advisory"
```

All unknown keys are rejected (`#[serde(deny_unknown_fields)]`) so typos such as `defaultCut` or `fixturesDir` fail loudly with the line and column number. Every scene key, stage profile key, and `default_cut` must satisfy `NameSchema` (`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$`).

Imperative `validateVsix` callbacks from RFC 0001 are replaced by declarative `vsix` tables on `[stage.vscode.profiles.<name>]`. The `vsix` table matches `name` and `publisher` (and optionally a semver prefix or exact `version`) against `extension/package.json` read directly from the `.vsix` ZIP archive. Projects with bespoke build-manifest rules can still validate their `.vsix` in their own build script before calling `cut-studio stage open`.

Every field has a single source of truth across `cut-studio.toml` and scene TypeScript modules so authors never duplicate metadata between files. `cut-studio.toml` exclusively owns `file`, `profile`, `policy`, `rehearse`, and the default `fixture` name. Scene module files export a single scene definition as `export default web.scene(...)`, `export default web.snapshot(...)`, `export default vscode.scene(...)`, or `export default vscode.snapshot(...)`, owning executable capture options (`url`, `viewport`, `selectors`, `dataRegions`, `codeObserver`, `fixture: { schema, requires }`, `prepare`, and `run`). The supervisor passes the resolved `profile` and `rehearse` flags into `run()` on the runtime context, and the TypeScript factories drop the redundant `profile`, `policy`, `supportsRehearse`, and `fixture.name` options.

#### Discovery, precedence, and policy merging

Config discovery mirrors `findConfigFile` in `src/node/config.ts`:

1. If `--config <path>` or `CUT_STUDIO_CONFIG` is set, resolve it relative to the current working directory and fail if missing or invalid.
2. Otherwise walk upward from the current working directory checking for `cut-studio.toml` before `.git` in each directory, stopping at the `.git` boundary (supporting both regular repositories and worktrees where `.git` is a file).
3. If `cut-studio.toml` is absent yet a legacy `cut-studio.config.{ts,mts,mjs,js}` exists in the directory, print a clear migration diagnostic pointing to `cut-studio.toml` rather than silently falling into zero-config mode.
4. When no config file exists, `studio`, `export`, `validate`, `takes`, `cut init`, and `vscode stage` operate in zero-config mode (`root = cwd`, `default_cut = "example"`), while `record`, `scenes`, and `stage` exit non-zero pointing to `cut-studio.toml`.

Relative paths in `cut-studio.toml` (`root`, `fixtures_dir`, `stage.vscode.storage_root`, and `scenes.<id>.file`) resolve against the directory containing `cut-studio.toml`, expanding a leading `~/` in `storage_root` against the user's home directory. CLI flags (`--config`, `--root`, `--out`, `--vsix`, `<workspace>`, and path-form `--fixture`) resolve against the current working directory. Override precedence matches `resolveProjectPaths` in `src/node/config.ts`:

| Setting | Precedence |
| --- | --- |
| Project root | `--root` > `CUT_STUDIO_ROOT` > `config.root` > current working directory |
| Fixtures directory | `config.fixtures_dir` > `<effective_root>/fixtures` |
| Default cut name | positional `[cut]` > `CUT_STUDIO_CUT` > `config.default_cut` > `"default"` (with config) or `"example"` (zero-config) |
| Studio port | `--port` > `PORT` > `4178` |

`PresentationPolicy` merges at the field level using the exact rules from RFC 0003: a scene may supply `policy.disclosure` or `policy.pacing` when its target stage profile leaves that field unset, and fails validation if it attempts to redeclare a field already defined on its stage profile. Scene ordering for `selectDefaultTakePins` preserves the TOML declaration order of `[scenes.<id>]` via an order-preserving map (`IndexMap`).

### Typed `OverlayScene` IR and dual renderers

Today `src/core/overlay.ts` builds raw SVG strings directly from `TimelineFrameState` using the heuristic `lineWidth()` table. Under this RFC, `cut-studio-core` replaces raw SVG string concatenation with a typed, serializable `OverlayScene` intermediate representation computed against real variable Geist glyph metrics.

```rust
pub struct OverlayScene {
    pub width: f32,                 // 1280.0 logical px
    pub height: f32,                // 720.0 logical px
    pub tint: PaletteId,            // Dark | Light | Preview
    pub palette: PaletteColors,     // paper, ink, chip, accent
    pub gutter: f32,
    pub frame_cutout: Option<RoundedRect>, // None on opening cards; Some(viewport, r=10) on video
    pub radial_wash: Option<RadialWash>,   // Opening-card ambient gradient
    pub boundary_pill: Option<BoundaryPill>,
    pub speed_badge: Option<TextRun>,      // Unconditional `4×` badge when !chapter && rate > 1
    pub caption: Option<CaptionOverlay>,
    pub opening_card: Option<OpeningCard>,
    pub spotlight: Option<SpotlightOverlay>, // Clipped to frame_cutout
    pub press_ring: Option<PressRing>,       // Clipped to frame_cutout
    pub viewport_border: Option<RoundedRect>,
    pub layout_metrics: OverlayLayoutMetrics, // Exact box/baseline positions for Studio inline <textarea>
}
```

Every `TextRun` in `OverlayScene` carries resolved font size, variable weight (`430`, `450`, `550`, `600`, `630`), tracking (`-0.025em` on titles), OpenType feature flags (`tnum` on chapter outline numbers), anchor alignment, and pre-wrapped lines (`first` and optional `second` line for two-line opening subtitles at `1.32em` leading). `OverlayLayoutMetrics` exposes the exact `gutter`, `boundary`, `chapter`, `subtitle`, `second`, and `caption` coordinates and sizes consumed by `packages/studio-ui/stage/text-fields.ts` (currently `src/studio-ui/stage/text-fields.ts`) to align the live `<textarea id="stage-text">` and `+ Add caption` / `+ Add subtitle` affordances over the stage. Crucially, `OverlayLayoutMetrics` always populates placeholder coordinates for `gutter`, `caption`, and opening-card `subtitle` even when `caption` or `subtitle` is `None`, because Studio positions `#add-on-stage` and `#add-subtitle` from those coordinates before any text exists.

Both rendering targets consume `OverlayScene` without re-implementing layout logic.

In Studio UI, a DOM SVG projector `projectOverlaySvg(scene, { idPrefix })` maps `OverlayScene` into an `<svg viewBox="0 0 1280 720">` element while preserving every DOM invariant relied on by `packages/studio-ui/stage/stage.ts`, `packages/studio-ui/views/inspector.ts`, and browser tests: `[data-field="boundary"]`, `[data-field="caption"]`, `[data-field="chapter"]`, `[data-field="subtitle"]`, `[data-state="current" | "done" | "upcoming"]`, `[data-clip-index="<n>"]`, `<tspan>` two-line subtitle continuations, and `<path fill="black">` spotlight dim masks. The `idPrefix` parameter scopes `<defs>` identifiers (`<radialGradient>` wash and `<clipPath>` viewport) so simultaneous stage and inspector thumbnail previews in the same document never collide. Because `OverlayScene` is deterministic data, `stage.ts` compares the serialized `OverlayScene` (or a structural hash) to skip redundant DOM updates just as it compares SVG strings today.

In `cut-studio-media`, the native rasterizer draws `OverlayScene` directly into an in-memory premultiplied RGBA pixel buffer at `1280×720` (`1×`) or `2560×1440` (`2×`) using `tiny-skia` for paths, even-odd cutouts, rounded-rectangle clips, radial washes, and press rings, paired with `parley` (compiled with system `fontconfig` disabled) and `swash` for variable-weight Geist shaping and glyph rasterization. Both the Studio HTTP server (`/geist.woff2`) and the native rasterizer (decoded via `wuff` in under 1 ms at startup) embed the exact same 29.4 KB `@fontsource-variable/geist` WOFF2 asset.

Output honesty remains unconditional: `cut-studio-core` emits `speed_badge` whenever a non-chapter frame has `rate > 1`, with no configuration or manifest field able to suppress it.

### Built-in media and rendering engine (`cut-studio-media`)

`cut-studio-media` handles both recording ingest (`capture.mp4` creation) and cut export (`<cut>.mp4` rendering) inside the native binary. It defines two small internal codec traits so platform-native hardware encoders and software fallbacks share the exact same container, timing, and verification pipeline:

```rust
pub struct EncoderConfig {
    pub width: u32,
    pub height: u32,
    pub fps: u32,           // 30 CFR
    pub color: Colorimetry, // Explicit BT.709 primaries, transfer, and YCbCr matrix
    pub mode: EncodeMode,   // RealtimeIngest | OfflineExport
}

pub struct EncodedPacket {
    pub pts_ticks: i64,     // 30 fps timebase (exact 1/30 s per frame)
    pub is_keyframe: bool,
    pub annex_b_or_avcc: Vec<u8>,
}

pub trait H264Encoder {
    fn encode_rgba(&mut self, rgba: &[u8], frame_index: u64) -> Result<Vec<EncodedPacket>>;
    fn flush(&mut self) -> Result<Vec<EncodedPacket>>;
    fn avcc_config(&self) -> Option<&[u8]>;
}

pub trait H264Decoder {
    fn decode_packet(&mut self, packet: &[u8]) -> Result<Option<DecodedFrame>>;
    fn flush(&mut self) -> Result<Vec<DecodedFrame>>;
}
```

Platform backend selection is automatic and deterministic:

| Pipeline stage | Implementation |
| --- | --- |
| macOS H.264 encoding (and optional hardware decode) | Apple VideoToolbox via pure-Rust `objc2-video-toolbox`, `objc2-core-media`, `objc2-core-video`, and `objc2-core-foundation` |
| Windows H.264 encoding (and optional hardware decode) | Windows Media Foundation H.264 MFT via the official `windows` crate |
| Linux/CI encoding and portable decoding | Bundled `openh264` statically linked into the binary |
| MP4 demuxing and fast-start muxing | Pure-Rust `re_mp4` and `muxide` writing `ftyp → moov → mdat` |
| Scaling, compositing, and still sources | `fast_image_resize` SIMD Lanczos3 scaling, in-memory premultiplied alpha compositing, `png` decoding, and `resvg` (no system `fontconfig`, fed embedded Geist as `sans-serif` plus a compact embedded monospace subset) strictly for static `capture.svg` still inputs |

Ingest and export enforce four media invariants from the existing pipeline:

1. **No B-frame reordering and 1-second GOP on ingest.** `RealtimeIngest` disables frame reordering (`AllowFrameReordering = false` on VideoToolbox; zero-B-frame GOP on Media Foundation and OpenH264) and emits a keyframe every 30 frames (`1 s`) so browser `<video>` scrubbing in Studio stays snappy and pure-Rust decoding avoids B-frame reordering hazards.
2. **Even-dimension padding on odd capture sizes.** Matching `src/capture/sequence.ts`, ingest pads odd viewport widths or heights to `ceil(dim / 2) * 2` before `yuv420p` encoding so odd-sized VS Code windows never fail H.264 initialization.
3. **Source integrity verification before export.** Matching `prepareSource()` in `src/node/chromium.ts`, `cut-studio-media` validates every MP4 take's `re_mp4` track metadata against `take.json` (`width`, `height`, `30/1` CFR average rate, and exact `frameCount`) before decoding frames.
4. **Static `capture.svg` still rasterization.** User-provided `capture.svg` still takes (including `sample/studio/example/capture.svg`) are rasterized natively with `resvg` compiled without system `fontconfig`, registering the embedded Geist font as `sans-serif` and a compact embedded monospace face so headless Linux CI containers never drop `<text>` elements. Dynamic Cut Studio overlays never go through `resvg`; they render directly from `OverlayScene` through `parley` + `swash` + `tiny-skia`.

#### Proof-spike validation and engineering constraints

An isolated Rust proof spike verified the complete ingest, decode, compose, overlay-rasterize, and export pipeline at `2560×1440` (`2×` Retina, 30 fps CFR) using a real `2560×1440` Cut Studio capture image (encoded into a 45-frame VideoToolbox ingest MP4, then decoded, zoomed across a 15-frame Lanczos3 punch-in, composited with variable `@fontsource-variable/geist` overlays, and exported as 60-frame MP4s). Windows Media Foundation, `resvg` `capture.svg` still rasterization, and decoding existing `0.2.0` `libx264` High-profile B-frame takes were outside this initial macOS spike and are tracked as explicit implementation verification gates below.

| Stage (`2560×1440`, 30 fps CFR) | Measured result |
| --- | --- |
| Geist variable WOFF2 (29.4 KB) decode + `parley` registration (no `fontconfig`) | `0.84 ms` |
| Opening card rasterization (`430`/`450`/`630` weights, `tnum`, radial wash, 3-row outline) | `19.1 ms` |
| Full video overlay rasterization (even-odd cutout, boundary pill, `4×` badge, caption, spotlight, press ring) | `5.1 ms` |
| Recording ingest (45 frames, `objc2-video-toolbox` + `muxide`) | `657 ms` (~68 fps, `415 KB`) |
| Pure-Rust MP4 demux + H.264 decode (`re_mp4` + `openh264`, 45 frames) | `400 ms` (~112 fps) |
| 60-frame compose (15-frame SIMD Lanczos3 punch-in zoom + alpha composite) | `791 ms` (~76 fps) |
| 60-frame export via macOS VideoToolbox | `691 ms` (~87 fps, `1.8 MB`, `42.21 dB` PSNR) |
| 60-frame export via `openh264` software fallback | `2.02 s` (~30 fps, `1.3 MB`, `41.32 dB` PSNR) |
| Stripped release binary size (system frameworks only) | `6.5 MB` |

Independent `ffprobe` and `ffmpeg` verification on the spike outputs confirmed zero bitstream errors, exact `30/1` CFR timing, exact frame counts (`45` and `60`), `yuv420p` pixel format, and fast-start box ordering (`ftyp → moov → mdat`).

Three concrete engineering constraints uncovered during the spike are part of this specification:

1. **Direct `objc2-*` VideoToolbox bindings.** Do not depend on the `videotoolbox` crate, whose transitive `apple-cf` dependency invokes `swift build` inside `build.rs` and breaks portable `cargo-dist` cross-builds and sandboxes. Binding `VTCompressionSession` directly via `objc2-video-toolbox`, `objc2-core-media`, `objc2-core-video`, and `objc2-core-foundation` keeps the build pure Rust + Cargo.
2. **Explicit ITU-R BT.709 colorimetry tags.** Apple VideoToolbox leaves H.264 VUI color primaries, transfer characteristics, and matrix coefficients unset (`unknown`) by default, which causes noticeable gamma and saturation drift on dark developer UIs across QuickTime, Safari, and Chrome. The encoder must explicitly attach BT.709 primaries, transfer function, and YCbCr matrix tags on both `CVPixelBuffer` / `VTCompressionSession` properties and the MP4 `colr` (`nclx`) box.
3. **OpenH264 screen-content configuration.** `openh264` rejects `UsageType::ScreenContentNonRealTime` during initialization; the software backend must configure `UsageType::ScreenContentRealTime`, explicitly disable unsupported `AdaptiveQuant` and `BackgroundDetection` flags, and select an explicit offline rate-control mode for export so still-UI text remains crisp at `2560×1440`.

### Native CLI, Studio HTTP server, and VS Code stage manager

The `cut-studio` native binary preserves the existing command surface from `src/cli.ts`:

```text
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
cut-studio vscode stage <open|status|close> ...
```

The native `ProjectStore` and Studio HTTP server (`src/node/project.ts` and `src/node/studio.ts` ported to Rust) preserve the full HTTP contract:

- Loopback-only binding (`127.0.0.1`), host and `Origin` allowlist accepting loopback and `*.localhost`, and security headers (`X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`, `Content-Security-Policy` allowing `'self'`, `'wasm-unsafe-eval'` if needed for WASM instantiation, and inline styles).
- `GET /api/project` with 16-hex-char SHA-256 `ETag` and `If-None-Match` (`304`), `PUT /api/cut` requiring `application/json`, valid `Origin`, and optimistic concurrency via `If-Match` returning `409 Conflict` with the current disk cut and revision on mismatch.
- `GET /api/takes`, `GET /api/takes/:pin`, and `GET /media/:pin` with RFC 9110 single-range `bytes=` support (`206 Partial Content`, `416 Range Not Satisfiable`) and `Cache-Control: private, max-age=3600, immutable`.
- Embedded static routes `/`, `/studio.css`, `/studio.js`, `/cut-studio-core.wasm`, and `/geist.woff2`, plus the embedded `studio@example` sample take.
- `validate` and `export` print `Warning [<code>]: <message>` to `stderr` for advisory `CompositionDiagnostic` entries (`mixed-build`, `realtime-override`) while exiting `0`, and fail non-zero on `validateCut` errors (including `pacing: 'strict'` violations).

For macOS VS Code stages (`stage` and `vscode stage`), the native binary implements the exact isolation lifecycle from `src/vscode/stage.ts`: stripping `ELECTRON_RUN_AS_NODE` and `VSCODE_*` from the child environment, enforcing the 103-byte `sockaddr_un.sun_path` limit on `user-data`, locking per-profile operations with `.busy`, merging JSONC `settings.json` with `defaultStageSettings`, writing `argv.json` for `enable-proposed-api`, inspecting `.vsix` ZIP entries natively and hashing `.vsix` with SHA-256 into `vsix.json`, launching `MacOS/Code`, and verifying PIDs and `/json/version` on loopback.

To warm the stage by enabling Do Not Disturb without Playwright, the CLI mirrors `enableDoNotDisturb` in `src/vscode/workbench.ts` over direct loopback CDP:

1. If effective profile settings disable the status bar (`workbench.statusBar.visible === false`), skip warming (matching `src/vscode/stage.ts`).
2. Poll `GET http://127.0.0.1:<port>/json/list` (up to 15 s) until exactly one page target matches `vscode-file://vscode-app/.../workbench.html`, and open a loopback WebSocket to its `webSocketDebuggerUrl`.
3. Enable `Emulation.setFocusEmulationEnabled`, poll `Runtime.evaluate` until `.monaco-workbench` and `[id="status.notifications"] .codicon` exist, and bail with the existing setup warning if any `.monaco-dialog-box` is visible.
4. If `.codicon-bell-slash` is not already present, dispatch `F1` via `Input.dispatchKeyEvent`, wait for `.quick-input-widget input`, type `>Notifications: Toggle Do Not Disturb Mode` via `Input.insertText`, click the matching `.monaco-list-row` coordinates via `Input.dispatchMouseEvent`, wait for `.codicon-bell-slash`, and disable focus emulation before closing the socket and writing `stage-handle.json`.

During `cut-studio record` for a VS Code scene, the **Rust supervisor** acquires and holds `<storageRoot>/<profile>/.busy` for the life of the recording (and releases it on commit, abort, or signal interrupt). The Node Capture SDK worker receives the verified `stageHandle` in `config` and attaches to `cdpUrl` + `browserPath` lock-free so the supervisor and worker never contend on `.busy`.

### Capture SDK ↔ Rust supervisor IPC protocol (`cut-studio record`)

When `cut-studio record <scene>` runs, the native binary supervises a short-lived Node worker from the project's local `cut-studio` npm package. Control messages and binary frame payloads travel over a full-duplex local IPC transport (an inherited Unix domain socketpair on macOS/Linux or a local named pipe on Windows, passed via an environment variable such as `CUT_STUDIO_IPC`) so scene `console.log` and Playwright diagnostics flow cleanly to the terminal's `stdout` and `stderr` without corrupting framed payloads.

Each IPC frame uses a length-prefixed binary envelope (`u32` big-endian payload length + `u8` frame kind + payload bytes), separating small JSON control messages from raw PNG/SVG binary payloads without base64 overhead:

| Message | Direction | Payload | Responsibility |
| --- | --- | --- | --- |
| `hello` | Worker → CLI, then CLI → Worker | `{ protocolVersion: 1, sdkVersion, cliVersion, runtime }` | Verifies compatible IPC protocol before launching browsers or encoding |
| `config` | CLI → Worker | `{ sceneId, modulePath, profile?, root, fixturesDir, fixtureDefault?, fixtureOverride?, rehearse, cdp?, stageHandle? }` | Delivers resolved config, runtime flags, and (for VS Code scenes) full verified stage context (`cdpUrl`, `browserPath`, `workspace`, `appContentsPath`, `vsixSha256`, `vscodeVersion`, `extensions`, `bundledExtensions`, `buildScope`, effective `settings`) |
| `video_start` | Worker → CLI | `{ width, height, scale, fps: 30 }` | Locks native capture dimensions (`MediaScaleSchema`: `1 | 2`), initializes the 30 fps CFR resampler and `H264Encoder` |
| `frame` | Worker → CLI | Binary header (`seq: u64`, `elapsed_ms: f64`, `byte_len: u32`) + raw PNG bytes | Streams screencast frames relative to worker-anchored `origin` for CFR quantization and real-time H.264 ingest |
| `frame_ack` | CLI → Worker | `{ seq: u64 }` | Bounded backpressure credit allowing the worker to send CDP `Page.screencastFrameAck` without unbounded pipe buffering |
| `snapshot` | Worker → CLI | JSON header (`file: "capture.png" | "capture.svg"`, `width`, `height`, `scale`, `durationMs`) + raw image bytes | Delivers a single high-DPI still image for `web.snapshot` / `vscode.snapshot` scenes (followed by `evidence` and `commit`) |
| `evidence` | Worker → CLI | `{ events?, bounds?, code?, metadata?, build? }` | Streams `EvidenceEvent`, `BoundFrame`, optional `CodeMap`, and scene provenance metadata (validated incrementally by `cut-studio-core`) |
| `commit` | Worker → CLI | `{ kind: "video", endMs }` or `{ kind: "snapshot" }` | For video, flushes final CFR hold frames up to `endMs + 1` and finalizes `capture.mp4`; for snapshots, finalizes the image file; writes `take.json`/`events.jsonl`/`bounds.jsonl`/`code.json` and atomically renames `.recording-*` to `<root>/takes/<scene>/<uuid>` |
| `abort` | Either | `{ message, code? }` | Full-duplex cancellation: Rust tears down encoder, cleans up `.recording-*`, and releases `.busy`; worker stops `run()` on its next `clock.check()` |
| `result` | CLI → Worker | `{ ok: true, pin: "<scene>@<uuid>" }` or `{ ok: false, message }` | Confirms durable commit before worker exits |

Splitting recording at this protocol boundary yields four important properties:

1. **Single source of truth for take artifacts and provenance.** Only the Rust supervisor writes `capture.mp4` (or snapshot files), `take.json`, `events.jsonl`, `bounds.jsonl`, `code.json`, and performs the atomic directory rename. Rust populates `producer` (from `cut-studio.toml`), `recordedAt` (UTC ISO-8601), `build` (`scope` from the profile's `build_scope`, `fingerprint` from `vsixSha256` or scene-supplied build fingerprint), and `metadata.rehearse = true` when `--rehearse` is active; the worker supplies scene-specific `metadata` (including `metadata.vscode` for VS Code scenes) and enforces the reserved-key guards (`"vscode"`, `"rehearse"`).
2. **Synchronous `CaptureClock` with bounded backpressure.** On the first CDP screencast frame, the worker anchors `origin` synchronously in-process so `CaptureClock.elapsed()` stamps `EvidenceEvent.at` and `BoundFrame.tMs` with zero IPC round-trip latency and enforces the 500 ms backward-jitter guard locally. Each `frame` carries `elapsed_ms` relative to `origin` plus a monotonic `seq`; Rust quantizes `ceil(elapsed_ms * 30 / 1000)` straight into `H264Encoder`, records exact `frameCount`, and returns `frame_ack` (with a small in-flight window, e.g. 2 frames) before the worker acknowledges CDP's `Page.screencastFrameAck`. If Rust hits a resolution, clock-sync, or encoder failure, it pushes `abort` asynchronously so the worker's next `clock.check()` terminates `run()` promptly.
3. **Unified video and snapshot lifecycle.** Video scenes send `video_start` → `frame`/`frame_ack` + `evidence` → `commit { kind: "video", endMs }`; still scenes send `snapshot` → `evidence` (`bounds: [{ tMs: 0, boxes }]`, optional `code`, `metadata`) → `commit { kind: "snapshot" }`.
4. **Future runner extensibility.** Because the IPC protocol knows nothing about Node or TypeScript specifically, a future CLI-managed runner for non-JavaScript repositories (or a Python/Playwright worker) can speak the exact same lifecycle without changing `cut-studio-media` or `cut-studio-core`.

### Distribution and version compatibility

The native `cut-studio` binary is built and released via `cargo-dist` across five primary targets:

- `aarch64-apple-darwin` (Apple Silicon macOS, VideoToolbox + `openh264`)
- `x86_64-apple-darwin` (Intel macOS, VideoToolbox + `openh264`)
- `x86_64-unknown-linux-gnu` (Linux x64, `openh264`)
- `aarch64-unknown-linux-gnu` (Linux arm64, `openh264`)
- `x86_64-pc-windows-msvc` (Windows x64, Media Foundation + `openh264`)

`cargo-dist` publishes GitHub Releases archives with checksums, a Homebrew tap formula (`wycats/tap/cut-studio`), and shell/PowerShell curl installers. The stripped binary weighs roughly 6–8 MB and links exclusively against OS system frameworks and libraries.

The `cut-studio` npm package remains published on npm as the project-local Capture SDK (`cut-studio`, `cut-studio/capture`, `cut-studio/vscode`), shipping the precompiled `cut-studio-core` WASM bundle for pure JS/TS callers and TypeScript types for scene authoring. It no longer ships a CLI `bin`, `@fontsource-variable/geist`, `jsonc-parser`, or `esbuild`. Compatibility between the globally installed CLI and a repository's local Capture SDK is governed by the integer `protocolVersion` exchanged in `hello`, allowing patch and minor updates on either side to interoperate smoothly while failing fast with upgrade guidance across breaking protocol bumps.

## Migration and Rollout Plan

Because `cut-studio` is pre-`1.0` (`0.2.0`), we can land this architecture cleanly across incremental pull requests while keeping `main` green and releasable:

1. **Core & WASM parity (`cut-studio-core`, `cut-studio-wasm`).** Port the pure domain schemas, tick algebra, `compose()`, diagnostics, WebVTT formatting, and typed `OverlayScene` IR into Rust, cross-tested against the existing TypeScript unit tests and golden JSON fixtures until outputs match bit-for-bit (with real Geist glyph metrics replacing `lineWidth()`).
2. **Studio UI switch to `OverlayScene` + WASM.** Move Studio UI to `packages/studio-ui/`, update it to consume `cut-studio-wasm` and `projectOverlaySvg(..., { idPrefix })`, and keep all existing browser and stage-parts tests green.
3. **Media engine (`cut-studio-media`).** Productionize the proof-spike crates (VideoToolbox via `objc2-*`, Media Foundation, `openh264`, `re_mp4`, `muxide`, `fast_image_resize`, `tiny-skia` + `parley` + `swash`, `resvg` with embedded Geist + monospace fallback for `capture.svg` stills, BT.709 colorimetry, even-dimension padding, and `prepareSource` integrity verification) with automated PSNR, `ffprobe` timing, fast-start, and `0.2.0` `libx264` compatibility tests in CI.
4. **Native CLI + `cut-studio.toml` + IPC supervisor (`cut-studio-cli`).** Implement config discovery/validation, `ProjectStore`, Studio HTTP server with embedded assets, macOS VS Code stage lifecycle with native `.vsix` inspection, `.busy` ownership, and CDP Do Not Disturb warming, and the `record` IPC supervisor.
5. **Lean Capture SDK, in-repo migrations, and `cargo-dist` release (`0.3.0`).** Slim the npm package down to WASM core re-exports, `capture`, `vscode`, and the IPC worker; migrate in-repo consumers (`site/scripts/record-demo.ts`, `examples/web/`, `examples/vscode/`, `test/record.smoke.ts`, `test/render.smoke.ts`, and `documentation/typedoc.json`) onto `cut-studio.toml` and the native CLI; add `cargo-dist` release workflows; and publish migration notes for the `cut-studio.config.ts` → `cut-studio.toml` cutover.

## Drawbacks

Introducing Rust and WebAssembly into a repository that is currently pure TypeScript raises contributor onboarding cost. Maintainers working across the full stack now need both a Rust toolchain (`cargo`, `wasm-pack` or `wasm-bindgen-cli`) and `pnpm`, and CI must build and test across macOS, Linux, and Windows targets rather than running a single Node test matrix.

Scene authors who *record* new takes now install and version-coordinate two artifacts (the global native `cut-studio` binary plus the project-local `cut-studio` npm package), and recording still requires Node `>=22.18.0` and Playwright in the consumer repository. Only downstream review, validation, stage management, and export become fully Node-free.

Moving static configuration from `cut-studio.config.ts` to `cut-studio.toml` and retiring `cut-studio/node` removes both arbitrary JS computation at config-load time and in-process programmatic Node orchestration (such as calling `runScene`, `openProject`, or `startStudio` directly from a custom Node script like `site/scripts/record-demo.ts`). Teams with custom `validateVsix(manifest, vsixPath)` rules beyond `{ name, publisher, version }` move those checks into their own build script, custom orchestration scripts invoke the `cut-studio` CLI, and existing `0.2.0` users perform a one-time pre-1.0 migration splitting `cut-studio.config.ts` into `cut-studio.toml` plus scene modules.

Bundling `openh264` and relying on OS hardware encoders trades FFmpeg's decades of battle-tested codec tuning (`libx264 -crf 16`) for three narrower backends (VideoToolbox, Media Foundation, and OpenH264). While the proof spike measured strong visual fidelity (`42.21 dB` PSNR on VideoToolbox and `41.32 dB` on OpenH264 at `2560×1440`), codec rate-control differences across macOS, Windows, and Linux require platform-specific regression tests so dark-theme text sharpness stays consistent everywhere.

## Rationale and Alternatives

### Keep the TypeScript CLI, bundle static `ffmpeg`, and keep headless Chromium export

The most conservative alternative is to stay entirely in TypeScript, bundle or auto-download a static `ffmpeg` binary (as several Node media packages do), and continue rasterizing SVG overlays through Playwright's headless Chromium.

This option has real advantages: one language, zero Rust/WASM build plumbing, access to `libx264`'s mature CRF encoder, and pixel-exact browser SVG rendering via Chromium.

However, it leaves the core operational problems intact. Every CI runner and teammate machine still needs Node `>=22.18.0`, a ~150 MB Chromium download, and a ~70 MB `ffmpeg` binary just to export a cut or open Studio. Export remains bound to disk-heavy PNG frame dumps and fragile `-filter_complex` graphs, `lineWidth()` heuristics remain necessary unless Studio and Node both boot a browser to measure layout, and static project commands continue executing project TypeScript on every invocation. Because `cut-studio` only ever needs one narrow media pipeline (30 fps CFR silent H.264 MP4 with 2D vector and Geist text overlays), paying the permanent tax of shipping both a web browser and a universal transcoding suite is disproportionate to the actual workload.

### Build a thin Rust CLI shell only (keeping core in TypeScript or rasterizing SVG strings with `resvg`)

A middle-ground alternative would rewrite only the CLI shell and video muxing in Rust, either calling Node/QuickJS for `cut-studio-core` or keeping SVG string generation and passing those strings into `resvg` for native rasterization.

Using `resvg` on SVG strings looks attractive at first glance because `src/core/overlay.ts` already emits SVG. Two specific constraints tip the balance toward `OverlayScene` + `parley` + `tiny-skia`:

1. `cut-studio`'s dynamic overlays use variable Geist weights (`430`, `450`, `550`, `600`, `630`), negative letter-spacing (`-0.025em`), and OpenType tabular numerals (`font-variant-numeric: tabular-nums`) on chapter markers. `resvg`'s SVG text engine (`usvg`/`fontdb`) does not match browser variable-axis and OpenType feature handling reliably without substantial workarounds, whereas `parley` + `swash` + `tiny-skia` rendered all three variable weights, `tnum`, radial washes, and even-odd cutouts directly in the proof spike (`5.1 ms` per video overlay, `19.1 ms` per opening card) without `fontconfig`. Keeping `resvg` strictly scoped to static `capture.svg` still inputs avoids compromising dynamic overlay typography.
2. Generating raw SVG strings still forces `overlay.ts` to guess text widths with `lineWidth()` unless real font metrics drive wrapping and font-size clamping. Moving layout into `cut-studio-core` as a typed `OverlayScene` solves metric drift, removes string-escaping bugs, and feeds both Studio's interactive DOM SVG and the native `tiny-skia` rasterizer from a single layout pass.

Similarly, keeping `cut-studio-core` in TypeScript while moving the CLI to Rust would either duplicate timeline/schema validation in two languages or force the native binary to embed a JS engine just to run `compose()` and `validateCut()`. Compiling one Rust `cut-studio-core` crate to both native code and WASM eliminates dual-implementation drift cleanly.

### Keep `cut-studio.config.ts` and invoke Node to evaluate config on every command

A third alternative would build the native Rust CLI and media engine while keeping `cut-studio.config.ts` as the sole configuration format, spawning Node to evaluate the config file and print JSON to stdout on every command.

That preserves single-file ergonomics for TypeScript users, yet it undermines the primary reason to ship a native binary. Opening Studio, validating a cut in a non-Node CI image, inspecting takes, or managing VS Code stages would still fail whenever Node `>=22.18.0` or the repository's `node_modules` were missing, and every CLI invocation would pay Node startup latency and execute arbitrary project code. Separating static `cut-studio.toml` metadata from executable TypeScript scene modules keeps the trust boundary tight and lets every non-recording command run truly standalone.

## Prior Art

Several modern developer tools split a native Rust core and CLI from a lightweight JavaScript/browser surface in the same way. `esbuild`, `Biome`, `Ruff`, and `Lightning CSS` distribute standalone native binaries for fast, zero-runtime machine commands while exposing WebAssembly or thin npm packages where editor and web ecosystems need them. In the media and typesetting space, `Typst` and the Linebender ecosystem (`parley`, `swash`, `tiny-skia`) demonstrate that high-precision variable-font shaping and 2D vector rasterization can run deterministically in pure Rust without system `fontconfig` or a headless browser.

For the recording boundary, Playwright itself uses a language-neutral driver protocol over a dedicated pipe so thin client SDKs drive browser automation while a single supervisor process owns lifecycle and transport. `cargo-dist` provides standard cross-platform release packaging (Homebrew, shell, PowerShell, and GitHub Releases) that fits `cut-studio`'s distribution model directly.

## Unresolved Questions

### Windows Media Foundation, `0.2.0` `libx264` B-frame decoding, and Linux hardware acceleration

The proof spike thoroughly validated macOS VideoToolbox (`objc2-*`) and the portable `openh264` software fallback at `2560×1440`, confirming exact CFR timing, fast-start muxing, and `>41 dB` PSNR. Three codec verification gates remain open for Phase 3:

1. **Windows Media Foundation H.264 MFT (`windows` crate):** Benchmark explicit BT.709 colorimetry tagging, constant-frame-rate bitrate stability on crisp dark UI text, and fallback behavior on headless Windows CI runners where hardware MFTs may be absent.
2. **Decoding existing `0.2.0` `libx264` takes:** Takes recorded under `0.2.0` used `ffmpeg -c:v libx264 -preset veryfast -crf 14`, which produces High-profile H.264 with B-frame reordering. While new native ingest disables B-frames, we must verify whether `re_mp4` + `openh264` decodes existing `0.2.0` B-frame takes cleanly in display order or whether `H264Decoder` should prefer OS-native hardware decoders (`VTDecompressionSession` on macOS, Media Foundation on Windows) when B-frame reordering is present.
3. **Linux hardware acceleration:** `openh264` runs at ~30 fps at `2560×1440` with zero driver dependencies, which is already comfortable for CI and headless servers. Whether Linux desktop users need an optional VA-API hardware encoder later, or whether keeping `openh264` as the single deterministic Linux backend is preferable for reproducibility and packaging simplicity, remains to be decided after initial native releases.

### WASM font-shaping and bundle-size boundary for Studio UI

Sharing exact Geist glyph metrics between native export and Studio UI is a core goal of `OverlayScene`, yet compiling the full `parley` + `swash` + `wuff` text-shaping stack into `cut-studio-wasm` could increase Studio UI's browser payload noticeably.

There are two main designs to benchmark before locking the WASM build:

1. Compute advance and kerning widths in `cut-studio-wasm` from the embedded Geist WOFF2 via `skrifa`/`read-fonts` (accounting for variable `wght` axis adjustments in Geist's `HVAR` table across weights `430`–`630` so Studio never drifts from `parley`), letting WASM drive exact line breaks and font-size clamping while the browser's native Geist font shapes the projected DOM SVG.
2. Compile full `parley` shaping into `cut-studio-wasm` if gzipped size stays modest (for example, under ~300 KB), giving complete parity on complex scripts and variable-weight advance interpolation with zero metric-table maintenance.

We will measure both `.wasm` bundle size and variable-weight (`HVAR`) layout parity during Phase 1 before finalizing the Studio UI integration.

### Capture runner discovery and future non-JS repository ergonomics

When `cut-studio record <scene>` runs in a JavaScript or TypeScript repository, the Rust supervisor needs to locate both a compatible `node` binary (`>=22.18.0` for native TypeScript type stripping) and the repository's local `cut-studio` Capture SDK worker across npm, pnpm, yarn (including hoisted vs. isolated `node_modules` and workspace roots), and potentially custom `NODE` environment overrides.

Looking further ahead, teams using `cut-studio` in Go, Rust, or Python web repositories may want to record web scenes without maintaining a separate `package.json` just to install Playwright and the Capture SDK. The IPC protocol intentionally keeps the door open for a future CLI-managed runner (or additional language SDKs), and we should decide after shipping the initial native CLI whether an on-demand managed runner belongs in a follow-up RFC.

### IPC framing details and crash or interrupt cleanup

While the protocol above specifies `frame_ack` backpressure credit and full-duplex `abort`, two implementation details need finalizing during Phase 4: the exact default in-flight `frame_ack` window size across fast hardware encoders vs. `openh264` software encoding, and cross-platform signal handling (`SIGINT`/`SIGTERM` on macOS/Linux, console control events on Windows) so pressing `Ctrl+C` or killing the Node worker mid-recording reliably cancels the encoder, removes `.recording-*`, releases any VS Code stage `.busy` lock, and exits with a deterministic status code.

### Phased implementation slicing across incremental pull requests

The five-phase rollout plan outlines the dependency order from `cut-studio-core` through `cargo-dist` packaging, yet several practical repository boundaries need concrete sequencing decisions: how long TypeScript and Rust implementations of `cut-studio-core` run side-by-side in differential tests before deleting the TypeScript copy, whether `studio-ui` switches to `cut-studio-wasm` before or alongside the native Studio HTTP server, and how the repository's documentation site (`typebook`) integrates with a mixed Cargo + pnpm workspace. Settling those PR boundaries at the start of implementation will keep every milestone reviewable and shippable.
