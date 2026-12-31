import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { chromium, type Page } from 'playwright-core';
import { expect } from '../src/expect.ts';
import {
  canvas,
  compose,
  parseClip,
  parseCut,
  previewLabel,
  type CutManifest,
  type Rect,
} from '../src/core/node.ts';
import { extractMonacoCodeMap } from '../src/capture/index.ts';
import {
  loadTakeFromRoot,
  repoRoot,
  runCutStudio,
  sampleRoot,
  startNativeStudio,
} from './helpers.ts';

async function readSavedCut(root: string, name: string): Promise<CutManifest> {
  return parseCut(JSON.parse(await readFile(join(root, 'cuts', `${name}.json`), 'utf8')));
}

async function writeSavedCut(root: string, name: string, cut: CutManifest): Promise<void> {
  await mkdir(join(root, 'cuts'), { recursive: true });
  await writeFile(join(root, 'cuts', `${name}.json`), JSON.stringify(cut, null, 2) + '\n');
}

function parseRecordedPin(stdout: string): string {
  const line = stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? '';
  const pin = line.replace(/^Recorded\s+/, '');
  if (!pin || !pin.includes('@')) {
    throw new Error(`Expected recorded pin in stdout, got: ${stdout}`);
  }
  return pin;
}

async function inStudio(
  t: TestContext,
  run: (page: Page, root: string) => Promise<void>,
  {
    pins = [],
    preview = false,
    allowConsoleErrors,
  }: { pins?: string[]; preview?: boolean; allowConsoleErrors?: RegExp } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'studio-smoke-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  let effectivePins = [...pins];
  if (preview) {
    const previewDir = join(root, 'takes', 'studio', 'preview');
    await cp(join(sampleRoot, 'studio', 'example'), previewDir, { recursive: true });
    const manifestPath = join(previewDir, 'take.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    await writeFile(manifestPath, JSON.stringify({
      ...manifest,
      policy: { disclosure: { text: previewLabel, tint: 'preview' } },
    }, null, 2));
    await writeSavedCut(root, 'smoke', {
      schemaVersion: 1,
      inset: 0.9,
      clips: [
        parseClip({
          take: 'studio@preview',
          tint: 'preview',
          boundary: previewLabel,
          captions: [{ startMs: 0, endMs: 2500, text: 'Choose a tracked region to spotlight.' }],
        }),
      ],
    });
    effectivePins = [];
  }

  const server = await startNativeStudio(root, 'smoke', effectivePins);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error' && !allowConsoleErrors?.test(message.text())) {
        errors.push(message.text());
      }
    });

    await page.goto(server.origin);
    const lanes = page.locator('#lanes > div');
    await lanes.first().waitFor();
    assert.equal(await lanes.count(), 4);
    await run(page, root);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
  }

  return root;
}

test('add a new preview recording from the library and reopen the saved sequence', async t => {
  const root = await inStudio(t, async (page, directory) => {
    const path = join(directory, 'takes', 'blob-connect', 'abc12345-6789');
    await cp(join(sampleRoot, 'studio', 'example'), path, { recursive: true });
    const metadata = join(path, 'take.json');
    const manifest = JSON.parse(await readFile(metadata, 'utf8'));
    await writeFile(metadata, JSON.stringify({
      ...manifest,
      policy: { disclosure: { text: previewLabel, tint: 'preview' } },
    }));

    const toggle = page.getByRole('button', { name: 'Media', exact: true });
    await toggle.click();
    const row = page.locator('.take').filter({ hasText: 'Blob Connect' });
    await row.getByTitle(previewLabel).waitFor();
    await row.locator('img').evaluate(image => (image as HTMLImageElement).decode());
    assert.match(await row.innerText(), /7\.0s/);
    assert.doesNotMatch(await row.innerText(), /abc12345/);
    const badge = row.getByTitle('In cut');
    assert.equal(await badge.isVisible(), false);

    await row.getByRole('button', { name: /^Add / }).click();
    await badge.waitFor();
    const blocks = page.locator('.timeline #clips .clip-select');
    assert.equal(await blocks.count(), 2);
    assert.equal(await blocks.last().getAttribute('aria-current'), 'true');
    assert.equal(await page.locator('#opening-title').textContent(), 'Blob Connect');
    assert.equal(await page.locator('#policy').isVisible(), true);
    assert.equal(await page.locator('#disclosure-text').textContent(), previewLabel);
    assert.equal(await page.locator('#boundary-row').isVisible(), false);
    await page.locator('#viewport img[data-take="blob-connect@abc12345-6789"]').waitFor();

    const [intro, preview] = await blocks.evaluateAll(nodes => nodes.map(node => node.clientWidth));
    expect(intro, 'Missing intro width');
    expect(preview, 'Missing preview width');
    // Added take seeds 4× compression from its 2.0s recorded latency window (1.4s card + 5.5s = 6.9s).
    assert.ok(Math.abs(intro / preview - 5.5 / 6.9) < 0.01);

    await page.keyboard.press('Control+z');
    assert.equal(await badge.isVisible(), false);
    assert.equal(await blocks.count(), 1);

    await page.keyboard.press('Control+Shift+z');
    assert.ok(await badge.isVisible());

    await blocks.first().click();
    assert.ok(await row.isVisible());
    await toggle.click();
    assert.equal(await row.isVisible(), false);

    await page.locator('#save').click();
    await page.getByText('Saved', { exact: true }).waitFor();
  });

  const savedCut = await readSavedCut(root, 'smoke');
  assert.equal(savedCut.clips[1]?.tint, 'preview');
  assert.equal(savedCut.clips[1]?.take, 'blob-connect@abc12345-6789');
});

test('skim an unused video, drop before the intro and append again by double-click', async t => {
  await inStudio(t, async (page, directory) => {
    const path = join(directory, 'takes', 'review-changes', 'one');
    await cp(join(sampleRoot, 'studio', 'example'), path, { recursive: true });
    const metadata = join(path, 'take.json');
    const manifest = JSON.parse(await readFile(metadata, 'utf8'));
    await writeFile(metadata, JSON.stringify({
      ...manifest,
      media: {
        kind: 'video',
        file: 'capture.mp4',
        width: 160,
        height: 90,
        scale: 1,
        fps: 30,
        frameCount: 210,
      },
    }));
    await promisify(execFile)('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30:duration=7',
      '-c:v', 'libvpx-vp9', '-speed', '8', join(path, 'capture.mp4'),
    ]);

    await page.getByRole('button', { name: 'Media', exact: true }).click();
    const card = page.locator('.take').filter({ hasText: 'Review Changes' });
    await card.locator('canvas.thumbnail[data-ready=true]').waitFor();
    assert.equal(await card.locator('video').count(), 0);

    const waitForFrame = (seconds: number) => page.waitForFunction(time => {
      const frame = document.querySelector('#takes video');
      return frame instanceof HTMLVideoElement && frame.readyState >= 2 && !frame.seeking &&
        Math.abs(frame.currentTime - time) < 0.05;
    }, seconds);

    const box = await card.boundingBox();
    expect(box, 'Missing video card');
    await card.hover({ position: { x: box.width * 0.75, y: 30 } });
    await waitForFrame(5.25);
    await page.locator('#stage').hover();
    assert.equal(await card.locator('video').count(), 0);

    const blocks = page.locator('#clips .clip-select');
    const titles = page.locator('#clips .clip-title');
    await card.dragTo(blocks.first(), { targetPosition: { x: 4, y: 20 } });
    await blocks.nth(1).waitFor();
    assert.deepEqual(await titles.allTextContents(), ['Review Changes', 'Studio']);
    assert.equal(await blocks.first().getAttribute('aria-current'), 'true');
    await blocks.first().locator('canvas.thumbnail').waitFor({ state: 'visible' });
    assert.equal(await blocks.first().locator('video').count(), 0);
    assert.equal(await blocks.last().locator('.clip-opening').isVisible(), false);

    await page.locator('#undo').click();
    assert.equal(await blocks.count(), 1);
    assert.equal(await blocks.first().locator('.clip-opening').isVisible(), false);
    await page.locator('#redo').click();

    await card.dblclick();
    await blocks.nth(2).waitFor();
    assert.deepEqual(await titles.allTextContents(), ['Review Changes', 'Studio', 'Review Changes']);
    assert.equal(await blocks.last().getAttribute('aria-current'), 'true');
  });
});

