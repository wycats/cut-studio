---
title: Getting started
category: Guides
---

# Getting started

Cut Studio separates **immutable recorded evidence** (video or Retina 2× still captures, timestamped semantic events, tracked DOM bounds, and optional Monaco code maps) from **non-destructive editorial cuts** (captions, tracked spotlights, eased punch-ins, chapter cards, and evidence-gated 4× wait compression).

## Requirements

- **Node.js `>= 22.18.0`** (uses native TypeScript type stripping for `cut-studio.config.ts`)
- **FFmpeg (`libx264`) and `ffprobe`** on `PATH` for recording video takes and exporting MP4s
- **Playwright Chromium** for recording and offline SVG overlay export:

```sh
npx playwright-core install chromium --only-shell
```

## Try the bundled example

You can open the local Studio editor immediately without creating a project:

```sh
# Launch the local Studio editor on http://127.0.0.1:4178
npx cut-studio studio

# Validate a cut and print output dimensions and frame count
npx cut-studio validate example

# Export a deterministic MP4 and synchronized WebVTT sidecar
npx cut-studio export example --out ./example.mp4
```

Or try the real editor directly in your browser in the [Playground](/playground/).

## CLI reference

| Command | Purpose |
| --- | --- |
| `cut-studio record <scene>` | Record a configured web, VS Code, or snapshot scene into an immutable Evidence v2 take. |
| `cut-studio scenes` | List scenes declared in `cut-studio.config.ts`. |
| `cut-studio studio [cut] [pins...]` | Launch the local Studio UI against `<root>/cuts/<cut>.json`. |
| `cut-studio validate [cut]` | Validate a cut against its pinned takes and print exact output frame count and dimensions. |
| `cut-studio export [cut] --out <mp4>` | Render a deterministic 1×/2× Retina MP4 and synchronized `.vtt` caption file. |
| `cut-studio takes` | Inspect recorded takes and pins (`scene@id`) under your artifact root. |
| `cut-studio stage <open\|status\|close>` | Manage isolated macOS VS Code stage profiles declared in `cut-studio.config.ts`. |
