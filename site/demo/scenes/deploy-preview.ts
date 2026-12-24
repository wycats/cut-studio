import { monaco, web } from '../../../src/capture/index.ts';

function demoOrigin(): string {
  const origin = process.env.CUT_STUDIO_DEMO_ORIGIN;
  if (!origin) {
    throw new Error('CUT_STUDIO_DEMO_ORIGIN must be set by site/scripts/record-demo.ts');
  }
  return origin;
}

export default web.scene({
  url: () => `${demoOrigin()}/deploy-app.html`,
  viewport: { width: 1280, height: 720 },
  deviceScaleFactor: 1,
  regions: {
    pipeline: '#controls',
    status: '#status',
    approval: '#confirm-card',
    approve: '#approve',
    editor: '[data-cut-region="editor"]',
  },
  code: monaco({ file: 'src/deploy.ts' }),
  async run({ css, click, hold, mark, idle, realtime }) {
    await hold(350);
    mark('start', 'Start');
    await click(css('#run-build'));
    mark('checks-started', 'Checks');

    await idle('verification').waitFor(css('#confirm-card[data-state="ready"]'), 'visible');
    mark('approval-ready', 'Gate');

    const approval = realtime('approval');
    await approval.hold(550);
    await approval.click(css('#approve'));
    await approval.waitFor(css('#confirm-card[data-state="published"]'), 'visible');
    await approval.hold(550);

    mark('verified', 'Live');
    await hold(650);
  },
});
