# Record your first take

Capture a web app or VS Code workflow once with Playwright. Alongside the video or Retina still, Cut Studio records DOM region bounds, Monaco line geometry, and semantic wait/protect markers—so you never have to re-record just to fix pacing or callouts.

![Live Playwright capture showing tracked data-cut-region boxes for pipeline and approval alongside Monaco code.json line geometry](../../docs/media/capture-tracked-regions.png)

## 1. Install Cut Studio

Cut Studio requires **Node 22.18+** (for native `.ts` config loading), **Playwright** (`playwright-core` + Chromium), and **FFmpeg** on your `PATH` for MP4 encoding and export.

```sh
pnpm add -D cut-studio playwright-core
```

## 2. Declare a scene in `cut-studio.config.ts`

Today, Cut Studio captures takes from deterministic Playwright scenes declared in `cut-studio.config.ts` at your repo root (interactive click-to-record that emits an editable scene script is coming next).

You don't need to modify your app's HTML to track UI regions: pass existing CSS selectors in `selectors`, or opt into `dataRegions: true` for elements annotated with `data-cut-region="<name>"`. If you aren't sure what selectors your page exposes yet, run `npx playwright codegen http://localhost:3000` (or inspect the page in DevTools) to grab resilient locators first.

Inside `run({ page, recorder })`, `page` is a standard Playwright `Page` and `recorder` records editorial timing and click coordinates. Click any symbol below to inspect its type or jump to its definition:

```ts twoslash
import { setTimeout as delay } from 'node:timers/promises';
import {
  defineWebScene,
  extractMonacoCodeMap,
  trustedClick,
} from 'cut-studio/capture';
import { defineConfig } from 'cut-studio/node';

export default defineConfig({
  root: './.demo-takes',
  defaultCut: 'launch',
  producer: { name: 'acme-demo', version: '1.0.0' },
  scenes: {
    'deploy-preview': defineWebScene({
      url: 'http://localhost:3000',
      viewport: { width: 1280, height: 720 },
      // Track existing DOM elements by CSS selector (no app HTML changes required),
      // and/or opt into automatic [data-cut-region="<name>"] sampling:
      selectors: { pipeline: '#pipeline', approval: '#approval-card' },
      dataRegions: true,
      codeObserver: page => extractMonacoCodeMap(page, { file: 'src/deploy.ts' }),
      async run({ page, recorder }) {
        await delay(150);
        await trustedClick(page.locator('#run-build'), recorder);

        recorder.waitStart('verification');
        await page.locator('#approve:not([disabled])').waitFor();
        recorder.waitEnd();

        recorder.protectStart('approval');
        await trustedClick(page.locator('#approve'), recorder);
        recorder.protectEnd();
      },
    }),
  },
});
```

- `selectors` and `dataRegions: true` sample normalized `[0, 1]` bounding boxes into `bounds.jsonl` so Studio can spotlight or punch into named UI regions without manual keyframes.
- `recorder.waitStart` / `waitEnd` marks idle wait time eligible for 4× compression; `protectStart` / `protectEnd` locks critical beats at 1×.
- `trustedClick` dispatches a real pointer click and logs its coordinates for optional press rings.

## 3. Record immutable evidence

```sh
npx cut-studio record deploy-preview
```

Cut Studio writes a pinned take into `.demo-takes/takes/deploy-preview/<id>/`:

```text
.demo-takes/takes/deploy-preview/<id>/
├── take.json       # Media geometry, provenance, and optional policy
├── capture.mp4     # Constant 30 fps H.264 video (or capture.png for snapshots)
├── events.jsonl    # Markers, press coordinates, wait/protect windows
├── bounds.jsonl    # Tracked [data-cut-region] rectangles over time
└── code.json       # Single- or multi-pane Monaco line geometry
```

Because takes are immutable, you can iterate on your cut freely in Step 02 without re-running the browser.