test('navigate, reorder at a drop edge and remove clips with undo and redo', async t => {
  await inStudio(t, async page => {
    const blocks = page.locator('#clips .clip-select');
    const titles = page.locator('#clips .clip-title');
    const editor = page.locator('#stage-text');

    await blocks.nth(1).press('Enter');
    await page.locator('#opening').click();
    await page.locator('#edit-title').click();
    await editor.fill('Middle');
    await editor.press('Enter');
    await blocks.last().press('Enter');
    await page.locator('#opening').click();
    await page.locator('#edit-title').click();
    await editor.fill('Finale');
    await editor.press('Enter');
    assert.deepEqual(await titles.allTextContents(), ['Studio', 'Middle', 'Finale']);

    await blocks.first().press('Space');
    assert.equal(await blocks.first().getAttribute('aria-current'), 'true');

    await page.getByRole('button', { name: /^verified ·/ }).click();
    const progress = await blocks.first().evaluate(node =>
      parseFloat(getComputedStyle(node, '::after').left) / node.clientWidth);
    assert.ok(Math.abs(progress - 4.4 / 5.5) < 0.01);

    await blocks.last().dragTo(blocks.first(), { targetPosition: { x: 10, y: 16 } });
    assert.deepEqual(await titles.allTextContents(), ['Finale', 'Studio', 'Middle']);
    assert.equal(await page.locator('#opening-title').textContent(), 'Finale');

    // Keyboard / single-pointer reorder parity buttons move clips without dragging,
    // keeping focus on the moved clip's button across repeated presses.
    const openingTitle = async () => (await page.locator('#opening').isVisible()
      ? (await page.locator('#opening-title').textContent()) ?? ''
      : '');
    const moveFirstRight = page.getByRole('button', { name: 'Move clip 01 right: Finale' });
    await moveFirstRight.focus();
    await page.keyboard.press('Enter');
    assert.deepEqual(await titles.allTextContents(), ['Studio', 'Finale', 'Middle']);
    assert.equal(await openingTitle(), 'Finale');
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'Move clip 02 right: Finale',
    );
    await page.keyboard.press('Enter');
    assert.deepEqual(await titles.allTextContents(), ['Studio', 'Middle', 'Finale']);
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'Move clip 03 right: Finale',
    );
    assert.equal(
      await page.getByRole('button', { name: 'Move clip 03 right: Finale' }).getAttribute('aria-disabled'),
      'true',
    );
    await page.getByRole('button', { name: 'Move clip 03 left: Finale' }).click();
    await page.getByRole('button', { name: 'Move clip 02 left: Finale' }).click();
    assert.deepEqual(await titles.allTextContents(), ['Finale', 'Studio', 'Middle']);
    assert.equal(await openingTitle(), 'Finale');
    assert.equal(
      await page.getByRole('button', { name: 'Move clip 01 left: Finale' }).getAttribute('aria-disabled'),
      'true',
    );
    for (let step = 0; step < 4; step += 1) {
      await page.locator('#undo').click();
    }

    await page.locator('#undo').click();
    assert.equal(await openingTitle(), '');
    assert.equal(await page.locator('#scrub').inputValue(), '5900');

    await page.locator('#redo').click();
    assert.equal(await openingTitle(), 'Finale');

    await blocks.first().hover();
    await page.getByRole('button', { name: 'Remove clip 01: Finale' }).click();
    assert.deepEqual(await titles.allTextContents(), ['Studio', 'Middle']);
    assert.equal(await openingTitle(), '');

    await page.locator('#undo').click();
    assert.equal(await openingTitle(), 'Finale');

    await page.locator('#redo').click();
    const last = await blocks.last().boundingBox();
    expect(last, 'Missing final block');

    await blocks.first().dragTo(blocks.last(), { targetPosition: { x: last.width - 8, y: 12 } });
    assert.deepEqual(await titles.allTextContents(), ['Middle', 'Studio']);
    assert.equal(await blocks.last().locator('.clip-opening').isVisible(), false);

    // Deleting the opening card on a non-first clip makes it continue under the previous chapter.
    await blocks.first().click();
    await page.locator('#opening').click();
    await page.locator('#delete').click();
    assert.equal(await blocks.first().locator('.clip-opening').isVisible(), false);
    await page.locator('#undo').click();
    assert.equal(await openingTitle(), 'Middle');

    await blocks.last().hover();
    await page.getByRole('button', { name: /Remove clip 02/ }).click();
    assert.equal(await blocks.count(), 1);
    assert.equal(await page.getByRole('button', { name: /Remove clip/ }).count(), 0);
  }, { pins: Array(3).fill('studio@example') });
});

async function pinTarget(page: Page, name: string | RegExp) {
  await page.locator('#hint').click();
  await page.locator('#target-browser').getByRole('button', { name, exact: true }).click();
}

test('discover in the composed shot, stack Spotlights and retarget only the selected edit', async t => {
  await inStudio(t, async page => {
    const spots = page.locator('#lanes [data-track=spotlights] .bar');
    const selected = page.locator('#lanes .bar[aria-selected=true]');
    const hint = page.locator('#hint');
    const media = page.locator('#viewport img');
    await spots.click();
    assert.equal(await page.locator('#targets .selection-frame[data-track=spotlights]').isVisible(), true);
    const full = await media.boundingBox();
    expect(full, 'Missing take image');
    assert.match(await hint.innerText(), /3 regions · 1 code pane/);
    await page.mouse.move(full.x + full.width * 0.78, full.y + full.height * 0.60);
    await page.locator('#target-actions').waitFor();
    assert.equal(await page.locator('#target-name').textContent(), 'confirm');
    assert.equal(await page.locator('.target-outline').count(), 1);
    assert.equal(await selected.textContent(), 'review');
    await page.locator('#add-punch').click();
    assert.equal(await page.locator('#targets .selection-frame[data-track=punches]').count(), 0);
    const crop = await media.boundingBox();
    assert.notDeepEqual(crop, full);
    await hint.press('Enter');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.locator('#target-name').textContent(), 'review');
    await page.keyboard.press('Enter');
    assert.deepEqual(await media.boundingBox(), crop);
    assert.equal(await page.locator('#add-punch').textContent(), 'Retarget punch-in');
    await page.keyboard.press('Escape');
    assert.equal(await selected.textContent(), 'confirm');
    await page.locator('#full-take').click();
    assert.deepEqual(await media.boundingBox(), full);
    assert.equal(await page.locator('#targets .selection-frame[data-track=punches]').isVisible(), true);
    await pinTarget(page, 'project');
    await page.locator('#add-punch').click();
    assert.equal(await page.locator('#lanes [data-track=punches] .bar').count(), 1);
    assert.equal(await selected.textContent(), 'project');
    assert.equal(await page.locator('#startMs').inputValue(), '3.00');
    assert.equal(await page.locator('#endMs').inputValue(), '4.80');
    await page.keyboard.press('Control+z');
    assert.equal(await selected.textContent(), 'confirm');

    await pinTarget(page, 'confirm');
    await page.locator('#add-spotlight').click();
    assert.equal(await spots.count(), 2);
    assert.equal(await selected.textContent(), 'confirm');
    assert.notEqual((await spots.first().boundingBox())?.y, (await spots.last().boundingBox())?.y);
    assert.equal(await page.locator('#anchors').getByRole('button', { name: /review/ }).count(), 0);
    await page.locator('#anchors .anchor-edge-toggle').getByRole('button', { name: 'End', exact: true }).click();
    await page.locator('#anchors').getByRole('button', { name: /verified/ }).click();
    assert.equal(await page.locator('#endMs').inputValue(), '5.90');
    const reviewBox = await spots.first().boundingBox();
    const confirmStartGrip = await selected.locator('[data-edge=startMs]').boundingBox();
    expect(reviewBox, 'Missing review spotlight geometry');
    expect(confirmStartGrip, 'Missing confirm start grip geometry');
    await page.mouse.move(confirmStartGrip.x + confirmStartGrip.width / 2, confirmStartGrip.y + confirmStartGrip.height / 2);
    await page.mouse.down();
    await page.mouse.move(reviewBox.x + 2, confirmStartGrip.y + confirmStartGrip.height / 2, { steps: 4 });
    await page.mouse.up();
    assert.equal(await page.locator('#startMs').inputValue(), '3.00');
    await page.locator('#change-target').click();
    await page.keyboard.press('Escape');
    assert.equal(await selected.textContent(), 'confirm');
    await page.locator('#change-target').click();
    await pinTarget(page, 'project');
    assert.equal(await page.locator('#add-punch').isVisible(), false);
    assert.equal(await page.locator('#add-spotlight .action-label').isVisible(), true);
    await page.locator('#add-spotlight').click();
    assert.deepEqual(await spots.allTextContents(), ['review', 'project']);
    assert.equal(await page.locator('#undo').getAttribute('title'), 'Undo Retarget spotlight (⌘/Ctrl+Z)');

    await page.locator('#desk-prefs').click();
    await page.locator('#desk-popover').waitFor({ state: 'visible' });
    await page.getByLabel('Icons only').click();
    await page.locator('#desk-prefs').click();
    await pinTarget(page, 'confirm');
    assert.equal(await page.locator('#add-spotlight .action-label').isVisible(), false);
    assert.equal(await page.locator('#add-spotlight svg').isVisible(), true);
    assert.equal(await page.locator('#target-kind').getAttribute('data-kind'), 'region');
    await page.locator('#target-kind').click();
    await page.locator('#target-kind-help').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#target-kind-title').textContent(), 'Region');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#target-kind-help').isVisible(), false);
    assert.equal(await page.locator('#candidate').isVisible(), true);
    await page.locator('#change-target').click();
    await pinTarget(page, 'confirm');
    assert.equal(await page.locator('#add-spotlight .action-label').isVisible(), true);
    await page.keyboard.press('Escape');

    await page.locator('#play').click();
    assert.equal(await hint.isVisible(), false);
    assert.equal(await page.locator('#candidate').isVisible(), false);
  });
});

