# Cut Studio

Local editor and offline renderer for [RFC 0002](../../docs/rfcs/0002-reproducible-demo-recording-pipeline.md).
After a workspace install, run from the repository root:

```sh
pnpm --filter @workspace/demo-studio run studio
```

Open <http://127.0.0.1:4178>. The default `example` cut uses a small, clearly
synthetic [SVG still](sample/studio/example/capture.svg), not VS Code evidence.
Click the **Approval** pin, select **Punch in**, then click **Confirm** on the
still. While a tool is armed, the stage shows the full capture. Hover over a
region or tab to it to see its name. Click a region to add an interval, or
retarget the interval already under the playhead on that track without changing
its timing. Only regions tracked at the start of the interval are offered.
Press Esc, click empty stage space, toggle the tool off or start playback to
restore the previous selection.

Select a bar to inspect it or drag either edge to preview the trim. Focus
**Start** or **End**, then choose an event to snap that edge to its source time.
Times are editable in seconds with millisecond precision. **Caption** focuses
the new or existing caption at the playhead. Click or drag on the ruler or an
empty lane to scrub.

Under **Opening card**, enter a chapter title and optionally a short subtitle
(up to 120 characters). A single chapter gets a centered title. With two or
more chapters, each opening shows the outline in clip order, checks off
completed chapters and highlights the current one with its subtitle. Clear the
**Subtitle** field to remove it.

With playback paused and the targeting tools off, click a caption, opening
card title, subtitle or boundary pill on the stage to edit it. Click another
outline row to jump to that chapter’s opening. Hover below the active title
and click **Add subtitle…** to add one. Longer subtitles wrap automatically
as you type. Click the empty bottom gutter to add a caption at the playhead.
The Inspector and timeline follow the edit. Press Enter or click away to commit
one undoable change, or Esc to cancel. Leaving the text blank cancels the edit.
Internal preview disclosure pills are locked.

Outside text fields, use Space for playback, ←/→ to step one output frame,
Esc to deselect, and Delete or Backspace to remove a selected bar. Undo with
⌘/Ctrl+Z and redo with ⌘/Ctrl+Shift+Z. Each drag counts as one edit. History
holds up to 100 edits in this tab and resets on reload.

Use **Media** beside the cut name to show or hide recorded takes, newest first.
Move across a video to skim it. A check marks takes already in the cut; a purple
dot marks internal previews. Drag a take to a seam in the sequence, or click **+**
or double-click the take to append it. Studio jumps to the new clip. You can use
one take more than once. Reopen **Media** to pick up new recordings.

The filmstrip below the transport shows each clip’s output duration, including
its opening segment and any acceleration. Click a clip to jump to its start and
show its detail lanes. Drag to the mint insertion line to reorder, or hover over
a clip and click **×** to remove it. The last clip stays in the cut. Adding,
reordering and removing clips all support undo and redo.

The ruler follows the current take’s source time, with the opening card hatched
at the left. Click the card thumbnail to jump to it. Dashed latency windows
can be accelerated; solid **4×** bars can be trimmed or deleted. The output
clock includes all takes and cards and accounts for acceleration. **Save cut**
persists changes locally. Stop the server with Ctrl+C.

## Record a take (macOS)

Use installed English-language VS Code in `/Applications`, FFmpeg with
`libx264` and `ffprobe`. From this worktree's root:

```sh
mkdir -p .local/demo-smoke
pnpm --filter @workspace/demo-studio run stage open marketplace "$PWD/.local/demo-smoke"
pnpm --filter @workspace/demo-studio run stage status
pnpm --filter @workspace/demo-studio run record scenes/workbench-smoke.json
pnpm --filter @workspace/demo-studio run stage close marketplace
```

`stage open` may activate a window. It uses durable, separate `user-data` and
`extensions` directories under `~/Library/Application Support/vscode-vercel-demo/`
for each profile. It reapplies the stage settings, including disabled updates
and sync, and enables Do Not Disturb through the native command palette.
If a setup dialog appears, resolve it off camera, close and reopen. Only
`internal` enables proposed APIs for `wycats.vscode-vercel`. `--port` overrides
9322 (Marketplace) or 9323 (internal). Keep these loopback endpoints private.
Close the stage when finished; the profile survives. After a crashed runner,
check the PID in the profile’s `.busy` file before removing a stale lock.

`record` attaches without launching or focusing a window. An optional
`--cdp http://127.0.0.1:9322` must match the open profile. Keep one workbench
open per profile, avoid concurrent interaction, and don't resize or move the
window between displays. Concurrent background work is not qualified. The
smoke scene opens Quick Access and waits for real command results. It needs
no sign-in; `modelId: none` and a zero SHA-256 denote a smoke run with no
model or installed demo VSIX. The command prints a new `scene@take` pin.

### Live scene scaffolding

