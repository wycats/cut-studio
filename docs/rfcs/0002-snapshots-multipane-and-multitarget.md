---
title: "RFC 0002: Declarative Snapshots, Still Duration Overrides, Multi-Pane Code Maps, and Multi-Target Intervals"
category: RFCs
stage: recommended
---

# RFC 0002: Declarative Snapshots, Still Duration Overrides, Multi-Pane Code Maps, and Multi-Target Intervals

- **Status:** Accepted (`0.2.0`)
- **Target repository:** `wycats/cut-studio`
- **Target entry points:** `cut-studio`, `cut-studio/node`, `cut-studio/capture`, `cut-studio/vscode`, Studio UI

## Summary

This RFC completes still-frame and split-pane authoring in `cut-studio` with four additions that build directly on Evidence v2's existing `kind: 'still'` media schema, `-loop 1` FFmpeg export, and multi-rect SVG spotlight mask:

1. **First-class snapshot scenes (`recordSnapshot`, `defineWebSnapshot`, `defineVscodeSnapshot`) and `[data-cut-region]` bounds sampling (`dataRegionBounds`)** so architectural diagrams, static screens, and editor states record through `cut-studio record <scene>` without a screencast loop or fake `EvidenceRecorder`.
2. **Non-destructive still clip duration overrides (`clip.durationMs`)** so pacing a still shot for narration happens in the cut manifest and Studio inspector without re-capturing immutable evidence.
3. **Multi-pane static code maps (`CodeMap` `mode: 'multi'`)** so side-by-side and stacked Monaco editors (such as split-pane VS Code comparisons) record every visible editor pane in `code.json` and resolve `<pane>:lines:...` targets alongside backward-compatible single-pane `lines:...` targets.
4. **Simultaneous multi-target intervals (`target: Target | Target[]`)** on both spotlights and punches so a single beat can spotlight two diagram nodes or two code panes at once, or punch into their union box, with full editing support in Studio.

## Motivation

`cut-studio@0.1.0` was designed around live product recordings: `recordTake` streams CDP screencast frames at 30 fps, resamples them to CFR video, records semantic events and DOM bounds over time, and optionally extracts a single Monaco editor's line geometry into `code.json`. Evidence v2 already included `StillMediaSchema` (`kind: 'still'`) and multi-rect `spotlightRects` rendering for the bundled synthetic example, but authoring real architectural walkthroughs and cross-repository code explainers exposed four practical gaps.

First, recording a still diagram or a VS Code editor layout had no public capture path. Calling `defineWebScene` or `defineVscodeScene` started a screencast, required an `EvidenceRecorder` `run()` callback, and produced an MP4 even when nothing on screen moved. Authors working with custom HTML/SVG diagrams also had to duplicate every element's identifier in a `selectors` map instead of annotating diagram nodes directly with `data-cut-region="<id>"`.

Second, a still take's `media.durationMs` is fixed when the take is recorded, yet the right duration for a narrated still clip is an editorial decision made while writing captions in Studio. Editing a caption that runs 7.5 seconds on a 5-second still forced either hand-editing immutable `take.json` or re-running capture with a different default duration.

Third, `extractMonacoCodeMap` selected only the single largest visible `.monaco-editor` on the page. Side-by-side code comparisons—a core pattern for explaining how two packages or protocols fit together—could only spotlight one pane.

Fourth, every spotlight and punch interval accepted only a single `target: string`. Showing the relationship between two diagram boxes or matching declarations across left and right code panes was impossible in one beat.

All four additions fit cleanly inside `cut-studio`'s existing acyclic four-layer architecture (`core` → `node` / `capture` → `vscode` → `cli`) and remain 100% backward-compatible with `0.1.0` takes and cuts.

## Guide-Level Explanation

### Capturing a diagram snapshot with `[data-cut-region]`

An HTML or SVG diagram marks spotlightable regions directly in markup using `data-cut-region`:

```html
<svg viewBox="0 0 1280 720">
  <g data-cut-region="kit-policy">...</g>
  <g data-cut-region="api-capabilities">...</g>
  <g data-cut-region="scb-proxy">...</g>
</svg>
```

