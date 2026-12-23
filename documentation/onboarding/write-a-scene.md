# Write or tweak a scene

Whether you generated your first scene with a coding agent or wrote it from scratch, a Cut Studio scene records **immutable observations** and **default pacing intent**, while visual presentation and final pacing stay configurable afterward in Studio:

- **Recorded once:** video or Retina still frames, named UI `regions` (`bounds.jsonl`), Monaco line and symbol geometry (`code.json`), timeline `mark()` anchors, and click coordinates from `click()` (`events.jsonl`).
- **Configured later in Studio (`cut.json`):** whether clicks render animated press rings (`pressRings`), which regions or code lines get spotlights or punch-ins, captions, opening cards, still durations, and final `4×` speed intervals.

Every scene combines four building blocks:

- **Targets:** `button()`, `link()`, `text()`, `label()`, `role()`, `testId()`, `css()`, and `region()` return standard Playwright `Locator`s you can chain and compose.
- **Actions & waits:** `click()` records pointer coordinates for optional press rings in Studio; `fill()`, `key()`, `hold()`, `mark()`, and `waitFor(target, state?)` (`visible`, `hidden`, `enabled`, `disabled`, `attached`, `detached`) drive the app cleanly.
- **Default pacing intent:** `idle(reason)` seeds default `4×` compression in new cuts; `realtime(reason)` marks beats intended for `1×` so Studio and the CLI warn you if you later speed across them. You can adjust, remove, or add `4×` intervals afterward in Studio, and every accelerated frame displays a visible `4×` badge in output.
- **Observations:** `regions` tracks named bounding boxes into `bounds.jsonl`; `code: monaco(...)` tracks editor line geometry and top-level symbols into `code.json`.

## VS Code scenes with composable capabilities

`vscode.scene` ships with built-in semantic workbench regions (`editor-left`, `editor-right`, `terminal`, `panel`, `sidebar`, `quick-input`, and more), automatic Monaco code tracking, and `workbench.command(...)`.

Extension-specific workflows plug in cleanly through `use: [...]`. Adding `copilotChat()` contributes the five Chat regions (`chat`, `chat-input`, `chat-response`, `chat-tool`, `chat-confirmation`), runs Copilot readiness checks in preflight, and injects a typed `chat` helper into `run(...)`. Click any symbol below to inspect its type:

```ts twoslash
import { monaco } from 'cut-studio/capture';
import { defineConfig } from 'cut-studio/node';
import { copilotChat, defineVscodeStage, vscode } from 'cut-studio/vscode';

export default defineConfig({
  root: './.demo-takes',
  stage: defineVscodeStage({
    profiles: {
      demo: { defaultPort: 9333 },
    },
  }),
  scenes: {
    'explain-approval': vscode.scene({
      profile: 'demo',
      use: [copilotChat({ modelLabel: 'GPT-5' })],
      code: monaco({ panes: ['implementation', 'tests'] }),
      async preflight({ region, waitFor }) {
        await waitFor(region('editor-left'));
        await waitFor(region('editor-right'));
        await waitFor(region('chat-input'));
      },
      async run({ chat, workbench, idle, realtime, mark }) {
        const turn = await chat.submit(
          'Explain how the approval gate works and how the tests verify it.',
        );

        await idle('model').run(() =>
          turn.waitForResponse({ expectText: /approval/i }),
        );
        mark('explanation-ready', 'Explanation');

        const review = realtime('review');
        await review.hold(1200);
        await review.run(() => workbench.command('View: Focus Second Editor Group'));
        await review.hold(1500);
        mark('reviewed', 'Tests');
      },
    }),
  },
});
```

Every `region(...)` call gets full TypeScript autocomplete for both the built-in workbench regions (`editor-left`, `editor-right`) and the Chat regions contributed by `copilotChat()` (`chat-input`, `chat-response`, `chat-confirmation`), and `chat.submit()` tracks the turn's response count automatically.

## Still snapshots for diagrams and split-pane code

For static screens, architecture diagrams, or side-by-side code comparisons, swap `.scene` for `.snapshot`. Snapshots expose the same targeting vocabulary inside `prepare(...)` without live pacing primitives:

```ts
import { monaco, web } from 'cut-studio/capture';
import { defineConfig } from 'cut-studio/node';

export default defineConfig({
  scenes: {
    'evidence-split': web.snapshot({
      url: 'http://localhost:3000/split-pane.html',
      durationMs: 6000,
      code: monaco({ panes: ['evidence', 'cut'] }),
      async prepare({ region, waitFor }) {
        await waitFor(region('evidence-pane'));
        await waitFor(region('cut-pane'));
      },
    }),
  },
});
```

For the full reference on every target helper, wait state, VS Code region, redaction option (`monaco({ includeText: false })`), and authoring custom capabilities with `defineCapability(...)`, see [Interacting with the screen](/documents/interacting-with-the-screen.html). Next, head to [Step 03](./shape-and-export.html) to shape your cut in Studio and export MP4 + WebVTT.
