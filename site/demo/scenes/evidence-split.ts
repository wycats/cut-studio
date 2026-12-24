import { monaco, web } from '../../../src/capture/index.ts';

function demoOrigin(): string {
  const origin = process.env.CUT_STUDIO_DEMO_ORIGIN;
  if (!origin) {
    throw new Error('CUT_STUDIO_DEMO_ORIGIN must be set by site/scripts/record-demo.ts');
  }
  return origin;
}

export default web.snapshot({
  url: () => `${demoOrigin()}/split-pane.html`,
  viewport: { width: 1280, height: 720 },
  deviceScaleFactor: 1,
  durationMs: 6000,
  code: monaco({ paneNames: ['left', 'right'] }),
});
