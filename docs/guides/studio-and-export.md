---
title: Studio editor and deterministic export
category: Guides
---

# Studio editor and deterministic export

Both the live Studio browser editor and the built-in native exporter evaluate the exact same Rust `cut-studio-core` composition and `OverlayScene` layout engine (compiled to WebAssembly for Studio and natively for `cut-studio export`). What you inspect frame-by-frame in Studio is bit-for-bit aligned with the exported MP4.

![Cut Studio browser editor showing the live 16:9 stage, sequence filmstrip, timeline tracks, and canvas controls](../media/studio-editor-overview.png)

## Stage-first editing in Studio

- **Sequence:** Select a clip to reveal its move and remove controls. Use the arrows or drag the thumbnail to reorder clips. Sequence widths reflect output time.
- **Footage:** Scrub the source images to line up edits. Choose **+ Opening** to write a title on Stage. Select the opening block (or **T** for a short opening) to edit its title, subtitle, or duration. Drag its right edge to trim it without shifting source edits.
- **Inline text editing:** Click a caption, opening title, subtitle, or editable boundary on Stage. Click the bottom gutter, use **Captions +**, or press `C` to write at the playhead. Double-click a caption bar or press `Enter` on it to edit. `Enter` or leaving the field commits nonempty text; `Esc` cancels. Use Delete to remove a selected item.
- **Speed:** Accept a hatched **+ 4×** suggestion or use **Speed +** to add an interval. Select the bar and choose 1.5×, 2×, 3×, 4×, 6×, or 8× in the Inspector. Strict takes allow speed changes only inside eligible latency; stills have a duration instead.
- **Inspector:** Selection controls refine the current edit. Clip settings affect just the active clip. Recorded policy shows required disclosure, tint, or strict pacing when applicable. Cut inset applies to every clip.
- **Region & code targeting:** Arm **Spotlight** or **Punch in** to click tracked DOM/`[data-cut-region]` regions or drag across single- or multi-pane code lines. Hold `Shift` (or click **+ Target** in the inspector) to combine multiple regions or cross-pane code ranges in one beat:

![Cut Studio inspector showing multi-target spotlight chips, pane toggles, symbol pills, and line-range inputs](../media/studio-inspector-edit.png)

- **Optimistic concurrency:** External edits to `<root>/cuts/<name>.json` auto-reload cleanly when you have no unsaved changes (preserving undo history), and prompt with **Reload theirs** / **Overwrite with mine** on ETag `409` conflicts.
- **Keyboard shortcuts:** `Space` play/pause, `←`/`→` step one 30 fps frame, `Esc` deselect/cancel tool, `Delete`/`Backspace` delete selected item or focused clip, `⌘/Ctrl+Z` undo, `⌘/Ctrl+Shift+Z` redo.

## Deterministic MP4 & WebVTT export

```sh
cut-studio validate launch
cut-studio export launch --out ./launch.mp4
```

`cut-studio export` rasterizes every `OverlayScene` directly in memory using `tiny-skia`, `parley`, and the embedded variable Geist font, scales and composites frames with SIMD Lanczos3, encodes H.264 through OS-native hardware encoders (`VideoToolbox` on macOS, `Media Foundation` on Windows) or bundled `openh264` on Linux/CI, muxes a fast-start MP4 (`ftyp → moov → mdat`), and writes a synchronized `launch.vtt` WebVTT sidecar alongside the MP4 — with zero external `ffmpeg` or Chromium dependencies.
