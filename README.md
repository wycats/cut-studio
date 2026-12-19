# Cut Studio

Reproducible demo recording, non-destructive cut editing, and deterministic 1×/2× Retina video export.

Cut Studio separates **immutable recorded evidence** (video or still capture, timestamped semantic events, tracked DOM bounds, and optional static code maps) from **non-destructive editorial cuts** (captions, tracked spotlights, eased punch-ins, code-range highlights, chapter cards, and evidence-gated 4× wait acceleration). Both the live browser preview and the offline FFmpeg renderer evaluate the exact same pure `Composition` model and SVG overlay renderer.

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

Set `--root <dir>` or `CUT_STUDIO_ROOT` to point the CLI at a project directory containing `takes/`, `cuts/`, and `exports/` (defaults to the current working directory).

### CLI commands

```sh
cut-studio studio [name] [pins...] [--root <dir>] [--port <port>]
cut-studio export [name] [pins...] [--root <dir>] [--out <file.mp4>]
cut-studio validate [name] [--root <dir>]
cut-studio takes [--root <dir>] [--sample]
cut-studio vscode stage open <workspace> [--profile <name>] [--vsix <path>] [--port <port>]
cut-studio vscode stage status [--profile <name>]
cut-studio vscode stage close [--profile <name>]
```

## Package architecture

`cut-studio` ships four focused entry points with strict layering:

| Entry point | Environment | Purpose |
| --- | --- | --- |
| `cut-studio` | Pure (browser & Node) | Evidence v2 & Cut schemas, exact integer-tick `Composition` engine, target codec (`region`, `lines:<start>[:<col>]-<end>[:<col>]`), SVG overlay renderer, WebVTT formatter, read-only v1 take bridge. Zero Node/Playwright/FFmpeg deps. |
| `cut-studio/node` | Node.js | Filesystem `openProject` store (ETag/409 optimistic concurrency, lazy media loading), local Studio HTTP server (`startStudio`), deterministic FFmpeg + Playwright exporter (`exportCut`, `openExportHost`). |
| `cut-studio/capture` | Node.js + Playwright | Generic CDP screencast capture (`cdpCapture`), constant-frame-rate PNG sequence resampler (`Sequence`), `trustedClick` pointer recording, and atomic v2 take writer (`recordTake`). |
| `cut-studio/vscode` | macOS + VS Code + Playwright | Parameterized isolated VS Code stage manager (`createMacStage`), workbench attachment & dialog guards (`workbenchCapture`), VSIX inspection, and static Monaco code-map extraction (`extractMonacoCodeMap`, `monacoCodeObserver`). |

## Recording evidence

### Generic web application

See [examples/web/record.ts](examples/web/record.ts) for a complete headless Chromium example using `cut-studio/capture`:

```ts
import { cdpCapture, recordTake, trustedClick } from 'cut-studio/capture';

const pin = await recordTake({
  root,
  scene: 'deploy',
  host: cdpCapture(page, cdp),
  selectors: { controls: '#controls', confirm: '#confirm-card' },
  provenance: { producer: { name: 'my-demo', version: '1.0.0' } },
  async perform(recorder) {
    await trustedClick(page.locator('#run-build'), recorder);
    recorder.waitStart('preview-check');
    await page.locator('#confirm-card').waitFor({ state: 'visible' });
    recorder.waitEnd();
    recorder.protectStart('approval');
    recorder.mark('approval-visible', 'Approve');
    await trustedClick(page.locator('#approve'), recorder);
    recorder.protectEnd();
    recorder.mark('verified', 'Published');
  },
});
```

### Parameterized VS Code stage

See [examples/vscode/smoke.ts](examples/vscode/smoke.ts) for recording against an isolated macOS VS Code stage with `createMacStage`, `workbenchCapture`, and `monacoCodeObserver`:

```ts
import { createMacStage, monacoCodeObserver, workbenchCapture } from 'cut-studio/vscode';

const stage = createMacStage({
  root: stageRoot,
  profiles: {
    preview: {
      defaultPort: 9323,
      proposedApiExtensions: ['acme.my-extension'],
    },
  },
});
```

## Evidence v2 directory format

Each immutable take lives at `<root>/takes/<scene>/<id>/` and is addressed by its pin `scene@id`:

- `take.json` — `schemaVersion: 2`, discriminated `media` (`video` with exact `frameCount` at 30 fps, or `still` with `durationMs`; `scale` `1` or `2`), generic `provenance`, and optional `policy` (e.g., locked `disclosure` badge and palette `tint`).
- `events.jsonl` — ordered semantic events (`marker`, `wait-start` / `wait-end`, `protect-start` / `protect-end`, `press`). Only uninterrupted `wait` windows outside `protect` windows are eligible for 4× compression.
- `bounds.jsonl` — strictly increasing `{ tMs, boxes }` snapshots mapping target names to normalized `[0, 1]` rectangles.
- `code.json` (optional) — static code geometry (`mode: 'static'`, `file`, `x`, `width`, `textX`, optional `charWidth`, `lines: [{ line, y, height, text? }]`, `symbols`) enabling line and character-column spotlights (`lines:10:3-12:14`). Source text is optional; geometry-only code maps are supported.

Existing v1 takes using `provenance.json` remain readable transparently through the read-only compatibility bridge.

## Studio editor highlights

- **Stage-first editing:** Click captions, opening-card titles/subtitles, or unlocked boundary pills directly on the stage; hover below an active title to add a subtitle; click the empty bottom gutter to add a caption at the playhead.
- **Tracked targeting & code spotlighting:** Arm **Spotlight** or **Punch in** to pick tracked DOM regions or drag across code lines/characters (`code.json`), or pick a symbol directly from the inspector. When **Spotlight** is not armed, existing code-range highlights show edge handles for adjustment without stray-click retargeting.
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