In `cut-studio.config.ts`, `defineWebSnapshot` captures that page as a Retina `2×` PNG still take (`capture.png`), samples all `[data-cut-region]` elements automatically (`dataRegions` defaults to `true`), and writes a valid Evidence v2 take directory:

```ts
import { defineWebSnapshot } from 'cut-studio/capture';
import { defineConfig } from 'cut-studio/node';

export default defineConfig({
  root: './.takes',
  defaultCut: 'walkthrough',
  scenes: {
    'architecture-map': defineWebSnapshot({
      url: 'http://localhost:4321/diagrams/architecture.html',
      durationMs: 6000,
    }),
  },
});
```

Running `cut-studio record architecture-map` launches headless Chromium at `1280×720` (`deviceScaleFactor: 2`), waits for the page to load, runs optional `preflight` and `prepare` hooks, takes a PNG screenshot, samples `[data-cut-region]` and any explicit `selectors` at `tMs: 0`, and writes `take.json`, `capture.png`, `events.jsonl`, and `bounds.jsonl`.

### Capturing a split-pane VS Code comparison

`defineVscodeSnapshot` attaches to a configured VS Code stage profile, inherits the profile's `PresentationPolicy` and build provenance just like `defineVscodeScene`, runs optional `preflight` and `prepare` hooks (for example, opening two files side-by-side and scrolling to the relevant symbols), and captures a PNG screenshot together with a multi-pane `code.json`:

```ts
import { defineConfig } from 'cut-studio/node';
import { defineVscodeSnapshot, defineVscodeStage } from 'cut-studio/vscode';

export default defineConfig({
  root: './.takes',
  stage: defineVscodeStage({
    profiles: {
      main: { defaultPort: 9322 },
    },
  }),
  scenes: {
    'core-comparison': defineVscodeSnapshot({
      profile: 'main',
      durationMs: 8000,
      // Optional override; two side-by-side panes default to 'left' and 'right'.
      paneNames: ['kit', 'api'],
      async prepare({ page }) {
        // Arrange split editors before capturing the single still frame.
      },
    }),
  },
});
```

### Editing duration and multi-target intervals in Studio

Opening the cut in `cut-studio studio` reveals three new capabilities when working with still takes and multi-pane code maps:

- **Still duration:** For still clips, the inspector's Canvas section shows a **Duration (s)** field. Extending the duration expands the timeline ruler and lanes immediately; shortening trims overhanging interval tails (undoable as one `Cmd/Ctrl+Z` step) and refuses to shorten past the latest interval's `startMs` so intervals are never silently deleted.
- **Multi-pane code targeting:** Arming **Spotlight** or **Punch in** overlays an interactive code grid on every pane in `code.json`. The inspector displays pane tabs (`left · caveats.ts`, `right · capability.ts`) above the symbol pills and line-range inputs.
- **Simultaneous multi-target spotlights and punches:** With a spotlight or punch interval selected (or at the playhead), Shift-clicking another region, Shift-dragging across another code pane, Shift-clicking a symbol pill, or clicking **+ Target** in the inspector appends that target to the interval (`target: ['left:lines:8-38', 'right:lines:21-50']`). Spotlights cut out every target rectangle simultaneously through the dim scrim; punches frame the union box of all targets. Each target appears as a removable chip (`×`) in the inspector.

## Reference-Level Explanation

### Target grammar and multi-target intervals (`cut-studio`)

`TargetSchema` extends code line targets with an optional `<pane>:` prefix validated against `NameSchema` (`[a-zA-Z0-9_-]+`):

- Region target: `confirm`, `kit-policy`
- Single-pane code target: `lines:12`, `lines:12-18`, `lines:12:4-12:10`
- Multi-pane code target: `left:lines:12-18`, `right:lines:40:2-46:18`

`TargetValueSchema` accepts either a single `TargetSchema` string or a non-empty array of 1 to 16 `TargetSchema` strings (`Target | Target[]`). Both `SpotlightSchema` and `PunchSchema` use `TargetValueSchema` for `target`.

