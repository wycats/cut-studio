# Record with your agent

Capture a web app or VS Code workflow once. Alongside the video or Retina still, Cut Studio records named UI region bounds, Monaco line geometry, and editorial timing markers—so you can reshape pacing, spotlights, and captions in Studio without ever re-recording.

![Live Playwright capture showing tracked data-cut-region boxes for pipeline and approval alongside Monaco code.json line geometry](../../docs/media/capture-tracked-regions.png)

## 1. Install Cut Studio

Cut Studio requires **Node 22.18+** (for native `.ts` config loading), **Playwright** (`playwright-core` + Chromium), and **FFmpeg** on your `PATH` for MP4 encoding and export.

```sh
pnpm add -D cut-studio playwright-core
```

## 2. Ask your coding agent to write the scene

Because your coding agent already has access to your app's routes, accessible labels, and running dev server, the fastest way to record a first take is to describe the demo beat-by-beat and let the agent write `cut-studio.config.ts`. *(Interactive click-to-record that emits the exact same readable TypeScript scene is coming next.)*

Paste these rules into your agent prompt alongside the flow you want to film:

> Add a Cut Studio scene in `cut-studio.config.ts` using `defineConfig` from `cut-studio/node` and `web.scene` (or `vscode.scene` with `use: [copilotChat()]`) from `cut-studio/capture` / `cut-studio/vscode`.
>
> - Prefer accessible targets (`button`, `link`, `text`, `label`, `role`) over brittle CSS selectors.
> - Use scene actions (`click`, `fill`, `key`) for recorded interactions.
> - Mark system waiting with `idle('reason').waitFor(...)` so Studio can compress latency 4×.
> - Use `realtime('reason')` for meaningful demonstrations and decisions so Studio keeps them at 1×.
> - Use `hold(ms)` for deliberate viewing beats and `mark(name, label)` for timeline anchors.
> - Declare `regions` for areas we'll want to spotlight or punch into (no app HTML changes required; `[data-cut-region]` attributes are also discovered automatically).
> - Fall back to `page` (standard Playwright) for anything not covered by the scene helpers.

## 3. Read and tweak what the agent writes

Cut Studio's scene API is designed to read like the demo script itself—short, typed, and easy to edit by hand without re-prompting. Click any symbol below to inspect its exact type or jump to its definition:

```ts twoslash
import { monaco, web } from 'cut-studio/capture';
import { defineConfig } from 'cut-studio/node';

export default defineConfig({
  root: './.demo-takes',
  defaultCut: 'launch',
  producer: { name: 'acme-demo', version: '1.0.0' },
  scenes: {
    'deploy-preview': web.scene({
      url: 'http://localhost:3000',
      viewport: { width: 1280, height: 720 },
      regions: {
        pipeline: '#pipeline',
        approval: '.approval-card',
      },
      code: monaco({ file: 'src/deploy.ts' }),
      async run({ button, text, click, idle, realtime, hold, mark }) {
        const approve = button('Approve release');

        await hold(150);
        await click(button('Run checks'));
        await idle('verification').waitFor(approve, 'enabled');

        const approval = realtime('approval');
        await approval.hold(500);
        await approval.click(approve);
        await approval.waitFor(text('Published'));
        await approval.hold(500);

        mark('published', 'Published');
      },
    }),
  },
});
```

Notice what isn't in that file: no manual `recorder` threading, no raw `waitStart`/`waitEnd` bookkeeping, and no nested callback scopes just to keep a multi-step beat in real time. Consecutive operations on `const approval = realtime('approval')` automatically coalesce into one continuous 1× protected window in `events.jsonl`.

## 4. Record immutable evidence

```sh
npx cut-studio record deploy-preview
```

Cut Studio writes a pinned take into `.demo-takes/takes/deploy-preview/<id>/`:

```text
.demo-takes/takes/deploy-preview/<id>/
├── take.json       # Media geometry, provenance, and optional policy
├── capture.mp4     # Constant 30 fps H.264 video (or capture.png for snapshots)
├── events.jsonl    # Markers, press coordinates, idle/realtime windows
├── bounds.jsonl    # Tracked region rectangles over time
└── code.json       # Single- or multi-pane Monaco line geometry & symbols
```

Takes are immutable. Head to **Step 02** to customize scenes for VS Code, Copilot Chat, or still snapshots—or jump straight to **Step 03** to open Studio and export your cut.
