---
title: Project and scene configuration
category: Guides
---

# Project and scene configuration

Place a `cut-studio.toml` at your package or repository root so every native `cut-studio` command automatically discovers your artifact `root`, `default_cut`, `producer`, optional VS Code `stage` profiles, and named `scenes`.

Because static configuration lives in TOML rather than TypeScript, `studio`, `validate`, `takes`, `cut init`, `stage`, and `export` run directly in the standalone `cut-studio` binary with no Node runtime, `ffmpeg`, or headless Chromium. Executable scene modules live in their own `.ts` files and run only during `cut-studio record <scene>`.

## Web application config

Declare project settings and scene entries in `cut-studio.toml`, and export `web.scene(...)` (live video) or `web.snapshot(...)` (still capture) as the default export of each scene module:

```toml
# cut-studio.toml
root = "./.demo-takes"
default_cut = "launch"

[producer]
name = "acme-web"
version = "1.0.0"

[scenes.deploy-preview]
file = "./scenes/deploy-preview.ts"

[scenes.architecture-diagram]
file = "./scenes/architecture-diagram.ts"
```

Click any symbol below to inspect its type or jump to its definition:

```ts twoslash
// scenes/deploy-preview.ts
import { monaco, web } from 'cut-studio/capture';

export default web.scene({
  url: 'http://localhost:3000/deploys',
  viewport: { width: 1280, height: 720 },
  regions: { controls: '#controls', confirm: '#confirm-card' },
  code: monaco({ file: 'deploy.ts' }),
  async run({ button, region, click, idle, realtime, hold, mark }) {
    await hold(150);
    await click(button('Run build'));
    await idle('preview-check').waitFor(region('confirm'));

    const approval = realtime('approval');
    mark('approval-visible', 'Approve');
    await approval.click(button('Approve'));
    await approval.hold(300);

    mark('verified', 'Published');
  },
});
```

```ts
// scenes/architecture-diagram.ts
import { web } from 'cut-studio/capture';

export default web.snapshot({
  url: 'http://localhost:3000/diagrams/architecture.html',
  durationMs: 6000,
});
```

Running `cut-studio record deploy-preview` captures the live screen along with every configured region selector, `[data-cut-region]` element, and Monaco line span into immutable Evidence v2:

![Captured demo application overlaid with its recorded data-cut-region bounds and Monaco code.json line geometry](../media/capture-tracked-regions.png)

## Multi-profile VS Code extension config

Configure isolated macOS VS Code stage profiles, declarative `.vsix` checks, and presentation policies in `cut-studio.toml`, then reference `profile = "<name>"` on each VS Code scene entry. `vscode.scene` and `vscode.snapshot` include built-in semantic VS Code workbench regions, default Monaco code tracking, and composable `use: [copilotChat(...)]` capabilities:

```toml
# cut-studio.toml
root = "./.demo-takes"
default_cut = "release"

[producer]
name = "acme-vscode"

[stage.vscode]
storage_root = "~/.cache/acme-vscode-demo"

[stage.vscode.profiles.marketplace]
default_port = 9322
vsix = { name = "acme-vscode", publisher = "acme" }

[stage.vscode.profiles.internal]
default_port = 9323
build_scope = "internal-preview"
proposed_api_extensions = ["acme.acme-vscode"]
vsix = { name = "acme-vscode", publisher = "acme-internal" }

[stage.vscode.profiles.internal.policy.disclosure]
text = "Internal preview · Not in Marketplace"
tint = "preview"

[scenes.workbench-smoke]
file = "./scenes/workbench-smoke.ts"
profile = "marketplace"

[scenes.chat-approval]
file = "./scenes/chat-approval.ts"
profile = "internal"

[scenes.split-comparison]
file = "./scenes/split-comparison.ts"
profile = "marketplace"
```

```ts
// scenes/chat-approval.ts
import { monaco } from 'cut-studio/capture';
import { copilotChat, vscode } from 'cut-studio/vscode';

export default vscode.scene({
  requireVsix: true,
  use: [copilotChat({ modelLabel: 'GPT-5' })],
  code: monaco({ panes: ['implementation', 'tests'] }),
  async run({ chat, idle, realtime, mark }) {
    const turn = await chat.submit('Deploy this workspace');
    const confirm = await idle('tool').run(() =>
      turn.waitForConfirmation({ match: /deploy/i }),
    );
    await realtime('approval').run(() => confirm.allow());
    mark('approved', 'Approved');
  },
});
```

Any CLI flag (`--root`, `--config`) or environment variable (`CUT_STUDIO_ROOT`, `CUT_STUDIO_CUT`, `CUT_STUDIO_CONFIG`) overrides the discovered configuration on a per-invocation basis.

For full details on targets, waiting, pacing handles, built-in VS Code regions, and custom capabilities, see **Interacting with the screen**. Upgrading from `0.2.0`? See **Migrating from 0.2 to 0.3**. The lower-level `defineWebScene`, `defineWebSnapshot`, `defineVscodeScene`, and `defineVscodeSnapshot` constructors remain exported for custom capture integrations.