test('scrub across lanes, type and remove captions, and restore editing context across takes', async t => {
  await inStudio(t, async page => {
    const rail = await page.locator('#rail').boundingBox();
    expect(rail, 'Missing timeline');
    const x = (ms: number) => rail.x + rail.width * ms / 7000;
    const y = rail.y + rail.height - 10;
    const position = async () => Number(await page.locator('#scrub').inputValue());
    const caption = page.locator('#stage-text');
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
    assert.equal(await captions.last().textContent(), 'New text');
    await page.keyboard.press('Meta+Shift+z');
    assert.equal(await captions.count(), 1);
    await page.locator('#undo').click();
    await page.keyboard.press('Backspace');
    assert.equal(await captions.count(), 1);
    assert.ok(await page.locator('#redo').isDisabled());

    await page.locator('#hint').click();
    await page.locator('#clips .clip-select').last().click();
    assert.equal(await page.locator('#target-browser').isVisible(), false);
    assert.equal(await page.locator('#current-event').innerText(), 'Opening card');
    await page.keyboard.press('Control+z');
    assert.equal(await page.locator('#clips .clip-select').first().getAttribute('aria-current'), 'true');
    assert.equal(await position(), 5900);
    assert.equal(await captions.last().textContent(), 'New text');
  }, { pins: ['studio@example', 'studio@example'] });
});

async function assertAligned(page: Page) {
  const label = await page.locator('#overlay .editing text').evaluate(node => {
    if (!(node instanceof SVGTextElement)) throw new Error('Missing stage label');

    const transform = node.getScreenCTM();
    if (!transform) throw new Error('Missing stage transform');

    const anchor = new DOMPoint(node.x.baseVal.getItem(0).value, node.y.baseVal.getItem(0).value);
    const { x, y } = anchor.matrixTransform(transform);
    const style = getComputedStyle(node);

    return {
      x, y,
      centered: style.textAnchor === 'middle',
      lines: node.querySelector('tspan') ? 2 : 1,
      size: parseFloat(style.fontSize) * transform.a,
      weight: style.fontWeight,
    };
  });
  const editor = page.locator('#stage-text');
  const box = await editor.boundingBox();
  expect(box, 'Missing editor');
  const font = await editor.evaluate(node => {
    const style = getComputedStyle(node);
    return { size: parseFloat(style.fontSize), weight: style.fontWeight };
  });

  const anchor = label.centered ? box.x + box.width / 2 : box.x;
  assert.ok(Math.abs(anchor - label.x) < 1);
  assert.ok(Math.abs(box.y + box.height / (2 * label.lines) - label.y) < 1);
  assert.ok(Math.abs(font.size - label.size) < 0.1);
  assert.equal(font.weight, label.weight);
}

test('stage text follows the playhead and edits the selected caption as one change', async t => {
  await inStudio(t, async page => {
    const bar = page.locator('#lanes [data-track=captions] .bar[aria-selected=true]');
    const editor = page.getByRole('textbox', { name: 'Caption on stage' });
    const label = page.locator('#overlay').getByText(/Choose a tracked/);
    const original = await label.textContent();
    await page.getByRole('button', { name: /^prompt-submitted ·/ }).click();
    const position = await page.locator('#scrub').inputValue();

    await label.click();
    await page.keyboard.type('Review this!');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Delete');
    await page.keyboard.press('Space');
    await page.keyboard.press('Backspace');
    assert.equal(await editor.inputValue(), 'Review this');
    assert.equal(await bar.textContent(), 'Review this');
    assert.equal(await page.locator('#scrub').inputValue(), position);
    assert.equal(await page.locator('#play').getAttribute('aria-label'), 'Play');

    await editor.press('Escape');
    assert.equal(await editor.isVisible(), false);
    assert.equal(await label.textContent(), original);
    assert.ok(await page.locator('#undo').isDisabled());

    await label.click();
    await page.keyboard.type('Review the change');
    await editor.press('Enter');
    assert.equal(await bar.textContent(), 'Review the change');
    await page.keyboard.press('Meta+z');
    assert.equal(await label.textContent(), original);
    assert.ok(await page.locator('#undo').isDisabled());
    await page.keyboard.press('Meta+Shift+z');
    assert.equal(await bar.textContent(), 'Review the change');

    await page.locator('#overlay').getByText('Review the change').click();
    await page.keyboard.type('Another draft');
    await editor.press('ControlOrMeta+z');
    assert.notEqual(await editor.inputValue(), 'Another draft');
    assert.ok(await editor.isVisible());
    await editor.press('Escape');
    assert.equal(await bar.textContent(), 'Review the change');

    await page.locator('#overlay').getByText('Review the change').click();
    await editor.fill('Committed before targeting');
    await page.locator('#hint').click();
    assert.equal(await editor.isVisible(), false);
    assert.equal(await page.locator('#hint').getAttribute('aria-expanded'), 'true');
    await page.keyboard.press('Escape');
    assert.equal(await bar.textContent(), 'Committed before targeting');
  });
});

test('the empty gutter previews a new caption and commits creation with its text on blur', async t => {
  await inStudio(t, async page => {
    const gutter = page.getByRole('button', { name: 'Click to add caption' });
    const bars = page.locator('#lanes [data-track=captions] .bar');
    const editor = page.getByRole('textbox', { name: 'Caption on stage' });
    await page.getByRole('button', { name: /^verified ·/ }).click();
    await gutter.click();
    await editor.fill('Discard me');
    await assertAligned(page);
    assert.equal(await bars.count(), 2);
    assert.equal(await page.locator('#startMs').inputValue(), '5.90');
    assert.equal(await page.locator('#endMs').inputValue(), '7.00');
    await editor.press('Escape');
    assert.equal(await bars.count(), 1);
    assert.ok(await page.locator('#undo').isDisabled());

    await gutter.click();
    await page.keyboard.type('Done');
    await page.locator('#hint').click();
    assert.equal(await editor.isVisible(), false);
    assert.equal(await page.locator('#hint').getAttribute('aria-expanded'), 'true');
    assert.equal(await gutter.isVisible(), false);
    await page.keyboard.press('Escape');
    assert.equal(await bars.last().textContent(), 'Done');
    await page.locator('#undo').click();
    assert.equal(await bars.count(), 1);
    assert.ok(await gutter.isVisible());

    // Dragging a blank draft caption's trim handle discards the draft without throwing or wedging gestures.
    await gutter.click();
    assert.equal(await bars.count(), 2);
    const draftGrip = await bars.last().locator('[data-edge=startMs]').boundingBox();
    expect(draftGrip, 'Missing draft trim handle');
    await page.mouse.move(draftGrip.x + draftGrip.width / 2, draftGrip.y + draftGrip.height / 2);
    await page.mouse.down();
    await page.mouse.move(draftGrip.x - 24, draftGrip.y + draftGrip.height / 2, { steps: 3 });
    await page.mouse.up();
    assert.equal(await editor.isVisible(), false);
    assert.equal(await bars.count(), 1);
    // Editor remains responsive after the aborted draft trim (play and keyboard shortcuts still work).
    await page.keyboard.press('Space');
    assert.equal(await page.locator('#play').getAttribute('aria-label'), 'Pause');
    await page.keyboard.press('Space');
    assert.equal(await page.locator('#play').getAttribute('aria-label'), 'Play');
  });
});

test('edit a fitted opening title and boundary directly on the card, then play', async t => {
  await inStudio(t, async page => {
    await page.locator('#clips .clip-select').last().click();
    await page.locator('#opening').click();
    const titleValue = page.locator('#title-value');
    const editor = page.locator('#stage-text');
    const original = (await titleValue.textContent()) ?? '';
    const opening = page.locator('#overlay').getByText(original);
    assert.equal(await page.locator('#add-on-stage').isVisible(), false);

    await opening.click();
    await editor.fill('Canceled');
    assert.equal(await titleValue.textContent(), 'Canceled');
    await editor.press('Escape');
    assert.equal(await titleValue.textContent(), original);
    await opening.click();
    const revised = 'A longer opening title that shrinks to fit';
    await page.keyboard.type(revised);
    await page.setViewportSize({ width: 1040, height: 800 });
    await assertAligned(page);
    await editor.press('Enter');
    assert.equal(await titleValue.textContent(), revised);
    await page.locator('#undo').click();
    assert.equal(await titleValue.textContent(), original);

    await page.locator('#overlay').getByText('Synthetic example').click();
    await editor.fill('Reviewed');
    await assertAligned(page);
    assert.equal(await page.getByLabel('Boundary text').inputValue(), 'Reviewed');
    await page.locator('#play').click();
    assert.equal(await editor.isVisible(), false);
    assert.equal(await page.locator('#play').getAttribute('aria-label'), 'Pause');
    await page.keyboard.press('Space');
    await page.locator('#overlay').getByText('Reviewed').waitFor();
    await page.locator('#undo').click();
    assert.equal(await page.getByLabel('Boundary text').inputValue(), 'Synthetic example');
  }, { pins: ['studio@example', 'studio@example'] });
});

