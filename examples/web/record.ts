import { readFile } from 'node:fs/promises';
import { monaco, web } from '../../src/capture/index.ts';

/**
 * Declarative headless-Chromium web application scene with trusted clicks,
 * idle/realtime pacing, tracked DOM regions, and a static Monaco code map.
 *
 * Run with:
 *   cut-studio record web-deploy --config examples/web/cut-studio.toml
 */
export default web.scene({
  viewport: { width: 1280, height: 720 },
  deviceScaleFactor: 1,
  regions: {
    controls: '#controls',
    status: '#status',
    confirm: '#confirm-card',
  },
  code: monaco({ file: 'deploy.ts' }),
  metadata: () => ({ fixture: 'examples/web/fixture.html' }),
  async setup({ page }) {
    const html = await readFile(new URL('./fixture.html', import.meta.url), 'utf8');
    await page.setContent(html);
  },
  async run({ button, region, text, click, hold, mark, idle, realtime }) {
    await hold(150);
    await click(button('Run preview check'));
    mark('build-started', 'Build');

    await idle('preview-check').waitFor(region('confirm'), 'visible');

    const approval = realtime('approval');
    mark('approval-visible', 'Approve');
    await approval.hold(200);
    await approval.click(button('Approve'));
    await approval.waitFor(text('Published preview.'), 'visible');

    mark('verified', 'Published');
    await hold(150);
  },
});
