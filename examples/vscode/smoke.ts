import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { recordTake, trustedClick } from '../../src/capture/index.ts';
import { expect } from '../../src/expect.ts';
import {
  monacoCodeObserver,
  workbenchCapture,
  type DemoStage,
} from '../../src/vscode/index.ts';

const commandSelector = '.command-center :is([aria-label="Open Quick Access"], .command-center-quick-pick)';
const quickSelector = '.quick-input-widget';

/**
 * Record a generic VS Code workbench smoke take (open Quick Input, filter a
 * built-in command, and dismiss it) against an already-open isolated stage.
 */
export async function recordWorkbenchSmoke<P extends string>(
  stage: DemoStage<P>,
  profile: P,
  root: string,
  options: { cdp?: string } = {},
): Promise<string> {
  const handle = await stage.status(profile);
  expect(handle, `Open the ${profile} stage first`);
  if (options.cdp !== undefined && options.cdp !== handle.cdpUrl) {
    throw new Error('Wrong stage endpoint');
  }

  const session = await stage.attach(handle.cdpUrl);
  try {
    const { page } = session;
    if (await page.title() !== basename(handle.workspace)) {
      throw new Error('Unexpected stage workspace');
    }

    await page.locator('[id="status.notifications"] .codicon-bell-slash').waitFor();
    const open = page.locator(commandSelector).filter({ visible: true });

    return await recordTake({
      root,
      scene: 'workbench-smoke',
      host: workbenchCapture(session),
      selectors: {
        command: commandSelector,
        quick: quickSelector,
      },
      provenance: {
        producer: { name: 'cut-studio-vscode-example', version: '0.1.0' },
        ...(handle.vsixSha256 ? { build: { scope: profile, fingerprint: handle.vsixSha256 } } : {}),
        metadata: {
          vscodeVersion: handle.vscodeVersion,
          extensions: handle.extensions,
        },
      },
      codeObserver: monacoCodeObserver(page),
      async preflight() {
        await open.waitFor();
        if (await page.locator(quickSelector).isVisible()) {
          throw new Error('Dismiss Quick Input before recording');
        }
      },
      async perform(recorder) {
        await delay(350);
        await trustedClick(open, recorder);
        const input = page.locator(`${quickSelector} input:visible`);
        await input.waitFor();
        recorder.mark('state-change');

        try {
          await input.fill('>View: Toggle');
          await page.locator(`${quickSelector} .monaco-list-row`)
            .filter({ hasText: 'View: Toggle' })
            .first()
            .waitFor();
          await delay(750);
        } finally {
          await page.keyboard.press('Escape');
        }

        await page.locator(quickSelector).waitFor({ state: 'hidden' });
        recorder.mark('verified', 'Verified');
        await delay(350);
      },
    });
  } finally {
    await session.close();
  }
}