test('navigate repeated chapter titles past an unchaptered intro and add a subtitle on stage', async t => {
  await inStudio(t, async page => {
    const clips = page.locator('#clips .clip-select');
    const stage = page.locator('#overlay');
    const add = page.getByRole('button', { name: 'Add subtitle…' });
    const editor = page.getByRole('textbox', { name: 'Subtitle on stage' });
    const subtitle = stage.locator('[data-field=subtitle]');

    await clips.nth(1).click();
    await page.locator('#opening').click();
    await stage.locator('[data-state=upcoming]').click();
    assert.equal(await clips.last().getAttribute('aria-current'), 'true');
    assert.equal(await stage.locator('[data-field=chapter]').getAttribute('opacity'), '1');

    await add.hover();
    await add.click();
    await editor.fill('W'.repeat(120));
    await assertAligned(page);
    assert.ok(await editor.evaluate(node => node.scrollWidth <= node.clientWidth));
    await editor.evaluate(node => {
      if (!(node instanceof HTMLTextAreaElement)) throw new Error('Missing subtitle editor');

      const start = node.value.indexOf('\n') + 1;
      node.setSelectionRange(start, start);
    });
    await editor.press('Backspace');
    assert.equal(await page.locator('#subtitle-value').textContent(), 'W'.repeat(119));
    await editor.press('Escape');
    assert.equal(await subtitle.count(), 0);

    await add.click();
    await editor.fill('Ready to ship.');
    await editor.press('Enter');
    assert.equal(await subtitle.textContent(), 'Ready to ship.');

    await subtitle.click();
    await editor.fill('Ship it.');
    await stage.locator('[data-state=done]').click();
    assert.equal(await clips.nth(1).getAttribute('aria-current'), 'true');
    assert.equal(await subtitle.count(), 0);
    await stage.locator('[data-state=upcoming]').press('Enter');
    assert.equal(await subtitle.textContent(), 'Ship it.');
  }, { pins: Array(3).fill('studio@example') });
});

test('edit the active outline on stage, reopen it and encode all three parts', async t => {
  const original = 'Start with a shared project.';
  const revised = 'Review the proposed changes together before approving the deployment and verifying it in production.';
  const regions: Rect[] = [];
  const root = await inStudio(t, async page => {
    const titleValue = page.locator('#title-value');
    const editor = page.locator('#stage-text');
    const opening = page.locator('#opening');
    const preview = page.locator('#opening-preview');
    const stage = page.locator('#overlay');
    const active = stage.locator('[data-field=chapter]');
    const sentence = stage.locator('[data-field=subtitle]');

    await page.locator('#add-opening').click();
    await editor.fill('Connect');
    await editor.press('Enter');
    assert.equal(await preview.locator('[data-state]').count(), 3);
    await page.locator('#clips .clip-select').nth(1).click();
    await opening.click();
    await page.locator('#edit-subtitle').click();
    await editor.fill(original);
    await editor.press('Enter');
    assert.equal(await stage.locator('[data-state=done]').textContent(), 'Connect');
    assert.ok(await stage.locator('[data-state=upcoming]').getByText('Studio').isVisible());

    await active.click();
    await editor.fill('Review');
    await assertAligned(page);
    await editor.press('Enter');
    assert.equal(await titleValue.textContent(), 'Review');
    await sentence.click();
    await editor.fill('Discard this');
    await editor.press('Escape');
    assert.equal(await sentence.textContent(), original);
    await sentence.click();
    await page.keyboard.type(revised);
    await assertAligned(page);
    const lines = (await editor.inputValue()).split('\n');
    assert.equal(lines.length, 2);
    assert.equal(lines[1], await sentence.locator('tspan').textContent());
    assert.ok(await editor.evaluate(node => node.scrollWidth <= node.clientWidth));
    assert.equal(await preview.locator('[data-field=subtitle]').textContent(), revised);
    await editor.blur();
    await page.locator('#undo').click();
    assert.equal(await sentence.textContent(), original);
    await page.locator('#redo').click();
    assert.equal(await sentence.textContent(), revised);
    assert.equal(await sentence.locator('tspan').count(), 1);
    assert.equal(await stage.textContent(), await preview.textContent());

    await sentence.click();
    await editor.fill('');
    await editor.press('Enter');
    assert.equal(await sentence.count(), 0);
    await page.locator('#undo').click();
    await page.getByRole('button', { name: 'Save cut' }).click();
    await page.getByText('Saved', { exact: true }).waitFor();

    const titles = stage.locator('[data-state] text').filter({ hasText: /\D/ });
    regions.push(...await titles.evaluateAll(nodes => nodes.map(node => {
      const { x, y, width, height } = (node as SVGTextElement).getBBox();
      return { x, y, width, height };
    })));
    assert.equal(regions.length, 4);
  }, { pins: Array(3).fill('studio@example') });

  const cut = await readSavedCut(root, 'smoke');
  assert.equal(cut.clips[1]?.chapter?.subtitle, revised);

  const shortDir = join(root, 'takes', 'studio', 'short');
  await cp(join(sampleRoot, 'studio', 'example'), shortDir, { recursive: true });
  const shortManifestPath = join(shortDir, 'take.json');
  const shortManifest = JSON.parse(await readFile(shortManifestPath, 'utf8'));
  await writeFile(shortManifestPath, JSON.stringify({
    ...shortManifest,
    media: { ...shortManifest.media, kind: 'still', file: 'capture.svg', durationMs: 100 },
  }, null, 2));
  await writeFile(join(shortDir, 'events.jsonl'), '');

  cut.clips = cut.clips.map(({ chapter }) => parseClip({
    take: 'studio@short',
    chapter: { ...chapter, durationMs: 200 },
  }));
  await writeSavedCut(root, 'smoke', cut);

  const movie = join(root, 'outline.mp4');
  await runCutStudio(['export', 'smoke', '--root', root, '--out', movie]);
  // Sample the settled middle card, checking the same text regions as the interactive SVG.
  const { stdout } = await promisify(execFile)('ffmpeg', [
    '-v', 'error', '-ss', '0.4', '-i', movie, '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', '-',
  ], { encoding: 'buffer' });
  for (const { x, y, width, height } of regions) {
    assert.ok(x >= 0 && y >= 48 && x + width <= canvas.width && y + height <= canvas.height);

    let ink = 0;
    for (let row = Math.floor(y); row < y + height; row++) {
      const start = row * canvas.width + Math.floor(x);
      ink += stdout.subarray(start, start + width).filter(pixel => pixel > 80).length;
    }
    assert.ok(ink > 100, `Missing outline text near ${x}, ${y}`);
  }
});

test('the internal preview disclosure stays locked on stage', async t => {
  await inStudio(t, async page => {
    assert.equal(await page.locator('#overlay [data-field=boundary]').getAttribute('role'), null);
    assert.equal(await page.getByLabel('Boundary text').isVisible(), false);
    await page.locator('#policy-info').click();
    assert.match(await page.locator('#policy-help').innerText(), /cut-studio\.toml.*take\.json/);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#policy-help').isVisible(), false);

    await page.locator('#overlay').getByText(/Choose a tracked/).click();
    assert.ok(await page.locator('#stage-text').isVisible());
  }, { preview: true });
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
    await page.getByRole('button', { name: /^Apply 4× to eligible latency/ }).click();
    assert.equal(await page.locator('#lanes [data-track=compression] .bar').count(), 2);
    assert.equal(await start.inputValue(), '0.90');
    await page.getByRole('button', { name: 'Delete selected item' }).click();

    // Still takes hide the ad-hoc Speed + button while keeping eligible suggestions.
    assert.equal(await page.locator('#add-speed').isVisible(), false);

    // Under default advisory pacing, dragging 4× into a realtime beat succeeds with live + inspector warnings.
    await drag('compression', 'endMs', rail.width * 2 / 7, async () => {
      assert.match(await feedback.innerText(), /Overrides realtime beat: approval/);
    });
    assert.ok(Number(await end.inputValue()) > 3.0);
    assert.equal(
      await page.locator('#lanes [data-track=compression] .bar').first().getAttribute('data-warning'),
      'realtime-override',
    );
    assert.match(await page.locator('#pacing-warning').innerText(), /Overrides realtime beat: approval/);
    assert.match(await page.locator('#builds').innerText(), /Speed overrides realtime beat: approval/);

    await start.fill('1.403');
    await end.focus();
    await end.fill('2.9');
    await end.blur();
    assert.equal(await end.inputValue(), '2.90');
    assert.equal(
      await page.locator('#lanes [data-track=compression] .bar').first().getAttribute('data-warning'),
      null,
    );
    assert.equal(await page.locator('#pacing-warning').isVisible(), false);

    await page.getByRole('button', { name: /^approval-visible ·/ }).click();
    await pinTarget(page, 'confirm');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#candidate').isVisible(), false);
    await pinTarget(page, 'confirm');
    await page.locator('#add-punch').click();
    await page.locator('#add-opening').click();
    await page.locator('#stage-text').fill('Opening');
    await page.locator('#stage-text').press('Enter');
    const opening = page.locator('#opening');
    await opening.click();
    await page.locator('#overlay').getByText('Opening').waitFor();
    assert.equal(await page.locator('#opening-preview [data-field=chapter]').getAttribute('opacity'), '1');
    assert.equal(await page.locator('#overlay [data-field=chapter]').getAttribute('opacity'), '1');
    await page.getByRole('button', { name: 'Save cut' }).click();
    await page.getByText('Saved', { exact: true }).waitFor();
    await page.keyboard.press('Control+z');
    assert.equal(await page.locator('#status').innerText(), 'Unsaved');
    await page.keyboard.press('Control+Shift+z');
    assert.equal(await page.locator('#status').innerText(), 'Saved');
  });

  const cut = await readSavedCut(root, 'smoke');
  const clip = cut.clips[0];
  expect(clip, 'No clip saved');
  assert.equal(clip.chapter?.title, 'Opening');
  assert.equal(clip.captions[0]?.endMs, 3000);
  assert.deepEqual(clip.compression, [{ startMs: 1403, endMs: 2900, rate: 4 }]);
  assert.equal(clip.punches[0]?.target, 'confirm');
  assert.equal(clip.punches[0]?.startMs, 3000);

  const shortDir = join(root, 'takes', 'studio', 'short');
  await cp(join(sampleRoot, 'studio', 'example'), shortDir, { recursive: true });
  const shortManifestPath = join(shortDir, 'take.json');
  const shortManifest = JSON.parse(await readFile(shortManifestPath, 'utf8'));
  await writeFile(shortManifestPath, JSON.stringify({
    ...shortManifest,
    media: { ...shortManifest.media, kind: 'still', file: 'capture.svg', durationMs: 900 },
  }, null, 2));
  await writeFile(join(shortDir, 'events.jsonl'), '');

  clip.take = 'studio@short';
  clip.chapter.durationMs = 100;
  clip.compression = [];
  clip.spotlights = [{ startMs: 100, endMs: 800, target: 'review' }];
  clip.punches = [{ startMs: 100, endMs: 800, target: 'confirm' }];
  clip.captions = [{ startMs: 0, endMs: 900, text: 'Preview' }];
  await writeSavedCut(root, 'smoke', cut);

  const movie = join(root, 'test.mp4');
  await runCutStudio(['export', 'smoke', '--root', root, '--out', movie]);
  const { stdout } = await promisify(execFile)('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-count_frames',
    '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', movie,
  ]);
  assert.equal(Number(stdout), 30);

  const captions = await readFile(join(root, 'test.vtt'), 'utf8');
  assert.match(captions, /00:00:00.100 --> 00:00:01.000/);
});

