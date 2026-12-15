import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { chromium, type Page } from 'playwright-core';
import { expect } from '@workspace/utils/expect';
import { exportCut } from '../src/exporter.ts';
import { openExportHost } from '../src/playwright-host.ts';
import { openProject } from '../src/project.ts';
import { startStudio } from '../src/studio-server.ts';
import { takeFor } from '../src/timeline.ts';

async function inStudio(t: TestContext, run: (page: Page) => Promise<void>, pins: string[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'studio-smoke-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const store = await openProject(root, 'smoke', pins);
  const server = await startStudio(store);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') errors.push(message.text());
    });

    await page.goto(server.origin);
    const lanes = page.locator('#lanes > div');
    await lanes.first().waitFor();
    assert.equal(await lanes.count(), 4);
    await run(page);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
  }

  return root;
}

test('target on the full take, cancel back to the selection, and retarget without changing timing', async t => {
  await inStudio(t, async page => {
    const punch = page.locator('#punches');
    const spot = page.locator('#spotlights');
    const bars = page.locator('#lanes .bar[aria-pressed=true]');
    const inspector = page.locator('#inspector');
    const project = page.getByRole('button', { name: 'project', exact: true });
    const mask = page.locator('#overlay path[fill="black"]');
    const media = page.locator('#viewport img');
    const full = await media.boundingBox();

    await page.locator('#lanes [data-track=spotlights] .bar').click();
    await punch.click();
    assert.equal(await bars.count(), 0);
    assert.equal(await inspector.isVisible(), false);
    assert.equal(await mask.count(), 0);
    const region = await project.boundingBox();
    await punch.click();
    assert.equal(await project.count(), 0);
    assert.equal(await mask.count(), 1);
    assert.equal(await bars.textContent(), 'review');
    assert.equal(await inspector.isVisible(), true);

    await punch.click();
    await page.getByLabel('Boundary text').fill('Edited disclosure');
    await page.getByRole('button', { name: 'confirm', exact: true }).click();
    assert.deepEqual(await media.boundingBox(), full);
    for (let step = 0; step < 3; step += 1) {
      await page.keyboard.press('ArrowRight');
    }
    const crop = await media.boundingBox();
    assert.notDeepEqual(crop, full);
    await punch.click();
    assert.match(await page.locator('#hint').innerText(), /Retarget Punch in/);
    assert.deepEqual(await media.boundingBox(), full);
    assert.deepEqual(await project.boundingBox(), region);
    await spot.click();
    assert.equal(await punch.getAttribute('aria-pressed'), 'false');
    assert.match(await page.locator('#hint').innerText(), /Retarget Spotlight/);
    await page.keyboard.press('Escape');
    assert.deepEqual(await media.boundingBox(), crop);
    assert.equal(await bars.textContent(), 'confirm');

    await spot.click();
    await page.locator('#stage').click({ position: { x: 5, y: 5 } });
    assert.equal(await spot.getAttribute('aria-pressed'), 'false');
    assert.equal(await bars.textContent(), 'confirm');
    await punch.click();
    await page.locator('#play').click();
    await page.keyboard.press('Space');
    assert.equal(await page.locator('#play').getAttribute('aria-label'), 'Play');
    assert.equal(await punch.getAttribute('aria-pressed'), 'false');
    assert.equal(await bars.textContent(), 'confirm');

    await bars.click();
    await page.keyboard.press('ArrowRight');
    await punch.click();
    await project.click();
    assert.equal(await page.locator('#lanes [data-track=punches] .bar').count(), 1);
    assert.equal(await bars.textContent(), 'project');
    assert.equal(await page.locator('#startMs').inputValue(), '3.00');
    assert.equal(await page.locator('#endMs').inputValue(), '4.80');
    assert.equal(await page.locator('#scrub').inputValue(), '3033');

    await page.keyboard.press('Control+z');
    assert.equal(await bars.textContent(), 'confirm');
    await page.keyboard.press('Control+Shift+z');
    assert.equal(await bars.textContent(), 'project');
    await spot.click();
    await project.click();
    assert.equal(await page.locator('#endMs').inputValue(), '4.70');
    await page.keyboard.press('Escape');
    assert.equal(await bars.count(), 0);
    assert.equal(await inspector.isVisible(), false);

    await page.getByRole('button', { name: /^prompt-submitted ·/ }).click();
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
    await spot.click();
    assert.match(await page.locator('#hint').innerText(), /Add Spotlight/);
    await project.click();
    assert.equal(await page.locator('#startMs').inputValue(), '0.50');
    assert.equal(await page.locator('#lanes [data-track=spotlights] .bar').count(), 2);
  });
});

