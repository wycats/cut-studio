---
title: Recording web, VS Code, and snapshot takes
category: Guides
---

# Recording web, VS Code, and snapshot takes

Cut Studio supports both **live video scenes** (30 fps CDP screencast resampled to constant-frame-rate H.264) and **declarative still snapshots** (1× or 2× Retina PNG captures for diagrams, static screens, and side-by-side code comparisons).

## Automatic `[data-cut-region]` bounds sampling

Annotate elements in any web page, HTML diagram, or SVG directly with `data-cut-region="<id>"`:

```html
<section data-cut-region="pipeline">...</section>
<section data-cut-region="approval">...</section>
```

`defineWebSnapshot` enables `dataRegions: true` by default (and `defineWebScene` accepts `dataRegions: true` alongside explicit `selectors`), sampling every annotated element's normalized `[0, 1]` bounding box into `bounds.jsonl` alongside any Monaco code map:

![Recorded web application showing dashed data-cut-region bounds for pipeline and approval alongside Monaco code.json line spans](../media/capture-tracked-regions.png)

## Semantic events during live recording

Inside a `defineWebScene` or `defineVscodeScene` `run()` callback, `recorder` writes structured events into `events.jsonl`:

- `recorder.mark(name, label?)` — named timeline anchor you can snap captions, spotlights, and punches to in Studio.
- `recorder.waitStart(reason)` / `recorder.waitEnd()` — marks an idle or build wait window eligible for **4× latency compression**.
- `recorder.protectStart(reason)` / `recorder.protectEnd()` — marks a critical user beat (such as an approval dialog or verification result) that is **never eligible for acceleration**, even if a wait overlaps it.
- `trustedClick(locator, recorder)` — performs a real Playwright pointer click and emits a normalized `{ kind: 'press', x, y }` event for optional press-ring visualization.

## Single- and multi-pane Monaco code maps

Pass `codeObserver: page => extractMonacoCodeMap(page)` to record exact line geometry, character widths, and inferred top-level symbol spans into `code.json`:

- **Single visible editor** → emits `mode: 'static'` with targets like `lines:7-14` or `lines:9:3-12:6`.
- **Two side-by-side editors** → emits `mode: 'multi'` with panes `left` and `right` (or `top` and `bottom` when stacked, or custom `paneNames`), unlocking simultaneous cross-pane targets like `["left:lines:2-8", "right:lines:2-8"]`:

![Multi-pane snapshot take highlighting matching lines across left and right code panes simultaneously](../media/snapshot-multipane-spotlight.png)

- **VS Code splits** → `defineVscodeSnapshot` captures split editors automatically with per-pane active tab filenames.