`resolveTarget(take, target, tMs)` resolves every target in `targetList(target)` strictly—if any member fails to resolve at `tMs`, the entire target fails to resolve and `validateCut` reports the missing target(s) at `startMs`. Resolved code and region rectangles flatten into `regions` (rendered as simultaneous cutouts by `renderOverlay`'s `fill-rule="evenodd"` spotlight mask), while `bounds` holds their tight union rectangle (used for punch-in camera framing).

Canonical helper functions exported from `cut-studio`:

- `targetList(value)` — normalizes `TargetValue` to `readonly string[]`.
- `compactTargets(targets)` — collapses a 1-element array back to a bare string.
- `addTarget(current, next)` / `removeTarget(current, index)` — deduplicating add and safe remove (returning `undefined` if removing the final target).
- `codePanes(code)` / `codeSurfaceFor(code, pane?)` / `hitTestCodePanes(code, take, view, x, y)` — uniform access across both single-pane and multi-pane code maps.

### Multi-pane `CodeMap` schema and extraction (`cut-studio`, `cut-studio/capture`)

`CodeMapSchema` is a discriminated union on `mode`:

```ts
export const CodeSurfaceSchema = z.strictObject({
  file: z.string().trim().min(1).max(260),
  x: normalized,
  width: positiveNormalized,
  textX: normalized.optional(),
  charWidth: positiveNormalized.optional(),
  lines: z.array(CodeLineSchema).min(1),
  symbols: z.array(CodeSymbolSchema).default([]),
});

export const SingleCodeMapSchema = CodeSurfaceSchema.extend({
  mode: z.literal('static'),
});

export const MultiCodeMapSchema = z.strictObject({
  mode: z.literal('multi'),
  panes: z.record(NameSchema, CodeSurfaceSchema).refine(
    panes => Object.keys(panes).length >= 1,
    'Multi-pane code map requires at least one pane',
  ),
});

export const CodeMapSchema = z.discriminatedUnion('mode', [
  SingleCodeMapSchema,
  MultiCodeMapSchema,
]);
```

`extractMonacoCodeMap(page, options?)` inspects every visible `.monaco-editor` with rendered `.view-lines` and `.line-numbers`, reading each pane's filename from its enclosing `.editor-group-container` active tab (falling back to page-level active tab or `options.file`).

- When exactly one editor is visible and `options.paneNames` is not supplied, `extractMonacoCodeMap` emits the classic `mode: 'static'` shape, preserving 100% compatibility with `0.1.0`.
- When two or more editors are visible (or `options.paneNames` is supplied), `orderAndKeyPanes` orders panes visually (left-to-right for side-by-side layouts, top-to-bottom for stacked layouts, and row-major for grids) and assigns deterministic keys:
  - 2 side-by-side panes: `'left'`, `'right'`
  - 2 stacked panes: `'top'`, `'bottom'`
  - 3 or more panes: `'pane-1'`, `'pane-2'`, …
  - Custom `options.paneNames`: exact names in visual order (validated against `NameSchema` and checked for duplicates and length).

### Still clip duration overrides (`cut-studio`, `cut-studio/node`)

`ClipSchema` adds an optional `durationMs: durationSchema.optional()`.

- `validateCut(cut, takes)` rejects `clip.durationMs` on any clip whose take has `media.kind !== 'still'`.
- `clipSourceDurationTicks(clip, take)`, `clipSourceExactDurationMs(clip, take)`, and `clipSourceDurationMs(clip, take)` resolve `clip.durationMs ?? take.media.durationMs` for stills and `take.media.frameCount` ticks for video. All timeline layout, `compose`, `planFrames`, `editableTrimLimits`, WebVTT generation, and Studio ruler/lane/transport calculations read these helpers.
- `stillDurationFloorMs(clip)` returns the highest `startMs + 1` across all intervals (`captions`, `spotlights`, `punches`, `compression`) on the clip (or `1` when no intervals exist).
- `resizeStillClip(clip, durationMs)` validates `durationMs >= stillDurationFloorMs(clip)` (throwing an actionable error if shortening would drop an interval), trims any overhanging interval tails where `endMs > durationMs`, and sets `clip.durationMs = durationMs`.
- `ffmpegArgs` already uses `-loop 1` for `kind: 'still'` takes and derives output frame counts from `planFrames`, so an edited `clip.durationMs` automatically exports the exact updated duration and frame count.

### Snapshot recording and `[data-cut-region]` bounds (`cut-studio/capture`, `cut-studio/vscode`)

`dataRegionBounds(page)` queries `[data-cut-region]` across HTML and SVG elements in the document, validates each non-empty `data-cut-region` attribute against `NameSchema`, skips hidden or zero-area elements, and returns normalized viewport rectangles (explicit `selectors` take precedence on name collisions). `samplePageBounds(page, { selectors, dataRegions, guard })` merges explicit selectors and data regions; `cdpCapture` and `defineWebScene` accept `dataRegions?: boolean` (default `false` for video scenes, `true` for `defineWebSnapshot`).

`recordSnapshot(options)` in `cut-studio/capture` captures a single still take atomically into `<root>/takes/<scene>/<id>/`:

- Captures either via `page.screenshot({ type: 'png' })` (reading exact pixel dimensions from the PNG IHDR header and deriving `scale` from viewport DPR) or via an injected `capture()` function for hermetic testing or custom SVG/PNG producers.
- Samples bounds once at `tMs: 0` (when a `page` is supplied) and runs an optional `codeObserver` to write `code.json`.
- Writes `capture.png` (or `capture.svg`), empty `events.jsonl`, `bounds.jsonl`, and `take.json` with `media.kind: 'still'` and `durationMs` (default `5000`).

`defineWebSnapshot(config)` (`kind: 'web:snapshot'`) and `defineVscodeSnapshot(config)` (`kind: 'vscode:snapshot'`) return `SceneDefinition` values compatible with `defineConfig`, `runScene`, `cut-studio scenes`, and `cut-studio record <scene>`. Both reject `--rehearse`, validate fixtures and preflight probes before capture, support an optional `prepare` hook (no `EvidenceRecorder`), and preserve profile policy and provenance inheritance for VS Code stages.

## Drawbacks

Adding multi-target arrays and pane-prefixed code targets increases the surface area of Studio's targeting and inspector controls. To keep single-target editing just as direct as in `0.1.0`, plain clicks and drags still replace a single target, inline edge handles stay focused on single-target code spotlights, and multi-target actions stay behind Shift-click/Shift-drag or the explicit **+ Target** button.

Switching whole-line code drag from `Shift` to `Alt` frees `Shift` for its standard multi-select/add-target meaning across regions, symbols, and code panes. Clicking or dragging from the line-number gutter continues to select whole lines without any modifier key.

## Rationale and Alternatives

### Snapshots as `SceneDefinition`s vs. a separate `cut-studio snapshot` CLI command

Because `cut-studio` already executes scenes polymorphically through `SceneDefinition`, implementing `defineWebSnapshot` and `defineVscodeSnapshot` as scene definitions lets a single `cut-studio.config.ts` mix live video recordings, diagram snapshots, and split-pane code snapshots under one `scenes` table. `cut-studio scenes` lists all of them (`web`, `web:snapshot`, `vscode:<profile>`, `vscode:snapshot:<profile>`), and `cut-studio record <id>` works identically for every scene in a project.

### `clip.durationMs` on the cut vs. mutating `take.json`

Evidence directories are immutable receipts of what was captured. Putting the duration override on `ClipSchema` preserves take immutability, lets two clips reuse the same still take at different durations (for example, an overview card held for 4 seconds and revisited later for 7 seconds), and keeps duration changes inside Studio's undo/redo history and `cuts/<name>.json` diff.

### Rejecting `clip.durationMs` on video takes

Allowing `durationMs` on video takes would silently imply trimming or freeze-framing moving footage, which carries very different semantics (in/out points, audio/event alignment, latency windows). Restricting `clip.durationMs` to `kind: 'still'` takes keeps the contract unambiguous while leaving clip in/out trimming open for a dedicated future design.

### Discriminated union `CodeMap` vs. migrating single-pane to `panes: { main }`

Keeping `mode: 'static'` alongside `mode: 'multi'` preserves full compatibility with existing `0.1.0` `code.json` files and existing `lines:10-14` cuts while making multi-pane geometry explicit whenever two or more editors are captured or `paneNames` is specified.