test('supports code-range spotlighting via Stage drag, symbol picker, inline drag, and undo/redo', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-code-smoke-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const takeDir = join(root, 'takes', 'code', 'one');
  await cp(join(sampleRoot, 'studio', 'example'), takeDir, { recursive: true });
  await writeFile(join(takeDir, 'code.json'), JSON.stringify({
    mode: 'static',
    file: 'src/compute.ts',
    x: 0.25,
    width: 0.65,
    textX: 0.26,
    charWidth: 0.005,
    lines: [
      { line: 10, y: 0.20, height: 0.05, text: 'export function compute(input: number) {' },
      { line: 11, y: 0.25, height: 0.05, text: '  const doubled = input * 2;' },
      { line: 12, y: 0.30, height: 0.05, text: '  return doubled + 1;' },
      { line: 13, y: 0.35, height: 0.05, text: '}' },
    ],
    symbols: [{ name: 'compute', kind: 'function', startLine: 10, endLine: 13 }],
  }));

  const server = await startNativeStudio(root, 'code-smoke', ['code@one']);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') errors.push(message.text());
    });

    await page.goto(server.origin);
    await page.locator('#lanes > div').first().waitFor();

    const grid = page.locator('#targets .code-grid');
    await grid.waitFor();
    await grid.locator('.surface-kind').click();
    await page.locator('#target-kind-help').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#target-kind-title').textContent(), 'Code');
    assert.equal(await page.locator('#candidate').isVisible(), false);
    await grid.locator('.surface-kind').click();
    const box = await grid.boundingBox();
    expect(box, 'Missing code grid');

    // Hovering code lines stays in quiet aiming mode without popping up #target-actions.
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.12);
    await page.waitForTimeout(220);
    assert.equal(await page.locator('#candidate.aiming').isVisible(), true);
    assert.equal(await page.locator('#target-actions').isVisible(), false);

    // Hold Alt to drag whole lines across rows 10..12.
    await page.keyboard.down('Alt');
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.62, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.up('Alt');
    assert.equal(await page.locator('#lanes [data-track=spotlights] .bar').count(), 0);
    assert.equal(await page.locator('#select-symbol .symbol-name').textContent(), 'compute');
    assert.equal(await page.locator('#select-symbol .symbol-range').textContent(), 'L10–13');
    assert.equal(await page.locator('#select-symbol use').getAttribute('href'), '#sym-function');
    assert.equal(await page.locator('.symbol-preview-outline').count(), 1);
    await page.locator('#add-spotlight').click();
    assert.equal(await page.locator('#lanes [data-track=spotlights] .bar').count(), 1);
    const afterTool = await page.locator('#detail-value').textContent();
    assert.ok(afterTool && /L10/.test(afterTool), `Expected line target label, got ${afterTool}`);

    // Inline code drag adjusts the selected code spotlight as one undo step.
    const inlineEnd = page.locator('#targets .code-handle[data-edge=end]');
    await inlineEnd.waitFor();
    const handleBox = await inlineEnd.boundingBox();
    expect(handleBox, 'Missing inline end handle');
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.9, { steps: 4 });
    await page.mouse.up();

    const targetAfterInline = await page.locator('#detail-value').textContent();
    assert.ok(targetAfterInline && /compute|L10/.test(targetAfterInline), `Expected line target label, got ${targetAfterInline}`);

    // Undo reverts the inline drag in one step; undo again removes the spotlight.
    await page.keyboard.press('Control+z');
    assert.equal(await page.locator('#lanes [data-track=spotlights] .bar').count(), 1);
    assert.equal(await page.locator('#detail-value').textContent(), afterTool);
    await page.keyboard.press('Control+z');
    assert.equal(await page.locator('#lanes [data-track=spotlights] .bar').count(), 0);
    await page.keyboard.press('Control+Shift+z');
    assert.equal(await page.locator('#lanes [data-track=spotlights] .bar').count(), 1);

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
  }
});

test('reloads clean external disk edits and detects 409 conflict when dirty', async t => {
  await inStudio(t, async (page, root) => {
    await page.getByRole('button', { name: 'Save cut' }).click();
    await page.getByText('Saved', { exact: true }).waitFor();

    // External edit while clean is picked up via reload.
    const cutPath = join(root, 'cuts', 'smoke.json');
    const saved = JSON.parse(await readFile(cutPath, 'utf8'));
    await writeFile(cutPath, JSON.stringify({ ...saved, inset: 0.92 }, null, 2) + '\n');
    await page.waitForFunction(() => (document.getElementById('inset') as HTMLInputElement | null)?.value === '92');

    // Make the tab dirty, then write a conflicting edit to disk.
    await page.locator('#inset').focus();
    await page.locator('#inset').press('ArrowRight');
    assert.equal(await page.locator('#status').innerText(), 'Unsaved');

    await writeFile(cutPath, JSON.stringify({ ...saved, inset: 0.86 }, null, 2) + '\n');
    const [response] = await Promise.all([
      page.waitForResponse(res => res.url().endsWith('/api/cut') && res.request().method() === 'PUT'),
      page.getByRole('button', { name: 'Save cut' }).click(),
    ]);
    assert.equal(response.status(), 409);

    // Explicit conflict actions appear and a second plain Save still does not overwrite disk silently.
    await page.getByRole('button', { name: 'Reload theirs' }).waitFor();
    await page.getByRole('button', { name: 'Overwrite with mine' }).waitFor();
    const [secondPlainSave] = await Promise.all([
      page.waitForResponse(res => res.url().endsWith('/api/cut') && res.request().method() === 'PUT'),
      page.getByRole('button', { name: 'Save cut' }).click(),
    ]);
    assert.equal(secondPlainSave.status(), 409);

    // Choosing "Reload theirs" loads the disk edit (86%) and clears the conflict.
    await page.getByRole('button', { name: 'Reload theirs' }).click();
    await page.waitForFunction(() => (document.getElementById('inset') as HTMLInputElement | null)?.value === '86');
    assert.equal(await page.locator('#conflict').isVisible(), false);

    // Trigger another conflict and choose "Overwrite with mine" to explicitly persist our value.
    await page.locator('#inset').focus();
    await page.locator('#inset').press('ArrowRight');
    const expectedOurs = await page.locator('#inset').inputValue();
    await writeFile(cutPath, JSON.stringify({ ...saved, inset: 0.84 }, null, 2) + '\n');
    await Promise.all([
      page.waitForResponse(res => res.url().endsWith('/api/cut') && res.request().method() === 'PUT'),
      page.getByRole('button', { name: 'Save cut' }).click(),
    ]);
    await page.getByRole('button', { name: 'Overwrite with mine' }).click();
    await page.getByText('Saved', { exact: true }).waitFor();
    assert.equal(await page.locator('#conflict').isVisible(), false);
    const persisted = JSON.parse(await readFile(cutPath, 'utf8'));
    assert.equal(Number((persisted.inset * 100).toFixed(1)), Number(expectedOurs));
  }, { allowConsoleErrors: /status of 409 \(Conflict\)/ });
});

