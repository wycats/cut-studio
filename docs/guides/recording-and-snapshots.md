---
title: Recording web, VS Code, and snapshot takes
category: Guides
---

# Recording web, VS Code, and snapshot takes

Cut Studio supports both **live video scenes** (30 fps CDP screencast resampled to constant-frame-rate H.264) and **declarative still snapshots** (1× or 2× Retina PNG captures for diagrams, static screens, and side-by-side code comparisons).

## Tracking UI regions (`regions` and `[data-cut-region]`)

Cut Studio tracks named UI regions into `bounds.jsonl` in three layers that compose cleanly:

1. **Built-in host & capability regions:** `vscode.scene` and `vscode.snapshot` track 21 semantic VS Code workbench surfaces (`editor-left`, `editor-right`, `terminal`, `panel`, `quick-input`, etc.) automatically, and `use: [copilotChat()]` adds the five Chat regions (`chat`, `chat-input`, `chat-response`, `chat-tool`, `chat-confirmation`).
2. **Without modifying your app:** pass `regions: { pipeline: '#pipeline', approval: '.approval-card' }` to `web.scene` or `web.snapshot` (or override any built-in VS Code region; set a key to `false` to disable it, or use `regions.only({ ... })` to disable defaults and automatic discovery).
3. **With declarative attributes:** annotate elements in any web page, HTML diagram, or SVG with `data-cut-region="<id>"`:

```html
<section data-cut-region="pipeline">...</section>
<section data-cut-region="approval">...</section>
```

Both `web.scene` and `web.snapshot` enable `[data-cut-region]` discovery by default alongside explicit `regions`, sampling every tracked element's normalized `[0, 1]` bounding box into `bounds.jsonl` alongside any Monaco code map:

![Recorded web application showing dashed data-cut-region bounds for pipeline and approval alongside Monaco code.json line spans](../media/capture-tracked-regions.png)

## Editorial pacing and semantic events during live recording

Inside `web.scene` or `vscode.scene`, `run(...)` gives you bound target helpers, recorded actions, and reusable `idle` / `realtime` pacing modifiers that write structured events into `events.jsonl`. Click any symbol below to inspect its type:

```ts twoslash
import { monaco, web } from 'cut-studio/capture';

export const deployScene = web.scene({
  url: 'http://localhost:3000',
  regions: { pipeline: '#pipeline', approval: '#approval-card' },
  code: monaco({ file: 'src/deploy.ts' }),
  async run({ button, region, click, idle, realtime, mark }) {
    const approve = button('Approve');
    await click(button('Run build'));

    await idle('verification').waitFor(region('approval'));
    await idle('verification').waitFor(approve, 'enabled');

    const approval = realtime('approval');
    mark('approval-visible', 'Approve');
    await approval.hold(350);
    await approval.click(approve);
    await approval.hold(350);
  },
});
```

- `mark(name, label?)` — named timeline anchor you can snap captions, spotlights, and punches to in Studio.
- `idle(reason)` — marks uninterrupted system waiting eligible for **4× latency compression** (`wait-start` / `wait-end`).
- `realtime(reason)` — marks a critical user beat (such as an approval dialog or verification result) that is **never eligible for acceleration**, even if a wait overlaps it. Consecutive operations on the same handle coalesce into one continuous `protect-start` → `protect-end` window.
- `click(target)` — performs a real Playwright pointer click and emits a normalized `{ kind: 'press', x, y }` event for optional press-ring visualization.

*(If you are integrating a custom capture host or migrating an existing script, the lower-level `defineWebScene` / `defineVscodeScene` primitives with direct `recorder.waitStart`, `recorder.protectStart`, and `trustedClick` remain fully supported.)*

## Single- and multi-pane Monaco code maps

Pass `code: monaco(options)` to record exact line geometry, character widths, and inferred top-level symbol spans into `code.json`:

- **Single visible editor** → emits `mode: 'static'` with targets like `lines:7-14` or `lines:9:3-12:6`.
- **Two side-by-side editors** → emits `mode: 'multi'` with panes `left` and `right` (or `top` and `bottom` when stacked, or custom `panes: ['before', 'after']`), unlocking simultaneous cross-pane targets like `["left:lines:2-8", "right:lines:2-8"]`:

![Multi-pane snapshot take highlighting matching lines across left and right code panes simultaneously](../media/snapshot-multipane-spotlight.png)

- **VS Code splits** → `vscode.scene` and `vscode.snapshot` enable `monaco()` automatically and capture split editors with per-pane active tab filenames (pass `code: false` to opt out).
- **Redacted source text** → `monaco({ includeText: false })` strips `line.text` from `code.json` while still inferring top-level `symbols` for Studio's symbol chips (add `includeSymbols: false` to omit symbols too).
