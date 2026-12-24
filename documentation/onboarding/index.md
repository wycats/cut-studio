# Record with your agent

In this guide, you'll install Cut Studio, ask your coding agent to add `cut-studio.toml` and a short TypeScript scene module, and run it to capture your first take.

A scene is a small Playwright script that drives your running app (or VS Code) through the flow you want to show. As Cut Studio runs it, it records the video alongside where each UI panel lives, which lines of code are visible, and which moments were waiting versus real interaction. Once the take finishes, you open it in Studio to spotlight panels or lines of code, speed up slow waits, and add captions from that single capture.

![Captured demo app showing tracked UI panels and code lines alongside the recorded screen](../../docs/media/capture-tracked-regions.png)

## 1. Install Cut Studio

Install the standalone native **`cut-studio`** binary (zero Node or FFmpeg required for Studio, validation, stage management, or MP4 export), plus the project-local Capture SDK (`cut-studio` + `playwright-core` on **Node 24 LTS** / `>= 22.18.0`) in repositories that record scenes:

```sh
# Install the native CLI once
brew install wycats/tap/cut-studio

# Add the Capture SDK to the repo you want to record
pnpm add -D cut-studio playwright-core
pnpm exec playwright-core install chromium --only-shell
```

## 2. Give your coding agent the Cut Studio skill

Your coding agent already knows your app's routes, labels, and dev server, so you can install the Cut Studio skill and describe the flow you want to film. *(Interactive click-to-record that emits the same TypeScript scene is coming next.)*

```sh
npx skills add wycats/cut-studio
```

Then ask your agent to set up and record the demo:

> Use the `cut-studio` skill to add a `deploy-preview` scene in `cut-studio.toml` and `scenes/deploy-preview.ts` for our preview deployment flow, starting our dev server cleanly in `setup()`, tracking the key panels as regions, and recording a take.

If your editor or agent does not use `npx skills`, the skill also ships inside `node_modules/cut-studio/skills/cut-studio/SKILL.md` alongside Cut Studio's TypeScript types and README, so you can point your agent straight at that file.

## 3. Read and tweak what the agent writes

Static project configuration lives in `cut-studio.toml`, while the scene module itself reads like the demo script — short, typed, and easy to edit by hand:

```toml
# cut-studio.toml
root = "./.demo-takes"
default_cut = "launch"

[producer]
name = "acme-demo"
version = "1.0.0"

[scenes.deploy-preview]
file = "./scenes/deploy-preview.ts"
```

Click any symbol below to inspect its exact type or jump to its definition:

```ts twoslash
// scenes/deploy-preview.ts
import { monaco, web } from 'cut-studio/capture';

export default web.scene({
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
});
```

Notice how readable the script stays: `button('Approve release')` and `click(...)` describe what happens on screen, `idle('verification')` marks waiting that Studio can speed up 4×, and reusing `const approval = realtime('approval')` keeps that whole beat playing at 1×. If a timing or step isn't quite right, you can tweak a line directly instead of starting over.

## 4. Record the take

```sh
cut-studio record deploy-preview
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

Because takes are immutable, you can experiment freely with captions, spotlights, and pacing from that single recording. Head to [Step 02](./write-a-scene.html) to customize scenes for VS Code, Copilot Chat, or still snapshots, or jump straight to [Step 03](./shape-and-export.html) to open Studio and export your video.
