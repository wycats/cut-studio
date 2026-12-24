---
title: Migrating from 0.2 to 0.3
category: Guides
---

# Migrating from 0.2 to 0.3

Cut Studio `0.3.0` implements [RFC 0004](../rfcs/0004-native-cli-wasm-core-and-media-engine.md): the CLI, project store, Studio HTTP server, VS Code stage manager, and H.264/MP4 + Geist overlay engine now ship as a single standalone native `cut-studio` binary, while the `cut-studio` npm package narrows to the project-local Capture SDK (`cut-studio`, `cut-studio/capture`, `cut-studio/vscode`, and `cut-studio/wasm`).

## 1. Install the native `cut-studio` binary

Install the native CLI once on your machine (or in CI) — no Node runtime, `ffmpeg`, `ffprobe`, or Chromium is required for `studio`, `validate`, `takes`, `cut init`, `stage`, or `export`:

```sh
# Homebrew (macOS / Linux)
brew install wycats/tap/cut-studio

# Or shell installer (macOS / Linux)
curl --proto '=https' --tlsv1.2 -LsSf https://github.com/wycats/cut-studio/releases/latest/download/cut-studio-cli-installer.sh | sh

# Or PowerShell installer (Windows)
powershell -ExecutionPolicy Bypass -c "irm https://github.com/wycats/cut-studio/releases/latest/download/cut-studio-cli-installer.ps1 | iex"
```

Keep the project-local `cut-studio` (`^0.3.0`) and `playwright-core` packages in repositories that author and `record` scenes.

## 2. Split `cut-studio.config.ts` into `cut-studio.toml` + scene modules

Static project metadata, stage profiles, policies, and scene declarations move from `cut-studio.config.ts` into `cut-studio.toml`, while each executable scene becomes a small TypeScript module exporting `web.scene(...)`, `web.snapshot(...)`, `vscode.scene(...)`, or `vscode.snapshot(...)` as its default export.

### Before (`0.2.0`)

```ts
// cut-studio.config.ts
import { web } from 'cut-studio/capture';
import { defineConfig } from 'cut-studio/node';

export default defineConfig({
  root: './.demo-takes',
  defaultCut: 'launch',
  producer: { name: 'acme-web', version: '1.0.0' },
  scenes: {
    'deploy-preview': web.scene({
      url: 'http://localhost:3000/deploys',
      supportsRehearse: true,
      policy: { pacing: 'strict' },
      fixture: { name: 'preview', schema: PreviewFixtureSchema, requires: ['ready'] },
      async run({ button, click, idle, realtime }) {
        await click(button('Run build'));
        await idle('checks').waitFor(button('Approve'), 'enabled');
        await realtime('approval').click(button('Approve'));
      },
    }),
  },
});
```

### After (`0.3.0`)

```toml
# cut-studio.toml
root = "./.demo-takes"
default_cut = "launch"

[producer]
name = "acme-web"
version = "1.0.0"

[scenes.deploy-preview]
file = "./scenes/deploy-preview.ts"
fixture = "preview"
rehearse = true

[scenes.deploy-preview.policy]
pacing = "strict"
```

```ts
// scenes/deploy-preview.ts
import { web } from 'cut-studio/capture';
import { PreviewFixtureSchema } from './fixtures.ts';

export default web.scene({
  url: 'http://localhost:3000/deploys',
  fixture: { schema: PreviewFixtureSchema, requires: ['ready'] },
  async run({ button, click, idle, realtime }) {
    await click(button('Run build'));
    await idle('checks').waitFor(button('Approve'), 'enabled');
    await realtime('approval').click(button('Approve'));
  },
});
```

## 3. Retired APIs and single-owner field mapping

| `0.2.0` API or field | `0.3.0` replacement |
| --- | --- |
| `cut-studio/node` (`defineConfig`, `openProject`, `startStudio`, `exportCut`, `runScene`) | Native `cut-studio` CLI (`cut-studio record`, `studio`, `validate`, `export`, `cut init`, `takes`) |
| `npx cut-studio ...` / npm `"bin"` | Standalone native `cut-studio` binary |
| `defineVscodeStage` / `createMacStage` | `[stage.vscode]` and `[stage.vscode.profiles.<name>]` in `cut-studio.toml` + `cut-studio stage open\|status\|close` |
| `validateVsix(manifest, path)` callback | Declarative `vsix = { name = "...", publisher = "..." }` (optional `version`) in `cut-studio.toml` |
| `profile` on `vscode.scene` / `vscode.snapshot` | `profile = "<name>"` on `[scenes.<id>]` in `cut-studio.toml` (passed into `run({ profile })`) |
| `policy` on scene constructors | `[scenes.<id>.policy]` in `cut-studio.toml` |
| `supportsRehearse: true` on scene constructors | `rehearse = true` on `[scenes.<id>]` in `cut-studio.toml` |
| `fixture.name` in `fixture: { name, schema }` | `fixture = "<name>"` on `[scenes.<id>]` in `cut-studio.toml` (or `--fixture`) |
| Standalone `recordTake()` / `recordSnapshot()` | Declarative `web.scene`, `web.snapshot`, `vscode.scene`, `vscode.snapshot` driven by `cut-studio record <scene>` |

Existing Evidence v2 and legacy v1 takes recorded with `0.2.0` (including `libx264` High-profile B-frame MP4s) remain directly readable, editable in Studio, and exportable by `cut-studio 0.3.0` without re-recording.
