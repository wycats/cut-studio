---
title: Project and scene configuration
category: Guides
---

# Project and scene configuration

Place a `cut-studio.config.ts` (or `.mts`, `.mjs`, `.js`) at your package or repository root so every `cut-studio` command automatically discovers your artifact `root`, `defaultCut`, `producer`, optional VS Code `stage` profiles, and named `scenes`.

Because `cut-studio` targets Node `>= 22.18.0`, `.ts` config files load directly through Node's native type stripping with no separate build step.

## Web application config

```ts twoslash
import { setTimeout as delay } from 'node:timers/promises';
import {
  defineWebScene,
  defineWebSnapshot,
  extractMonacoCodeMap,
  trustedClick,
} from 'cut-studio/capture';
import { defineConfig } from 'cut-studio/node';

export default defineConfig({
  root: './.demo-takes',
  defaultCut: 'launch',
  producer: { name: 'acme-web', version: '1.0.0' },
  scenes: {
    'deploy-preview': defineWebScene({
      url: 'http://localhost:3000/deploys',
      viewport: { width: 1280, height: 720 },
      selectors: { controls: '#controls', confirm: '#confirm-card' },
      codeObserver: page => extractMonacoCodeMap(page, { file: 'deploy.ts' }),
      async run({ page, recorder }) {
        await delay(150);
        await trustedClick(page.locator('#run-build'), recorder);
        recorder.waitStart('preview-check');
        await page.locator('#confirm-card').waitFor({ state: 'visible' });
        recorder.waitEnd();

        recorder.protectStart('approval');
        recorder.mark('approval-visible', 'Approve');
        await trustedClick(page.locator('#approve'), recorder);
        recorder.protectEnd();
        recorder.mark('verified', 'Published');
      },
    }),
    'architecture-diagram': defineWebSnapshot({
      url: 'http://localhost:3000/diagrams/architecture.html',
      durationMs: 6000,
    }),
  },
});
```

Running `cut-studio record deploy-preview` captures the live screen along with every configured region selector and Monaco line span into immutable Evidence v2:

![Captured demo application overlaid with its recorded data-cut-region bounds and Monaco code.json line geometry](../media/capture-tracked-regions.png)

## Multi-profile VS Code extension config

```ts
import { defineConfig } from 'cut-studio/node';
import {
  defineVscodeSnapshot,
  defineVscodeStage,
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
    'split-comparison': defineVscodeSnapshot({
      profile: 'marketplace',
      durationMs: 6000,
    }),
  },
});
```

Any CLI flag (`--root`, `--config`) or environment variable (`CUT_STUDIO_ROOT`, `CUT_STUDIO_CUT`, `CUT_STUDIO_CONFIG`) overrides the discovered configuration on a per-invocation basis.
