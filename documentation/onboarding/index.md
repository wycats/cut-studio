# Record with your agent

Describe the demo you want, let your coding agent drive your app once, and edit the result like a film—not a fragile screen recording.

While your agent walks through the flow in a real browser (or VS Code), Cut Studio records the video alongside where each UI panel lives, which lines of code are visible, and which moments were waiting versus real interaction. Afterward, you open the take in Studio to spotlight panels or lines of code, speed up slow waits, and add captions—without ever re-recording.

![Captured demo app showing tracked UI panels and code lines alongside the recorded screen](../../docs/media/capture-tracked-regions.png)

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

Notice how readable the script stays: `button('Approve release')` and `click(...)` describe what happens on screen, `idle('verification')` marks waiting that Studio can speed up 4×, and reusing `const approval = realtime('approval')` keeps that whole beat playing at 1×. If a timing or step isn't quite right, you can tweak a line directly instead of starting over.

## 4. Record the take

```sh
npx cut-studio record deploy-preview
```

Cut Studio saves each recording as an immutable take under `.demo-takes/takes/deploy-preview/<id>/`:

```text
.demo-takes/takes/deploy-preview/<id>/
├── take.json       # Dimensions, frame rate, and provenance
├── capture.mp4     # Constant 30 fps H.264 video (or capture.png for snapshots)
├── events.jsonl    # Click coordinates, markers, and idle/realtime spans
├── bounds.jsonl    # Tracked UI region positions over time
└── code.json       # Visible Monaco editor line positions & symbols
```

Because takes are immutable, you can experiment freely with captions, spotlights, and pacing without ever re-running the browser. Head to **Step 02** to customize scenes for VS Code, Copilot Chat, or still snapshots—or jump straight to **Step 03** to open Studio and export your video.
