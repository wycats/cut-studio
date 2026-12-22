---
title: Studio editor and deterministic export
category: Guides
---

# Studio editor and deterministic export

Both the live Studio browser editor and the offline FFmpeg exporter evaluate the exact same pure `Composition` and `renderOverlay` functions from `cut-studio`. What you inspect frame-by-frame in Studio is bit-for-bit aligned with the exported MP4.

![Cut Studio browser editor showing the live 16:9 stage, sequence filmstrip, timeline tracks, and canvas controls](../media/studio-editor-overview.png)

## Stage-first editing in Studio

- **Inline text editing:** Click captions, opening-card titles/subtitles, or unlocked boundary pills directly on the 16:9 stage. Hover below an active title to add a subtitle, or click the empty bottom gutter to insert a caption at the playhead.
- **Region & code targeting:** Arm **Spotlight** or **Punch in** to click tracked DOM/`[data-cut-region]` regions or drag across single- or multi-pane code lines. Hold `Shift` (or click **+ Target** in the inspector) to combine multiple regions or cross-pane code ranges in one beat:

![Cut Studio inspector showing multi-target spotlight chips, pane toggles, symbol pills, and line-range inputs](../media/studio-inspector-edit.png)

- **Optimistic concurrency:** External edits to `<root>/cuts/<name>.json` auto-reload cleanly when you have no unsaved changes (preserving undo history), and prompt with **Reload theirs** / **Overwrite with mine** on ETag `409` conflicts.
- **Keyboard shortcuts:** `Space` play/pause, `←`/`→` step one 30 fps frame, `Esc` deselect/cancel tool, `Delete`/`Backspace` delete selected item or focused clip, `⌘/Ctrl+Z` undo, `⌘/Ctrl+Shift+Z` redo.

## Deterministic MP4 & WebVTT export

```sh
cut-studio validate launch
cut-studio export launch --out ./launch.mp4
```

`exportCut` renders every SVG overlay frame through headless Chromium, composites it with the source video or still capture in FFmpeg (`libx264`, `yuv420p`, `-movflags +faststart`), and writes a synchronized `launch.vtt` WebVTT sidecar alongside the MP4.
