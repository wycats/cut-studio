---
title: Recording web, VS Code, and snapshot takes
category: Guides
---

# Recording web, VS Code, and snapshot takes

Cut Studio supports both **live video scenes** (30 fps CDP screencast resampled to constant-frame-rate H.264) and **declarative still snapshots** (1× or 2× Retina PNG captures for diagrams, static screens, and side-by-side code comparisons).

## Tracking UI regions (`selectors` and `[data-cut-region]`)

Cut Studio tracks named UI regions into `bounds.jsonl` in two ways that can be used separately or combined:

1. **Without modifying your app:** pass `selectors: { pipeline: '#pipeline', approval: '.approval-card' }` to `defineWebScene` or `defineWebSnapshot`. To discover selectors on an existing page quickly, run `npx playwright codegen <url>` or inspect elements in DevTools.
2. **With declarative attributes:** annotate elements in any web page, HTML diagram, or SVG with `data-cut-region="<id>"`:

```html
<section data-cut-region="pipeline">...</section>
<section data-cut-region="approval">...</section>
```

`defineWebSnapshot` enables `dataRegions: true` by default (and `defineWebScene` accepts `dataRegions: true` alongside explicit `selectors`), sampling every tracked element's normalized `[0, 1]` bounding box into `bounds.jsonl` alongside any Monaco code map:

![Recorded web application showing dashed data-cut-region bounds for pipeline and approval alongside Monaco code.json line spans](../media/capture-tracked-regions.png)

## Semantic events during live recording

Inside a `defineWebScene` or `defineVscodeScene` `run({ page, recorder })` callback, `page` is a standard Playwright `Page` and `recorder` writes structured events into `events.jsonl`:

```ts twoslash
import { defineWebScene, trustedClick } from 'cut-studio/capture';

export const deployScene = defineWebScene({
  url: 'http://localhost:3000',
  selectors: { pipeline: '#pipeline', approval: '#approval-card' },
  async run({ page, recorder }) {
    await trustedClick(page.locator('#run-build'), recorder);

    recorder.waitStart('verification');
    await page.locator('#approval-card').waitFor({ state: 'visible' });
    recorder.waitEnd();

    recorder.protectStart('approval');
    recorder.mark('approval-visible', 'Approve');
    await trustedClick(page.locator('#approve'), recorder);
    recorder.protectEnd();
  },
});
```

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