test('scrub across lanes, type and remove captions, and restore editing context across takes', async t => {
  await inStudio(t, async page => {
    const rail = await page.locator('#rail').boundingBox();
    expect(rail, 'Missing timeline');
    const x = (ms: number) => rail.x + rail.width * ms / 7000;
    const y = rail.y + rail.height - 10;
    const position = async () => Number(await page.locator('#scrub').inputValue());
    const caption = page.getByLabel('Caption text');
    const captions = page.locator('#lanes [data-track=captions] .bar');

    await page.mouse.click(x(3000), rail.y + 15);
    assert.equal(await position(), 3000);
    await page.keyboard.press('ArrowRight');
    assert.equal(await position(), 3033);
    await page.keyboard.press('ArrowLeft');
    assert.equal(await position(), 3000);
    await page.mouse.move(x(5000), y);
    await page.mouse.down();
    assert.ok(Math.abs(await position() - 5000) < 10);
    await page.mouse.move(x(5900), rail.y - 20, { steps: 5 });
    await page.mouse.up();
    assert.equal(await position(), 5900);
    await page.keyboard.press('Space');
    assert.equal(await page.locator('#play').getAttribute('aria-label'), 'Pause');
    await page.keyboard.press('Space');

    await page.getByRole('button', { name: /^verified ·/ }).click();
    await page.locator('#add').click();
    assert.ok(await caption.evaluate(node => document.activeElement === node));
    await page.keyboard.type('New text!');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await caption.inputValue(), 'New text');
    assert.equal(await position(), 5900);
    assert.equal(await captions.count(), 2);
    await caption.blur();
    await page.keyboard.press('Delete');
    assert.equal(await captions.count(), 1);
    await page.keyboard.press('Meta+z');
    assert.equal(await caption.inputValue(), 'New text');
    await page.keyboard.press('Meta+Shift+z');
    assert.equal(await captions.count(), 1);
    await page.locator('#undo').click();
    await page.keyboard.press('Backspace');
    assert.equal(await captions.count(), 1);
    assert.ok(await page.locator('#redo').isDisabled());

    await page.locator('#punches').click();
    await page.locator('#clips button').last().click();
    assert.equal(await page.locator('#targets button').count(), 0);
    assert.equal(await page.locator('#current-event').innerText(), 'Opening card');
    await page.keyboard.press('Control+z');
    assert.equal(await page.locator('#clips button').first().getAttribute('aria-pressed'), 'true');
    assert.equal(await position(), 5900);
    assert.equal(await caption.inputValue(), 'New text');
  }, ['studio@example', 'studio@example']);
});

