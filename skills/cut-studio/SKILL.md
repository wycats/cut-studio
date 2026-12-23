---
name: cut-studio
description: Set up Cut Studio, author or update web and VS Code demo scenes in cut-studio.config.ts, record reproducible takes, initialize or edit cuts, and validate or export demos.
---

# Cut Studio Workflow

Use this skill when setting up Cut Studio in a repository, writing or revising scenes in `cut-studio.config.ts`, recording takes, shaping cuts, or verifying MP4/WebVTT exports.

Cut Studio separates **immutable recorded takes** (`capture.mp4` or `capture.png`, `events.jsonl`, `bounds.jsonl`, optional `code.json`) from **non-destructive cuts** (`<root>/cuts/<name>.json`). Record clean evidence once so captions, spotlights, punch-ins, press rings, and 4× speed adjustments can all be tuned afterward without re-recording.

## 1. Orient in the project first

Before editing anything, inspect:
- Existing `cut-studio.config.*` (or `package.json` scripts and dev server entrypoints if setting up fresh).
- If a config already exists, inspect configured scenes and existing takes with `pnpm exec cut-studio scenes` and `pnpm exec cut-studio takes` (or `npx cut-studio ...`).
- Prerequisites when recording or exporting: Node.js 24 LTS (`>= 22.18.0`), `ffmpeg` / `ffprobe` on `PATH`, and Playwright Chromium (`npx playwright-core install chromium --only-shell`).

## 2. Choose the right scene primitive

Export `defineConfig` from `cut-studio/node` as the default export of `cut-studio.config.ts`:

```ts
import { web } from 'cut-studio/capture';
import { defineConfig } from 'cut-studio/node';

export default defineConfig({
  root: './.demo-takes',
  defaultCut: 'launch',
  producer: { name: 'my-app-demo', version: '1.0.0' },
  scenes: {
    'my-flow': web.scene({ /* setup, regions, preflight, run */ }),
  },
});
```

- **`web.scene`** (`cut-studio/capture`): interactive browser flows captured at 30 fps (defaults to `1280×720` at `2×` Retina).
- **`web.snapshot`** (`cut-studio/capture`): single Retina PNG still for diagrams, architecture views, or editor states (`durationMs` stays editable later in Studio).
- **`vscode.scene` / `vscode.snapshot`** (`cut-studio/vscode`): isolated VS Code recordings paired with `defineVscodeStage` (and `use: [copilotChat(...)]` when driving Copilot Chat).

## 3. Structure `setup`, `preflight`, and `run`

- **Self-contained lifecycle in `setup()`:** Start ephemeral local servers on port `0` inside `setup()` and return `{ url, cleanup }` so Cut Studio navigates to the dynamic URL and always tears the server down on success or failure.
- **Keep boot noise out of the video with `preflight()`:** Assert initial cards, inputs, and buttons are visible/enabled in `preflight()` before frame capture starts.
- **Keep `run()` declarative:** Drive controls with `click`, `fill`, `select` (for `<select>` elements), `key`, and `waitFor` (`'visible'`, `'hidden'`, `'enabled'`, `'disabled'`, `'attached'`, `'detached'`; `'enabled'` and `'disabled'` wait for visibility first).
  - `label(text)` defaults to non-exact matching so wrapped `<label>Target region <select>...</select></label>` works with a plain string.
  - `button`, `link`, `text`, and `role` default to exact string matching; pass `{ exact: false }` (or a `RegExp`) when a control includes dynamic badges or counters.

## 4. Declare `regions` for post-recording spotlights and punch-ins

Think like the editor who will open this take in Studio:
- Register every card, panel, toolbar, form control, modal, or confirmation banner that might deserve a spotlight or punch-in later in `regions: { 'config-card': '...', 'approval-gate': '...', 'live-banner': '...' }`.
- Include elements that start hidden (modals, rollout gates, success banners): Cut Studio skips hidden elements and starts recording their bounds the moment they appear.
- If you own the app markup, `[data-cut-region="<id>"]` attributes are discovered automatically alongside `regions`.
- Add `code: monaco({ file: 'path/to/file.ts' })` when a Monaco editor is visible so Studio can highlight exact line ranges and symbols.

## 5. Direct pacing honestly with `idle`, `realtime`, `hold`, and `mark`

Your script records the **default pacing** and **honest intent** for Studio:
- **`idle('reason').waitFor(...)`** for genuine system waiting (builds, verification checks, API calls, model turns). Uninterrupted wait windows automatically seed default `4×` compression in new cuts. Never call actions or `mark()` inside `idle()`.
- **`const beat = realtime('reason')`** for moments meant to be watched at `1×` (user decisions, reveals, reading beats). Reuse the handle across consecutive calls (`beat.hold`, `beat.click`, `beat.select`, `beat.waitFor`) so they coalesce into one continuous protected window; calling `mark()` starts a new window.
- **`hold(ms)`** (`300–1000ms`) after key state transitions so the viewer can read what changed.
- **`mark(name, label)`** at story beats so Studio displays clear timeline anchors.
- Post-recording adjustments remain possible in Studio (every `4×` frame carries an unconditional `4×` badge, and speeding up a `realtime` beat raises an explicit warning unless the take sets `policy: { pacing: 'strict' }`).

## 6. VS Code stages and rehearsals

When working with `vscode.scene`:
- Check `cut-studio stage status` before opening a profile (`cut-studio stage open <profile> <workspace>`), and close isolated stages with `cut-studio stage close <profile>` when done.
- For scenes with `supportsRehearse: true`, run `cut-studio record <scene> --rehearse` first to verify selectors and timing before capturing a live take.

## 7. Verify evidence, seed the cut, and hand off

1. Record the take:
   ```sh
   pnpm exec cut-studio record <scene>
   ```
2. Verify the recorded artifacts under `<root>/takes/<scene>/<id>/`:
   - Confirm `take.json` has the expected dimensions/scale (`2560×1440` at `2×` by default for `1280×720`).
   - Spot-check `events.jsonl` (markers, trusted presses, uninterrupted `wait` windows, coalesced `protect` windows) and `bounds.jsonl` (all declared regions captured when visible).
3. Choose the right handoff:
   - **Interactive editing in Studio:** tell the user to run `pnpm exec cut-studio studio`. When `<root>/cuts/<defaultCut>.json` does not exist yet, Studio opens with the latest recorded take per scene already loaded in memory and writes the cut file on Save.
   - **Headless validation, CI, or scripted cut edits:** initialize the cut file on disk first, then validate or export:
     ```sh
     pnpm exec cut-studio cut init
     pnpm exec cut-studio validate
     pnpm exec cut-studio export --out ./demo.mp4
     ```
   - When the user asks you to draft captions, spotlights, or punch-ins directly, edit `<root>/cuts/<name>.json` after `cut init` using exact region names from `bounds.jsonl` and timestamps from `events.jsonl`, then verify with `cut-studio validate`.
4. **Repository hygiene (`.gitignore`):** Keep `cut-studio.config.ts` (and optionally `<root>/cuts/*.json` if the team tracks editorial cuts in git) committed, and gitignore large recorded media and exports (`<root>/takes/`, `<root>/exports/`).