test('prevents stray-click code retargeting, deletes focused clip, and preserves stage focus', async t => {
  await inStudio(t, async page => {
    // 1. Stray click on code while a region spotlight ('review') is selected must NOT retarget it.
    const spotBar = page.locator('#lanes [data-track=spotlights] .bar').first();
    await spotBar.click();
    assert.equal(await page.locator('#detail-value').textContent(), 'review');
    assert.equal(await page.locator('#targets .inline-code-grid').count(), 0);
    const stageBox = await page.locator('#stage').boundingBox();
    expect(stageBox, 'Missing stage box');
    await page.mouse.click(stageBox.x + stageBox.width * 0.25, stageBox.y + stageBox.height * 0.78);
    assert.equal(await page.locator('#detail-value').textContent(), 'review');

    // 2. Stage focus survives ArrowRight frame step and Enter-commit on stage text.
    const captionGroup = page.locator('#overlay [data-field=caption][role=button]');
    await page.getByRole('button', { name: /^prompt-submitted ·/ }).click();
    await captionGroup.focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('data-field')),
      'caption',
    );
    await captionGroup.press('Enter');
    await page.locator('#stage-text').fill('Focused commit');
    await page.locator('#stage-text').press('Enter');
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('data-field')),
      'caption',
    );

    // 3. Pressing Delete while a filmstrip clip is focused removes the clip (with undo), not the selected bar.
    await spotBar.click();
    assert.equal(await page.locator('#lanes [data-track=spotlights] .bar').count(), 1);
    const clips = page.locator('#clips .clip-select');
    assert.equal(await clips.count(), 2);
    await clips.last().focus();
    await page.keyboard.press('Delete');
    assert.equal(await clips.count(), 1);
    assert.equal(await page.locator('#lanes [data-track=spotlights] .bar').count(), 1);
    await page.keyboard.press('Control+z');
    assert.equal(await clips.count(), 2);
  }, { pins: ['studio@example', 'studio@example'] });
});

test('encodes full 2x Retina dimensions (2560x1440) when deviceScaleFactor is 2', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-retina-smoke-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const takeDir = join(root, 'takes', 'retina', 'one');
  await cp(join(sampleRoot, 'studio', 'example'), takeDir, { recursive: true });
  const manifestPath = join(takeDir, 'take.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(manifestPath, JSON.stringify({
    ...manifest,
    media: {
      kind: 'still',
      file: 'capture.svg',
      width: 2560,
      height: 1440,
      scale: 2,
      durationMs: 200,
    },
  }, null, 2));
  await writeFile(join(takeDir, 'events.jsonl'), '');

  const movie = join(root, 'retina.mp4');
  await runCutStudio(['export', 'retina-smoke', 'retina@one', '--root', root, '--out', movie]);
  const { stdout } = await promisify(execFile)('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,nb_frames', '-of', 'csv=p=0', movie,
  ]);
  assert.equal(stdout.trim(), '2560,1440,6');
});

test('extractMonacoCodeMap reads Monaco geometry, NBSP text, symbols, and geometry-only mode', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    // Render out-of-order virtualized .view-line nodes positioned via top, with NBSP indentation.
    await page.setContent(`
      <style>
        body { margin: 0; background: #111; color: #eee; font: 14px/20px monospace; }
        .editor-instance { position: relative; left: 100px; top: 80px; width: 640px; height: 200px; }
        .monaco-editor { position: relative; width: 640px; height: 200px; }
        .margin-view-overlays { position: absolute; left: 0; top: 0; width: 40px; height: 200px; }
        .view-lines { position: absolute; left: 48px; top: 0; width: 592px; height: 200px; }
        .line-numbers, .view-line { position: absolute; height: 20px; line-height: 20px; white-space: pre; }
      </style>
      <div role="tab" aria-selected="true" aria-label="server.ts, modified">server.ts</div>
      <div class="editor-instance">
        <div class="monaco-editor">
          <div class="margin-view-overlays">
            <div class="line-numbers" style="top: 40px">12</div>
            <div class="line-numbers" style="top: 0px">10</div>
            <div class="line-numbers" style="top: 20px">11</div>
          </div>
          <div class="view-lines">
            <div class="view-line" style="top: 40px"><span>}</span></div>
            <div class="view-line" style="top: 0px"><span>export function greet() {</span></div>
            <div class="view-line" style="top: 20px"><span>\u00a0\u00a0return 'hi';</span></div>
          </div>
        </div>
      </div>
    `);

    const full = await extractMonacoCodeMap(page);
    assert.ok(full);
    assert.equal(full.mode, 'static');
    assert.equal(full.file, 'server.ts');
    assert.ok(full.charWidth && full.charWidth > 0);
    assert.deepEqual(full.lines.map(l => l.line), [10, 11, 12]);
    assert.equal(full.lines[0]?.text, 'export function greet() {');
    assert.equal(full.lines[1]?.text, "  return 'hi';");
    assert.deepEqual(full.symbols, [{ name: 'greet', kind: 'function', startLine: 10, endLine: 12 }]);

    const redacted = await extractMonacoCodeMap(page, { includeText: false });
    assert.ok(redacted && redacted.mode === 'static');
    assert.deepEqual(redacted.lines.map(l => l.line), [10, 11, 12]);
    assert.equal(redacted.lines[0]?.text, undefined);
    assert.deepEqual(redacted.symbols, [{ name: 'greet', kind: 'function', startLine: 10, endLine: 12 }]);

    const geomOnly = await extractMonacoCodeMap(page, { includeText: false, includeSymbols: false });
    assert.ok(geomOnly && geomOnly.mode === 'static');
    assert.deepEqual(geomOnly.lines.map(l => l.line), [10, 11, 12]);
    assert.equal(geomOnly.lines[0]?.text, undefined);
    assert.deepEqual(geomOnly.symbols, []);
  } finally {
    await browser.close();
  }
});

test('generic web recording example records valid v2 evidence with code map and exports MP4 + WebVTT', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-web-example-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const recorded = await runCutStudio([
    'record',
    'web-deploy',
    '--config',
    join(repoRoot, 'examples', 'web', 'cut-studio.toml'),
    '--root',
    root,
  ]);
  const pin = parseRecordedPin(recorded.stdout);
  assert.match(pin, /^web-deploy@/);

  const { take } = await loadTakeFromRoot(root, pin);
  assert.equal(take.media.kind, 'video');
  assert.ok(take.media.frameCount > 0);
  assert.ok(take.events.some(event => event.kind === 'press'));
  assert.ok(take.events.some(event => event.kind === 'wait-start' && event.reason === 'preview-check'));
  assert.ok(take.events.some(event => event.kind === 'protect-start' && event.reason === 'approval'));
  assert.ok(take.bounds.some(frame => frame.boxes.controls));
  assert.ok(take.bounds.some(frame => frame.boxes.confirm));
  assert.ok(take.code && take.code.mode === 'static');
  assert.equal(take.code.file, 'deploy.ts');
  assert.deepEqual(take.code.symbols, [{ name: 'deploy', kind: 'function', startLine: 1, endLine: 4 }]);

  await runCutStudio(['cut', 'init', 'web-demo', pin, '--root', root]);
  const cut = await readSavedCut(root, 'web-demo');
  const clip = cut.clips[0];
  expect(clip, 'Missing recorded web clip');
  assert.ok(clip.compression.length > 0, 'Expected recorded idle wait to seed default 4× compression');
  clip.captions = [{ startMs: 0, endMs: 500, text: 'Triggering preview check.' }];
  clip.spotlights = [{ startMs: 0, endMs: 500, target: 'lines:2' }];
  await writeSavedCut(root, 'web-demo', cut);

  const expectedFrames = compose(cut, { [pin]: take }).output.frameCount;
  assert.ok(expectedFrames < take.media.frameCount, 'Expected default 4× compression to shorten output');

  const movie = join(root, 'web-demo.mp4');
  await runCutStudio(['export', 'web-demo', '--root', root, '--out', movie]);
  const { stdout } = await promisify(execFile)('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,nb_frames', '-of', 'csv=p=0', movie,
  ]);
  const [w, h, frames] = stdout.trim().split(',').map(Number);
  assert.equal(w, 1280);
  assert.equal(h, 720);
  assert.equal(frames, expectedFrames);

  const vtt = await readFile(join(root, 'web-demo.vtt'), 'utf8');
  assert.match(vtt, /Triggering preview check\./);
});