test('edit in Chromium, reopen and encode an opaque card followed by an eased punch-in', async t => {
  const root = await inStudio(t, async page => {
    await page.getByRole('button', { name: /Caption · Choose/ }).click();
    const end = page.getByLabel('End in seconds');
    assert.equal(await end.inputValue(), '2.50');

    const rail = await page.locator('#rail').boundingBox();
    expect(rail, 'Missing timeline');
    const feedback = page.locator('#trim-feedback');
    async function drag(track: string, edge: string, delta: number, during?: () => Promise<void>) {
      const grip = await page.locator(`#lanes [data-track=${track}] [data-edge=${edge}]`).boundingBox();
      expect(grip, 'Missing trim handle');

      const x = grip.x + grip.width / 2;
      const y = grip.y + grip.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + delta, y + 40, { steps: 6 });
      await during?.();
      await page.mouse.up();
      assert.equal(await feedback.isVisible(), false);
    }

    await drag('captions', 'endMs', rail.width * 0.5 / 7 - 3, async () => {
      assert.equal(await page.locator('#scrub').inputValue(), '2999');
      assert.ok(await page.locator('#overlay').getByText(/Choose a tracked/).isVisible());
    });
    await page.keyboard.press('Control+z');
    assert.equal(await end.inputValue(), '2.50');
    await page.keyboard.press('Control+Shift+z');
    assert.equal(await end.inputValue(), '3.00');

    const slider = page.locator('#inset');
    await slider.press('Home');
    const inset = await slider.boundingBox();
    expect(inset, 'Missing inset slider');
    const y = inset.y + inset.height / 2;
    await page.mouse.move(inset.x + 2, y);
    await page.mouse.down();
    await page.mouse.move(inset.x + inset.width * 0.7, y);
    await page.mouse.move(inset.x + 2, y);
    await page.mouse.up();
    assert.equal(await slider.inputValue(), '82');
    await page.keyboard.press('Control+z');
    assert.equal(await slider.inputValue(), '88');

    await drag('compression', 'startMs', rail.width * 0.5 / 7);
    const start = page.getByLabel('Start in seconds');
    assert.ok(Math.abs(Number(await start.inputValue()) - 1.4) < 0.02);
    await page.getByRole('button', { name: /^Eligible latency/ }).click();
    assert.equal(await page.locator('#lanes [data-track=compression] .bar').count(), 2);
    assert.equal(await start.inputValue(), '0.90');
    await page.getByRole('button', { name: 'Delete selected item' }).click();

    await drag('compression', 'endMs', rail.width * 2 / 7, async () => {
      assert.match(await feedback.innerText(), /eligible latency/);
      assert.equal(await page.locator('#scrub').inputValue(), '2899');
    });
    assert.equal(await end.inputValue(), '2.90');
    await start.fill('1.403');
    await end.focus();
    await end.fill('3.2');
    await end.blur();
    assert.equal(await end.inputValue(), '2.90');

    await page.getByRole('button', { name: /^approval-visible ·/ }).click();
    await page.getByRole('button', { name: 'Spotlight', exact: true }).click();
    assert.equal(await end.isVisible(), false);
    assert.equal(await page.getByRole('button', { name: /^4× Latency/, pressed: true }).count(), 0);
    await page.getByText('Spotlight — click a region on the stage.').waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await page.getByRole('button', { name: 'confirm', exact: true }).count(), 0);

    await page.getByRole('button', { name: 'Punch in' }).click();
    await page.getByRole('button', { name: 'confirm', exact: true }).click();
    await page.getByLabel('Chapter title').fill('Opening');
    const opening = page.getByRole('button', { name: 'View opening' });
    await opening.click();
    await page.locator('#overlay').getByText('Opening').waitFor();
    assert.equal(await opening.locator('svg g').getAttribute('opacity'), '1');
    assert.equal(await page.locator('#overlay svg g').getAttribute('opacity'), '0');
    await page.getByRole('button', { name: 'Save cut' }).click();
    await page.getByText('Saved', { exact: true }).waitFor();
    await page.keyboard.press('Control+z');
    assert.equal(await page.locator('#status').innerText(), 'Unsaved');
    await page.keyboard.press('Control+Shift+z');
    assert.equal(await page.locator('#status').innerText(), 'Saved');
  });

  const reopened = await openProject(root, 'smoke');
  const { cut, takes } = reopened.project;
  const clip = cut.clips[0];
  expect(clip, 'No clip saved');
  assert.equal(clip.chapter?.title, 'Opening');
  assert.equal(clip.captions[0]?.endMs, 3000);
  assert.deepEqual(clip.compression, [{ startMs: 1403, endMs: 2900, rate: 4 }]);
  assert.equal(clip.punches[0]?.target, 'confirm');
  assert.equal(clip.punches[0]?.startMs, 3000);

  const take = takeFor(takes, clip.take);
  take.provenance.durationMs = 900;
  take.events = [];
  clip.chapter.durationMs = 100;
  clip.compression = [];
  clip.spotlights = [{ startMs: 100, endMs: 800, target: 'review' }];
  clip.punches = [{ startMs: 100, endMs: 800, target: 'confirm' }];
  clip.captions = [{ startMs: 0, endMs: 900, text: 'Preview' }];

  const host = await openExportHost(reopened);
  try {
    const card = await host.seek(0);
    const overlay = await host.seek(100);
    // PNG IHDR color type must remain RGBA across the transition.
    assert.equal(card[25], 6);
    assert.equal(overlay[25], 6);

    const movie = join(root, 'test.mp4');
    await exportCut(host, cut, takes, movie);
    const { stdout } = await promisify(execFile)('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0', '-count_frames',
      '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', movie,
    ]);
    assert.equal(Number(stdout), 30);

    const captions = await readFile(join(root, 'test.vtt'), 'utf8');
    assert.match(captions, /00:00:00.100 --> 00:00:01.000/);
  } finally {
    await host.close();
  }
});
