---
title: Evidence v2 format and non-destructive cuts
category: Guides
---

# Evidence v2 format and non-destructive cuts

Every Cut Studio workflow rests on one boundary: **takes are immutable recorded facts**, while **cuts are small, diffable JSON editorial instructions**.

The two frames below come from the exact same recorded take (`deploy-preview@demo`). Only the cut manifest changes between them, choosing where to compress idle wait time at `4×` versus where to hold `1×`, punch in, and spotlight the approval gate:

![Compressed 4x wait window highlighting the verification pipeline with a corner speed pill and caption](../media/cut-stage-4x-wait.png)

![Protected 1x approval beat punched into the approval card with tracked spotlight, press ring, and caption](../media/cut-stage-spotlight.png)

## Evidence v2 directory layout

Each recorded take lives at `<root>/takes/<scene>/<id>/` and is addressed by its pin `scene@id`:

- **`take.json`** — `schemaVersion: 2`, discriminated `media` (`kind: 'video'` with `fps: 30` and exact `frameCount`, or `kind: 'still'` with `durationMs`; `scale: 1 | 2`), `provenance`, and optional `policy` (`disclosure` badge/tint and `pacing`: `'advisory'` default or `'strict'`).
- **`events.jsonl`** — newline-delimited semantic events (`marker`, `wait-start`, `wait-end`, `protect-start`, `protect-end`, `press`).
- **`bounds.jsonl`** — strictly increasing `{ tMs, boxes }` snapshots mapping region names to normalized `[0, 1]` rectangles.
- **`code.json`** *(optional)* — single-pane (`mode: 'static'`) or multi-pane (`mode: 'multi'`) line geometry and symbol ranges.

Existing v1 takes using `provenance.json` remain transparently readable through Cut Studio's read-only compatibility bridge.

## Non-destructive editorial cuts

A cut manifest (`<root>/cuts/<name>.json`) references one or more pinned takes and layers non-destructive edits on top:

- **Honest 4× pacing defaults:** Recorded `idle()` waits seed default `4×` compression in new cuts at exact integer ticks (`12` ticks/ms), keeping source and output clocks synchronized. Under the default `'advisory'` policy, editors can add, trim, or remove `4×` spans anywhere on a take in Studio while every accelerated frame renders an unconditional `4×` indicator; overlapping a `realtime()` beat emits a `realtime-override` diagnostic in Studio and the CLI. Profiles that need hard evidence-gating can opt in with `policy: { pacing: 'strict' }`.
- **Configurable click presentation:** `click()` records raw `{ kind: 'press', x, y }` coordinates once; each clip chooses whether to render animated press rings via `pressRings` (default `true`).
- **Tracked single- and multi-target intervals:** Both `spotlights` and `punches` accept either a single target (`"approval"`, `"lines:7-14"`) or an array of simultaneous targets (`["left:lines:2-8", "right:lines:2-8"]`). Spotlights cut out every rect simultaneously; punches smoothly frame their union bounding box.
- **Still clip duration overrides:** Set `clip.durationMs` on any still clip to pace narration without re-recording the snapshot.
- **Presentation policies:** When a take carries a locked disclosure policy (for example, an internal preview build), both the Studio UI and the Composition engine enforce its badge and tint automatically.
