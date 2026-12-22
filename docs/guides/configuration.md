---
title: Project and scene configuration
category: Guides
---

# Project and scene configuration

Place a `cut-studio.config.ts` (or `.mts`, `.mjs`, `.js`) at your package or repository root so every `cut-studio` command automatically discovers your artifact `root`, `defaultCut`, `producer`, optional VS Code `stage` profiles, and named `scenes`.

Because `cut-studio` targets Node `>= 22.18.0`, `.ts` config files load directly through Node's native type stripping with no separate build step.

## Web application config

Use `web.scene` for live video takes and `web.snapshot` for declarative still captures. Click any symbol below to inspect its type or jump to its definition:

```ts twoslash
import { monaco, web } from 'cut-studio/capture';
import { defineConfig } from 'cut-studio/node';

export default defineConfig({
  root: './.demo-takes',
  defaultCut: 'launch',
  producer: { name: 'acme-web', version: '1.0.0' },
  scenes: {
    'deploy-preview': web.scene({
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
    }),
    'architecture-diagram': web.snapshot({
      url: 'http://localhost:3000/diagrams/architecture.html',
      durationMs: 6000,
    }),
  },
});
```

Running `cut-studio record deploy-preview` captures the live screen along with every configured region selector, `[data-cut-region]` element, and Monaco line span into immutable Evidence v2:

![Captured demo application overlaid with its recorded data-cut-region bounds and Monaco code.json line geometry](../media/capture-tracked-regions.png)

## Multi-profile VS Code extension config

`vscode.scene` and `vscode.snapshot` include built-in semantic VS Code workbench regions, default Monaco code tracking, and composable `use: [copilotChat(...)]` capabilities:

```ts
import { monaco } from 'cut-studio/capture';
import { defineConfig } from 'cut-studio/node';
import {
  copilotChat,
  defineVscodeStage,
  vscode,
  workbenchSmokeScene,
} from 'cut-studio/vscode';

export default defineConfig({
  root: './.demo-takes',
  defaultCut: 'release',
  producer: { name: 'acme-vscode' },
  stage: defineVscodeStage({
    storageRoot: '~/Library/Application Support/acme-vscode-demo',
    profiles: {
      marketplace: {
        defaultPort: 9322,
        vsix: { name: 'acme-vscode', publisher: 'acme' },
      },
      internal: {
        defaultPort: 9323,
        buildScope: 'internal-preview',
        proposedApiExtensions: ['acme.acme-vscode'],
        vsix: { name: 'acme-vscode', publisher: 'acme-internal' },
        policy: {
          disclosure: {
            text: 'Internal preview · Not in Marketplace',
            tint: 'preview',
          },
        },
      },
    },
  }),
  scenes: {
    'workbench-smoke': workbenchSmokeScene({ profile: 'marketplace' }),
    'chat-approval': vscode.scene({
      profile: 'internal',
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
    }),
    'split-comparison': vscode.snapshot({
      profile: 'marketplace',
      durationMs: 6000,
    }),
  },
});
```

Any CLI flag (`--root`, `--config`) or environment variable (`CUT_STUDIO_ROOT`, `CUT_STUDIO_CUT`, `CUT_STUDIO_CONFIG`) overrides the discovered configuration on a per-invocation basis.

For full details on targets, waiting, pacing handles, built-in VS Code regions, and custom capabilities, see **Interacting with the screen**. The lower-level `defineWebScene`, `defineWebSnapshot`, `defineVscodeScene`, and `defineVscodeSnapshot` constructors remain exported for custom capture integrations.
