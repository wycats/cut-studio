#!/usr/bin/env node
/**
 * Captures reproducible, high-DPI documentation and landing-page screenshots
 * directly from the built Cut Studio site, live Playground, and demo app.
 *
 * Usage:
 *   pnpm run site:build
 *   node site/scripts/capture-doc-media.ts
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SITE_DIR = path.join(ROOT, '.site-dist/site');
const OUT_DIR = path.join(ROOT, 'docs/media');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
  '.woff2': 'font/woff2',
};

if (!fs.existsSync(path.join(SITE_DIR, 'index.html'))) {
  throw new Error('Missing built site in .site-dist/site — run `pnpm run site:build` first.');
}

fs.mkdirSync(OUT_DIR, { recursive: true });

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url ?? '/').split('?')[0] ?? '/');
  if (urlPath === '/__demo/deploy-app.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    fs.createReadStream(path.join(ROOT, 'site/demo/deploy-app.html')).pipe(res);
    return;
  }
  let filePath = path.join(SITE_DIR, urlPath);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, 'index.html');
  }
  if (!fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = path.extname(filePath);
  res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
});

await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
const address = server.address();
if (!address || typeof address === 'string') throw new Error('Failed to bind local server');
const baseUrl = `http://127.0.0.1:${address.port}`;

const browser = await chromium.launch({ headless: true });

try {
  // 1. Tracked regions + Monaco code map overlay on the live recorded demo app
  {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 720 },
      deviceScaleFactor: 2,
    });
    await page.goto(`${baseUrl}/__demo/deploy-app.html`, { waitUntil: 'networkidle' });
    // Trigger the verification pipeline so the UI shows realistic mid-flight state
    await page.click('#run-build');
    await page.waitForTimeout(800);

    // Visualize the exact [data-cut-region] bounding boxes & code-map lines Cut Studio records
    await page.evaluate(() => {
      const overlay = document.createElement('div');
      overlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:9999;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;';
      const colors: Record<string, string> = {
        pipeline: '#38bdf8',
        approval: '#34d399',
      };
      for (const name of ['pipeline', 'approval']) {
        const el = document.querySelector<HTMLElement>(`[data-cut-region="${name}"]`);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        const color = colors[name] ?? '#60a5fa';
        const box = document.createElement('div');
        box.style.cssText = `
          position:fixed;
          left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;
          border:2px dashed ${color};border-radius:10px;
          background:${color}14;box-sizing:border-box;
        `;
        const tag = document.createElement('span');
        tag.textContent = `data-cut-region="${name}"`;
        tag.style.cssText = `
          position:absolute;top:-13px;left:12px;
          background:#0b1120;color:${color};border:1px solid ${color};
          padding:2px 8px;border-radius:5px;font-size:12px;font-weight:600;
          letter-spacing:0.01em;white-space:nowrap;
        `;
        box.append(tag);
        overlay.append(box);
      }

      // Highlight the tracked code lines (lines 7-14) in the Monaco code pane
      const lines = Array.from(document.querySelectorAll<HTMLElement>('.view-line'));
      if (lines.length >= 14) {
        const first = lines[6]!.getBoundingClientRect();
        const last = lines[13]!.getBoundingClientRect();
        const color = '#a78bfa';
        const box = document.createElement('div');
        box.style.cssText = `
          position:fixed;
          left:${first.left - 8}px;top:${first.top - 4}px;
          width:${first.width + 16}px;height:${last.bottom - first.top + 8}px;
          border:2px dashed ${color};border-radius:8px;
          background:${color}18;box-sizing:border-box;
        `;
        const tag = document.createElement('span');
        tag.textContent = 'code.json · lines:7-14';
        tag.style.cssText = `
          position:absolute;top:-13px;right:12px;
          background:#0b1120;color:${color};border:1px solid ${color};
          padding:2px 8px;border-radius:5px;font-size:12px;font-weight:600;
          white-space:nowrap;
        `;
        box.append(tag);
        overlay.append(box);
      }
      document.body.append(overlay);
    });

    await page.screenshot({ path: path.join(OUT_DIR, 'capture-tracked-regions.png') });
    await page.close();
  }

  // 2–4. Live Composition frames from the landing showcase stage
  {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 920 },
      deviceScaleFactor: 2,
    });
    await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle' });
    await page.evaluate(() => { window.typebook?.theme.set('dark'); });
    await page.waitForTimeout(500);

    const monitor = page.locator('.cs-monitor');

    const scrubTo = async (ms: number) => {
      await page.locator('#cs-scrub').evaluate((el: HTMLInputElement, value: number) => {
        el.value = String(value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }, ms);
      await page.waitForTimeout(550);
      const clock = await page.locator('#cs-output-clock').textContent();
      console.log(`  scrubbed to ${ms}ms -> clock: ${clock?.trim()}`);
    };

    // Wait until demo bundle has finished loading and scrubbing max is updated (> 5000ms)
    await page.waitForFunction(() => Number((document.getElementById('cs-scrub') as HTMLInputElement | null)?.max ?? 0) > 5000);
    await page.waitForTimeout(400);

    // 2. 4× Wait Compression beat (default position ~2.10s)
    await monitor.screenshot({ path: path.join(OUT_DIR, 'cut-stage-4x-wait.png') });

    // 3. Protected 1× approval beat with punch-in, spotlight, press ring, and caption (~3.05s)
    await scrubTo(3050);
    await monitor.screenshot({ path: path.join(OUT_DIR, 'cut-stage-spotlight.png') });

    // 4. Multi-pane snapshot & simultaneous multi-target spotlight (Clip 02, left:lines:2-8 + right:lines:2-8)
    await scrubTo(8500);
    await monitor.screenshot({ path: path.join(OUT_DIR, 'snapshot-multipane-spotlight.png') });

    await page.close();
  }

  // 5–6. Real Cut Studio Browser Editor from /playground/
  {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 880 },
      deviceScaleFactor: 2,
    });
    await page.goto(`${baseUrl}/playground/`, { waitUntil: 'networkidle' });
    await page.evaluate(() => { window.typebook?.theme.set('dark'); });
    // Wait for Shadow DOM Studio to mount and render stage + timeline bars
    await page.waitForSelector('#cut-studio-host >> #stage', { timeout: 15000 });
    await page.waitForTimeout(700);

    const studioHost = page.locator('#cut-studio-host');
    await studioHost.screenshot({ path: path.join(OUT_DIR, 'studio-editor-overview.png') });

    // Click the second clip (multi-pane snapshot) and select the multi-target spotlight bar (left · L2–8 + right · L2–8)
    const clip2 = page.locator('#cut-studio-host >> [data-clip-index="1"]').first();
    await clip2.click();
    await page.waitForTimeout(300);
    const multiTargetBar = page.locator('#cut-studio-host >> .bar', { hasText: 'L2–8' }).first();
    await multiTargetBar.click();
    await page.waitForTimeout(200);
    // Step slightly past the interval start edge so dual spotlight fades in at full opacity
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('ArrowRight');
    }
    await page.waitForTimeout(350);
    await studioHost.screenshot({ path: path.join(OUT_DIR, 'studio-inspector-edit.png') });

    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}

console.log('Captured doc & landing screenshots into docs/media/:');
for (const file of fs.readdirSync(OUT_DIR).sort()) {
  const bytes = fs.statSync(path.join(OUT_DIR, file)).size;
  console.log(`  ${file} (${Math.round(bytes / 1024)} KB)`);
}
