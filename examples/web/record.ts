import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { cdpCapture, recordTake, trustedClick } from '../../src/capture/index.ts';
import { extractMonacoCodeMap } from '../../src/vscode/index.ts';

/**
 * Record a generic headless-Chromium web application take with trusted clicks,
 * wait/protect windows, tracked DOM bounds, and a static code map.
 */
export async function recordWebExample(root: string): Promise<string> {
  const html = await readFile(new URL('./fixture.html', import.meta.url), 'utf8');
  const browser = await chromium.launch();

  try {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 720 },
      deviceScaleFactor: 1,
    });
    await page.setContent(html);
    const cdp = await page.context().newCDPSession(page);

    try {
      return await recordTake({
        root,
        scene: 'web-deploy',
        host: cdpCapture(page, cdp),
        selectors: {
          controls: '#controls',
          status: '#status',
          confirm: '#confirm-card',
        },
        provenance: {
          producer: { name: 'cut-studio-web-example', version: '0.1.0' },
          metadata: { fixture: 'examples/web/fixture.html' },
        },
        codeObserver: () => extractMonacoCodeMap(page, { file: 'deploy.ts' }),
        async perform(recorder) {
          await delay(150);
          await trustedClick(page.locator('#run-build'), recorder);
          recorder.mark('build-started', 'Build');
          recorder.waitStart('preview-check');

          await page.locator('#confirm-card').waitFor({ state: 'visible' });
          recorder.waitEnd();
          recorder.protectStart('approval');
          recorder.mark('approval-visible', 'Approve');
          await delay(200);

          await trustedClick(page.locator('#approve'), recorder);
          await page.locator('#status').getByText('Published preview.').waitFor();
          recorder.protectEnd();
          recorder.mark('verified', 'Published');
          await delay(150);
        },
      });
    } finally {
      await cdp.detach();
    }
  } finally {
    await browser.close();
  }
}