test('web.scene runs setup before navigation, checks fixture DOM probes, extracts Monaco from capture, and tags rehearse', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-web-scene-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  await mkdir(join(root, 'fixtures'), { recursive: true });
  await writeFile(join(root, 'fixtures', 'preview.json'), JSON.stringify({
    checks: {
      idle: { selector: '#status', text: 'Idle' },
    },
  }));

  const cleanupMarker = join(root, 'cleaned-up.txt');
  const scenePath = join(root, 'web-preview.ts');
  await writeFile(scenePath, `
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { baseFixtureSchema, monaco, web } from ${JSON.stringify(join(repoRoot, 'src', 'capture', 'index.ts'))};

export default web.scene({
  deviceScaleFactor: 1,
  fixture: {
    schema: baseFixtureSchema,
    requires: ['idle'],
  },
  regions: {
    controls: '#controls',
    confirm: '#confirm-card',
  },
  code: monaco({ file: 'deploy.ts' }),
  async setup() {
    const html = await readFile(${JSON.stringify(join(repoRoot, 'examples', 'web', 'fixture.html'))}, 'utf8');
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing local server port');
    return {
      url: 'http://127.0.0.1:' + address.port + '/',
      async cleanup() {
        await writeFile(${JSON.stringify(cleanupMarker)}, 'ok');
        await new Promise(resolveClose => server.close(() => resolveClose()));
      },
    };
  },
  async run({ button, region, click, waitFor, mark }) {
    await click(button('Run preview check'));
    await waitFor(region('confirm'), 'visible');
    mark('ready', 'Ready');
  },
});
`);

  const configPath = join(root, 'cut-studio.toml');
  await writeFile(configPath, [
    'root = "."',
    '',
    '[producer]',
    'name = "web-scene-smoke"',
    'version = "0.3.0"',
    '',
    '[scenes.web-preview]',
    'file = "./web-preview.ts"',
    'fixture = "preview"',
    'rehearse = true',
    '',
  ].join('\n'));

  const recorded = await runCutStudio(['record', 'web-preview', '--rehearse', '--config', configPath]);
  const pin = parseRecordedPin(recorded.stdout);
  assert.equal(await readFile(cleanupMarker, 'utf8'), 'ok');
  assert.match(pin, /^web-preview@/);

  const { take } = await loadTakeFromRoot(root, pin);
  assert.equal(take.provenance.producer?.name, 'web-scene-smoke');
  assert.equal(take.provenance.metadata?.rehearse, true);
  assert.ok(take.code && take.code.mode === 'static');
  assert.equal(take.code.file, 'deploy.ts');
  assert.ok(take.events.some(event => event.kind === 'marker' && event.name === 'ready'));
});

test('web.snapshot captures 2x Retina PNG with HTML and SVG [data-cut-region] bounds and exports edited still duration', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-web-snapshot-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const scenePath = join(root, 'diagram.ts');
  await writeFile(scenePath, `
import { web } from ${JSON.stringify(join(repoRoot, 'src', 'capture', 'index.ts'))};

export default web.snapshot({
  durationMs: 4000,
  async setup({ page }) {
    await page.setContent(\`
      <style>
        body { margin: 0; width: 1280px; height: 720px; background: #101418; color: #fff; font: 16px sans-serif; }
        #card { position: absolute; left: 64px; top: 80px; width: 320px; height: 180px; background: #223; }
        svg { position: absolute; left: 500px; top: 80px; width: 400px; height: 220px; }
      </style>
      <div id="card" data-cut-region="html-box">HTML Card</div>
      <svg viewBox="0 0 400 220">
        <rect data-cut-region="svg-node" x="20" y="20" width="240" height="120" rx="8" fill="#345" />
      </svg>
    \`);
  },
});
`);

  const configPath = join(root, 'cut-studio.toml');
  await writeFile(configPath, [
    'root = "."',
    '',
    '[producer]',
    'name = "snapshot-smoke"',
    'version = "0.3.0"',
    '',
    '[scenes.diagram]',
    'file = "./diagram.ts"',
    '',
  ].join('\n'));

  const recorded = await runCutStudio(['record', 'diagram', '--config', configPath]);
  const pin = parseRecordedPin(recorded.stdout);
  assert.match(pin, /^diagram@/);

  const { take } = await loadTakeFromRoot(root, pin);
  assert.equal(take.media.kind, 'still');
  assert.equal(take.media.file, 'capture.png');
  assert.equal(take.media.width, 2560);
  assert.equal(take.media.height, 1440);
  assert.equal(take.media.scale, 2);
  assert.equal(take.media.durationMs, 4000);
  assert.ok(take.bounds[0]?.boxes['html-box']);
  assert.ok(take.bounds[0]?.boxes['svg-node']);

  // Override clip durationMs to 500ms (15 frames at 30fps) with a simultaneous multi-target spotlight and export MP4.
  await runCutStudio(['cut', 'init', 'snap-cut', pin, '--root', root]);
  const cut = await readSavedCut(root, 'snap-cut');
  const clip = cut.clips[0];
  expect(clip, 'Missing snapshot clip');
  clip.durationMs = 500;
  clip.spotlights = [{ startMs: 0, endMs: 500, target: ['html-box', 'svg-node'] }];
  await writeSavedCut(root, 'snap-cut', cut);

  const movie = join(root, 'snap.mp4');
  await runCutStudio(['export', 'snap-cut', '--root', root, '--out', movie]);
  const { stdout } = await promisify(execFile)('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,nb_frames', '-of', 'csv=p=0', movie,
  ]);
  assert.equal(stdout.trim(), '2560,1440,15');
});

test('extractMonacoCodeMap captures split-pane multi-pane editors with left/right and custom paneNames', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await page.setContent(`
      <style>
        body { margin: 0; background: #111; color: #eee; font: 14px/20px monospace; }
        .editor-group-container { position: absolute; top: 40px; width: 580px; height: 300px; }
        .group-left { left: 20px; }
        .group-right { left: 640px; }
        .monaco-editor { position: relative; width: 580px; height: 240px; }
        .margin-view-overlays { position: absolute; left: 0; top: 0; width: 40px; height: 240px; }
        .view-lines { position: absolute; left: 48px; top: 0; width: 520px; height: 240px; }
        .line-numbers, .view-line { position: absolute; height: 20px; line-height: 20px; white-space: pre; }
      </style>
      <div class="editor-group-container group-right">
        <div role="tab" aria-selected="true" aria-label="capability.ts">capability.ts</div>
        <div class="monaco-editor">
          <div class="margin-view-overlays"><div class="line-numbers" style="top: 0px">21</div></div>
          <div class="view-lines"><div class="view-line" style="top: 0px"><span>export interface Capability {}</span></div></div>
        </div>
      </div>
      <div class="editor-group-container group-left">
        <div role="tab" aria-selected="true" aria-label="caveats.ts">caveats.ts</div>
        <div class="monaco-editor">
          <div class="margin-view-overlays"><div class="line-numbers" style="top: 0px">8</div></div>
          <div class="view-lines"><div class="view-line" style="top: 0px"><span>export interface Caveats {}</span></div></div>
        </div>
      </div>
    `);

    const auto = await extractMonacoCodeMap(page);
    assert.ok(auto && auto.mode === 'multi');
    assert.deepEqual(Object.keys(auto.panes), ['left', 'right']);
    assert.equal(auto.panes.left?.file, 'caveats.ts');
    assert.equal(auto.panes.right?.file, 'capability.ts');
    assert.equal(auto.panes.left?.lines[0]?.line, 8);
    assert.equal(auto.panes.right?.lines[0]?.line, 21);

    const custom = await extractMonacoCodeMap(page, { paneNames: ['kit', 'api'] });
    assert.ok(custom && custom.mode === 'multi');
    assert.deepEqual(Object.keys(custom.panes), ['kit', 'api']);
    assert.equal(custom.panes.kit?.file, 'caveats.ts');
    assert.equal(custom.panes.api?.file, 'capability.ts');

    // Also verify `workbench.editor.showTabs: 'single'` (.title-label .label-name without [role=tab]).
    await page.evaluate(() => {
      for (const tab of Array.from(document.querySelectorAll('[role="tab"]'))) {
        const label = document.createElement('div');
        label.className = 'title-label';
        const name = document.createElement('span');
        name.className = 'label-name';
        name.textContent = tab.textContent;
        label.appendChild(name);
        tab.replaceWith(label);
      }
    });
    const singleTab = await extractMonacoCodeMap(page);
    assert.ok(singleTab && singleTab.mode === 'multi');
    assert.equal(singleTab.panes.left?.file, 'caveats.ts');
    assert.equal(singleTab.panes.right?.file, 'capability.ts');
  } finally {
    await browser.close();
  }
});

