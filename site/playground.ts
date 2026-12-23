import './playground.css';
import studioCss from '../src/studio-ui/css/studio.css?inline';
import studioHtml from '../src/studio-ui/index.html?raw';
import { mountShadowStudio } from '../src/studio-ui/mount.ts';
import { createPlaygroundClient } from './playground-client.ts';
import { resolveSitePath } from './demo-data.ts';

const host = document.getElementById('cut-studio-host');
if (!host) throw new Error('Missing #cut-studio-host container');

try {
  const client = await createPlaygroundClient();
  host.replaceChildren();
  const mounted = await mountShadowStudio({
    container: host,
    client,
    html: studioHtml,
    css: studioCss,
    wasmUrl: resolveSitePath('_wasm/cut_studio_wasm_bg.wasm'),
  });
  // Land inside the first live spotlight + 4x wait beat rather than a 0.00s fade-in frame.
  mounted.store.seek(Math.min(2050, mounted.store.derived.timeline.durationMs));
} catch (error) {
  host.innerHTML = `<div class="playground-error" role="alert"><strong>Unable to start playground</strong><pre></pre></div>`;
  const pre = host.querySelector('pre');
  if (pre) pre.textContent = error instanceof Error ? error.stack ?? error.message : String(error);
}
