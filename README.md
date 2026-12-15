# Cut Studio

Local editor and offline renderer for [RFC 0002](../../docs/rfcs/0002-reproducible-demo-recording-pipeline.md).
After a workspace install, run from the repository root:

```sh
pnpm --filter @workspace/demo-studio run studio
```

Open <http://127.0.0.1:4178>. The default `example` cut uses a small, clearly
synthetic [SVG still](sample/studio/example/capture.svg), not VS Code evidence.
Click the **approval-visible** pin, select **Punch in**, then click **Confirm**
on the still. While a tool is armed, the stage shows the full capture. Click a
region to add an interval, or retarget the interval already under the playhead
on that track without changing its timing. Only regions tracked at the start
of the interval are offered. Press Esc, click empty stage space, toggle the tool
off or start playback to restore the previous selection.

Select a bar to inspect it, drag either edge to preview the trim, or focus
**Start** or **End** and choose an event chip. Times are editable in seconds
with millisecond precision. **Caption** focuses the new or existing caption
at the playhead. Click or drag on the ruler or an empty lane to scrub.

Outside text fields, use Space for playback, ←/→ to step one output frame,
Esc to deselect, and Delete or Backspace to remove a selected bar. Undo with
⌘/Ctrl+Z and redo with ⌘/Ctrl+Shift+Z. Each drag counts as one edit. History
holds up to 100 edits in this tab and resets on reload.

The ruler follows the current take’s source time, with the opening card hatched
at the left. Click the card thumbnail to jump to it. Dashed latency windows
can be accelerated; solid **4×** bars can be trimmed or deleted. The output
clock includes all takes and cards and accounts for acceleration. **Save cut**
persists changes locally. Stop the server with Ctrl+C.

## Edit real takes

Put captures in the worktree's ignored `.local/demo-takes/<scene>/<id>/`.
For example, to create `walkthrough` from two takes, then reopen it later:

```sh
pnpm --filter @workspace/demo-studio run studio walkthrough search@001 publish@002
# After saving and stopping the first server:
pnpm --filter @workspace/demo-studio run studio walkthrough
```

Names start with an ASCII letter or digit and may contain `-` and `_`.
`studio@example` is reserved for the sample. The CLI opens one cut at a time.
Use a browser with the capture codec installed (Chrome for H.264). There is no
capture or authentication step. The server only serves selected captures on
loopback. Treat takes as private; review every export before sharing it.

Each take has the same structure as the [example](sample/studio/example/):

- `provenance.json` names `capture.mp4`, `capture.png` or `capture.svg`,
  native pixel dimensions, duration in milliseconds, scale (1 or 2), normalized
  30 fps and sanitized build metadata. Use CFR video starting at zero or a
  static, opaque image. All clips in a cut use one device scale.
- `events.jsonl` contains ordered v1 semantic events. Pair `latency-start`
  (`meta.kind` is `model` or `network`) with `latency-end`. Intervening
  transitions interrupt the wait. `cdp-click` uses normalized `meta.x` and
  `meta.y`. Record approval and verification events even during long waits.
- `bounds.jsonl` contains strictly increasing v1 snapshots. `boxes` maps IDs
  to normalized `x`, `y`, `width`, `height` in capture coordinates. Omit a
  target when it disappears. The last snapshot holds until the next one;
  adjacent sightings interpolate. Empty log files are valid for stills.

The [schemas](src/schema.ts) describe the complete v1 formats. Source tracks
use half-open millisecond intervals, relative to each pinned take. Clips play
in full with a separate opening card required after the first clip. The
[timeline](src/timeline.ts) derives output time from card durations and declared
4× spans. Only uninterrupted latency outside approval through verification is
eligible. Internal-preview tint and disclosure stay locked through cards.
Spotlights track movement; punch-ins hold the target's initial framing and
never enlarge beyond native pixels. Edits go to `.local/demo-takes/cuts/<name>.json`,
not the take. Use one editor at a time; saving replaces the named cut.

## Export and validate

Preview and unit tests need no browser download. For export, install FFmpeg
with `libx264` and `ffprobe` on PATH, then install the matching Playwright shell:

```sh
pnpm --filter @workspace/demo-studio exec playwright-core install chromium --only-shell
pnpm --filter @workspace/demo-studio run export example
```

Replace `example` with a saved cut name. The renderer writes a silent 1280×720
30 fps MP4 and a WebVTT sidecar under `.local/demo-takes/exports/`, replacing
prior outputs for that name. Allow temporary disk space for one transparent PNG
per frame at capture scale. The browser and the renderer share the same
[SVG](src/overlay-svg.ts) and local Geist font. FFmpeg crops and scales capture
pixels, composites overlays, and downsamples the final canvas. The exporter
checks encoded frame count before publishing.

```sh
pnpm --filter @workspace/demo-studio run test
pnpm --filter @workspace/demo-studio run test:render
```

The second command uses a real loopback server, Chromium, FFmpeg and ffprobe to
exercise editing, save/reopen and a chapter-to-product transition.