test('Studio UI edits still duration with overhang trim/floor and independently timed multi-pane Spotlights', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-v02-ui-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const takeDir = join(root, 'takes', 'split', 'one');
  await cp(join(sampleRoot, 'studio', 'example'), takeDir, { recursive: true });
  await writeFile(join(takeDir, 'code.json'), JSON.stringify({
    mode: 'multi',
    panes: {
      left: {
        file: 'caveats.ts',
        x: 0.04,
        width: 0.44,
        textX: 0.08,
        charWidth: 0.005,
        lines: [
          { line: 10, y: 0.20, height: 0.05, text: 'export interface Caveats {' },
          { line: 11, y: 0.25, height: 0.05, text: '  maxCalls?: number;' },
          { line: 12, y: 0.30, height: 0.05, text: '}' },
        ],
        symbols: [{ name: 'Caveats', kind: 'interface', startLine: 10, endLine: 12 }],
      },
      right: {
        file: 'capability.ts',
        x: 0.52,
        width: 0.44,
        textX: 0.56,
        charWidth: 0.005,
        lines: [
          { line: 40, y: 0.20, height: 0.05, text: 'export interface Capability {' },
          { line: 41, y: 0.25, height: 0.05, text: '  holder: string;' },
          { line: 42, y: 0.30, height: 0.05, text: '}' },
        ],
        symbols: [{ name: 'Capability', kind: 'interface', startLine: 40, endLine: 42 }],
      },
    },
  }));

  await runCutStudio(['cut', 'init', 'v02-ui', 'split@one', '--root', root]);
  const initialCut = await readSavedCut(root, 'v02-ui');
  initialCut.clips[0]!.spotlights = [{ startMs: 1000, endMs: 5000, target: 'left:lines:10-12' }];
  initialCut.clips[0]!.captions = [{ startMs: 500, endMs: 5500, text: 'Compare both types' }];
  initialCut.clips[0]!.compression = [];
  await writeSavedCut(root, 'v02-ui', initialCut);

  const server = await startNativeStudio(root, 'v02-ui');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') errors.push(message.text());
    });

    await page.goto(server.origin);
    await page.locator('#lanes > div').first().waitFor();

    // 1. Still duration input shortens overhangs undoably and rejects past interval startMs.
    const dur = page.locator('#still-duration');
    assert.equal(await dur.isVisible(), true);
    assert.equal(await dur.inputValue(), '7.00');

    // Attempt shortening below spotlight startMs (1.00s) -> rejected and reset.
    await dur.fill('0.80');
    await dur.blur();
    assert.equal(await dur.inputValue(), '7.00');

    // Shorten to 4.00s -> trims overhanging spotlight and caption tails.
    await dur.fill('4.00');
    await dur.blur();
    assert.equal(await dur.inputValue(), '4.00');
    await page.locator('#lanes [data-track=spotlights] .bar').click();
    assert.equal(await page.locator('#endMs').inputValue(), '4.00');

    // Undo restores both duration and untrimmed tail.
    await page.keyboard.press('Control+z');
    assert.equal(await dur.inputValue(), '7.00');
    await page.locator('#lanes [data-track=spotlights] .bar').click();
    assert.equal(await page.locator('#endMs').inputValue(), '5.00');

    await pinTarget(page, /^Capability ·/);
    await page.locator('#add-spotlight').click();
    const spots = page.locator('#lanes [data-track=spotlights] .bar');
    assert.equal(await spots.count(), 2);
    assert.match(await spots.first().innerText(), /right · Capability/);
    assert.match(await spots.last().innerText(), /left · Caveats/);
    assert.equal(await page.locator('#anchors').getByRole('button', { name: /Caveats/ }).count(), 0);
    const caveatsBox = await spots.last().boundingBox();
    const capEndGrip = await spots.first().locator('[data-edge=endMs]').boundingBox();
    expect(caveatsBox, 'Missing caveats spotlight geometry');
    expect(capEndGrip, 'Missing capability end grip geometry');
    await page.mouse.move(capEndGrip.x + capEndGrip.width / 2, capEndGrip.y + capEndGrip.height / 2);
    await page.mouse.down();
    await page.mouse.move(caveatsBox.x + caveatsBox.width - 2, capEndGrip.y + capEndGrip.height / 2, { steps: 4 });
    await page.mouse.up();
    assert.equal(await page.locator('#endMs').inputValue(), '5.00');
    assert.equal(await page.locator('#code-panes button').count(), 2);

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
  }
});

test('Studio UI supports ad-hoc 4x speed on advisory video takes and clamps strict pacing takes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cut-studio-pacing-ui-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const advisoryDir = join(root, 'takes', 'video', 'advisory');
  const strictDir = join(root, 'takes', 'video', 'strict');
  await cp(join(sampleRoot, 'studio', 'example'), advisoryDir, { recursive: true });
  await cp(join(sampleRoot, 'studio', 'example'), strictDir, { recursive: true });

  // Synthesize a tiny 7s 30fps MP4 for both takes so Studio serves real video takes from disk.
  await promisify(execFile)('ffmpeg', [
    '-y', '-nostdin', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=0x111111:s=1280x720:r=30:d=7',
    '-frames:v', '210', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    join(advisoryDir, 'capture.mp4'),
  ]);
  await cp(join(advisoryDir, 'capture.mp4'), join(strictDir, 'capture.mp4'));

  const baseManifest = JSON.parse(await readFile(join(advisoryDir, 'take.json'), 'utf8'));
  const videoMedia = {
    kind: 'video',
    file: 'capture.mp4',
    width: 1280,
    height: 720,
    scale: 1,
    fps: 30,
    frameCount: 210,
  };
  await writeFile(join(advisoryDir, 'take.json'), JSON.stringify({ ...baseManifest, media: videoMedia }));
  await writeFile(join(strictDir, 'take.json'), JSON.stringify({
    ...baseManifest,
    media: videoMedia,
    policy: { pacing: 'strict' },
  }));

  await runCutStudio(['cut', 'init', 'pacing-ui', 'video@advisory', 'video@strict', '--root', root]);
  const pacingCut = await readSavedCut(root, 'pacing-ui');
  pacingCut.clips[0]!.compression = [];
  await writeSavedCut(root, 'pacing-ui', pacingCut);

  const server = await startNativeStudio(root, 'pacing-ui');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(server.origin, { waitUntil: 'networkidle' });

    // 1. Advisory video clip: 4× Speed button is visible and inserts a 4× bar at playhead with no warnings.
    const addSpeed = page.locator('#add-speed');
    assert.equal(await addSpeed.isVisible(), true);
    await addSpeed.click();
    assert.equal(await page.locator('#lanes [data-track=compression] .bar').count(), 1);
    assert.equal(await page.locator('#startMs').inputValue(), '0.00');
    assert.equal(await page.locator('#endMs').inputValue(), '2.00');
    assert.equal(await page.locator('#pacing-warning').isVisible(), false);

    // 2. Switch to strict video clip: 4× Speed button is hidden and end trim clamps to eligible latency (2.90s).
    await page.locator('.timeline #clips .clip-select').nth(1).click();
    assert.equal(await addSpeed.isVisible(), false);

    const rail = await page.locator('#rail').boundingBox();
    expect(rail, 'Missing rail');
    const bar = page.locator('#lanes [data-track=compression] .bar').first();
    await bar.click();
    const handle = bar.locator('[data-edge=endMs]');
    const box = await handle.boundingBox();
    expect(box, 'Missing end handle');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + rail.width * 2 / 7, box.y + box.height / 2, { steps: 6 });
    assert.match(await page.locator('#trim-feedback').innerText(), /eligible latency/);
    await page.mouse.up();
    assert.equal(await page.locator('#endMs').inputValue(), '2.90');
  } finally {
    await browser.close();
    await server.close();
  }
});

test('web.scene records headless 2x Retina MP4 by default, drives wrapped <select> labels, and exports cleanly', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cut-studio-retina-scene-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const html = `<!doctype html>
  <html><body style="margin:0;padding:32px;background:#0d1117;color:#e6edf3;font-family:sans-serif">
    <main id="panel" style="width:420px;padding:20px;border:1px solid #30363d;border-radius:10px">
      <label style="display:flex;flex-direction:column;gap:6px">
        Target region
        <select id="region">
          <option value="iad1">US East (iad1)</option>
          <option value="fra1">Frankfurt (fra1)</option>
        </select>
      </label>
      <button id="go" style="margin-top:12px">Deploy</button>
      <p id="result" style="margin-top:12px">Idle</p>
    </main>
    <script>
      document.getElementById('go').addEventListener('click', () => {
        const region = document.getElementById('region').value;
        document.getElementById('result').textContent = 'Running...';
        setTimeout(() => {
          document.getElementById('result').textContent = 'Live in ' + region;
        }, 300);
      });
    </script>
  </body></html>`;

  const scenePath = join(root, 'retina-web.ts');
  await writeFile(scenePath, `
import { createServer } from 'node:http';
import { web } from ${JSON.stringify(join(repoRoot, 'src', 'capture', 'index.ts'))};

const html = ${JSON.stringify(html)};

export default web.scene({
  viewport: { width: 1280, height: 720 },
  regions: { panel: '#panel' },
  async setup() {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    return {
      url: 'http://127.0.0.1:' + port,
      cleanup: () => new Promise(resolve => server.close(() => resolve())),
    };
  },
  async preflight({ label, button, waitFor }) {
    await waitFor(label('Target region'), 'visible');
    await waitFor(button('Deploy'), 'enabled');
  },
  async run({ label, button, text, select, click, idle, realtime, mark }) {
    await realtime('choose-region').select(label('Target region'), 'fra1');
    await realtime('trigger').click(button('Deploy'));
    await idle('deploy-wait').waitFor(text('Live in fra1'), 'visible');
    mark('live', 'Live');
    await realtime('done').hold(150);
  },
});
`);

  const configPath = join(root, 'cut-studio.toml');
  await writeFile(configPath, [
    'root = "."',
    'default_cut = "retina"',
    '',
    '[scenes.retina-web]',
    'file = "./retina-web.ts"',
    '',
  ].join('\n'));

  const recorded = await runCutStudio(['record', 'retina-web', '--config', configPath]);
  const pin = parseRecordedPin(recorded.stdout);
  const { take } = await loadTakeFromRoot(root, pin);
  assert.equal(take.media.kind, 'video');
  assert.equal(take.media.width, 2560);
  assert.equal(take.media.height, 1440);
  assert.equal(take.media.scale, 2);

  await runCutStudio(['cut', 'init', 'retina', '--config', configPath]);
  const retinaCut = await readSavedCut(root, 'retina');
  assert.deepEqual(retinaCut.clips.map(clip => clip.take), [pin]);

  const out = join(root, 'retina.mp4');
  await runCutStudio(['export', 'retina', '--config', configPath, '--out', out]);
  const { stdout } = await promisify(execFile)('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height', '-of', 'csv=p=0', out,
  ]);
  assert.equal(stdout.trim(), '2560,1440');
});