Use disposable demo folders and accounts, not a personal editor. Supply the
matching packaged VSIX on first open or to replace a build. Complete GitHub,
Copilot, Vercel and (for Blob) Kit setup off camera. Use Default Permissions,
no auto-approvals, an empty draft and the expected Gateway model. These
host-specific drivers require qualification with your signed-in fixtures.

```sh
pnpm --filter @workspace/demo-studio run stage open marketplace /absolute/demo-app --vsix /absolute/marketplace.vsix
pnpm --filter @workspace/demo-studio run record scenes/copilot-gateway.json
pnpm --filter @workspace/demo-studio run stage close marketplace
pnpm --filter @workspace/demo-studio run stage open internal /absolute/linked-app --vsix /absolute/internal-preview.vsix
pnpm --filter @workspace/demo-studio run record scenes/blob-connect.json --rehearse
pnpm --filter @workspace/demo-studio run stage close internal
```

Keep local fixture JSON in `.local/demo-takes/fixtures/`. Both drivers need
`workspace` (absolute directory), `modelId` (public provenance), `modelLabel`
(exact picker text) and `checks`. For each `requires` entry in the corresponding
[scene](scenes/), supply a visible, unique workbench probe as
`"account-active": { "selector": "…", "text": "…" }` within `checks`.
Use the real UI's selector and exact trimmed text, not credentials. Missing or
ambiguous evidence aborts the run. See [driver contracts](src/drivers.ts).

- `gateway.json`: add `receipt`, exact visible text expected in the Configure
  webview. Start with a fresh chat. The driver waits for the requested reply
  before opening Vercel: Configure.
- `linked-app-unused-store.json`: run read-only Blob status in the same chat
  off camera first. Add `team`, `teamId`, `project`, `projectId`, `store`,
  `storeId` using the full target identity. `--rehearse` chooses **Decline**
  and records `declined`, never `verified`. Only for a preauthorized final
  Development write, set `authorizeDevelopmentWrite` to `true` and omit
  `--rehearse`. The runner requires the matching native confirmation and a
  visible connected tool receipt for that store and Development. It never
  resubmits. On timeout or uncertain outcome, inspect current status and the
  attempt journal before any further action. Reset the fixture, not auth.

## Edit real takes

Recordings go to the worktree's ignored `.local/demo-takes/takes/<scene>/<id>/`.
Older imports at `.local/demo-takes/<scene>/<id>/` still open.
For example, to create `walkthrough` from two takes, then reopen it later:

```sh
pnpm --filter @workspace/demo-studio run studio walkthrough search@001 publish@002
# After saving and stopping the first server:
pnpm --filter @workspace/demo-studio run studio walkthrough
```

Names start with an ASCII letter or digit and may contain `-` and `_`.
`studio@example` is reserved for the sample. The CLI opens one cut at a time.
Use a browser with the capture codec installed (Chrome for H.264). There is no
capture or authentication step in the editor. The loopback server lists local
recordings and loads captures on demand. Treat takes as private; review every
export before sharing it.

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
in full, with optional opening cards on any clip (clear **Chapter title** to
make a clip continue smoothly under the previous chapter without adding a new
outline row). The
[timeline](src/timeline.ts) derives output time from card durations and declared
4× spans. Only uninterrupted latency outside approval through verification is
eligible. Internal-preview tint and disclosure stay locked through cards.
Spotlights track movement; punch-ins ease into the target's initial framing,
hold it without panning, then ease back out. They never enlarge beyond native
pixels. Fades, caption glides, press rings and zooms follow the output clock
in both preview and export. Short intervals shorten the transitions automatically.
Opening cards stay opaque between takes; only the title and accent fade.
Edits go to `.local/demo-takes/cuts/<name>.json`,
not the take. Use one editor at a time; saving replaces the named cut.

## Export and validate

Preview and unit tests need no browser download. For export, install FFmpeg
with `libx264` and `ffprobe` on PATH, then install the matching Playwright shell:

```sh
pnpm --filter @workspace/demo-studio exec playwright-core install chromium --only-shell
pnpm --filter @workspace/demo-studio run export example
```

Replace `example` with a saved cut name. The renderer writes a silent 30 fps MP4
(at `1280×720` for 1× captures, or `2560×1440` for 2× Retina captures) and a
WebVTT sidecar under `.local/demo-takes/exports/`, replacing prior outputs for
that name. Allow temporary disk space for one transparent PNG per frame at
capture scale. The browser and the renderer share the same
[SVG](src/overlay-svg.ts) and local Geist font. FFmpeg crops and scales capture
pixels, composites overlays, and encodes at capture scale. The exporter checks
encoded frame count before publishing.

```sh
pnpm --filter @workspace/demo-studio run test
pnpm --filter @workspace/demo-studio run test:render
pnpm --filter @workspace/demo-studio run test:record
```

The second command uses a real loopback server, Chromium, FFmpeg and ffprobe to
exercise editing, save/reopen and a chapter-to-product transition with an
eased punch-in and tracked spotlight. The third opens a temporary isolated
VS Code profile on port 19322, records the smoke scene, closes the window,
opens the pin and exports it, then removes test data.
