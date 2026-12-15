import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { exportCut } from '../src/exporter.ts';
import { openExportHost } from '../src/playwright-host.ts';
import { openProject } from '../src/project.ts';
import { record } from '../src/recorder.ts';
import { macStage } from '../src/stage.ts';
import { takeFor } from '../src/timeline.ts';

test('installed VS Code → attach-only take → pinned Cut Studio export', async t => {
  // Keep Electron's profile socket below the macOS Unix socket path limit.
  const root = await mkdtemp('/tmp/demo-record-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'empty-folder');
  await mkdir(workspace);
  const stage = macStage(join(root, 'profiles'));
  const scene = fileURLToPath(new URL('../scenes/workbench-smoke.json', import.meta.url));

  console.log('Opening a temporary, isolated VS Code window for real-host qualification');
  const handle = await stage.open('marketplace', workspace, { port: 19322 });
  let pin: string;
  try {
    pin = await record(stage, root, scene, { cdp: handle.cdpUrl });
    assert.deepEqual(await stage.status('marketplace'), handle);
  } finally {
    await stage.close('marketplace');
  }

  assert.equal(await stage.status('marketplace'), undefined);
  const store = await openProject(root, 'smoke', [pin]);
  const { takes, cut } = store.project;
  const take = takeFor(takes, pin);
  assert.deepEqual(take.events.map(e => e.event), ['cdp-click', 'state-change', 'verified']);
  assert.ok(take.bounds.some(frame => frame.boxes.command));
  assert.ok(take.bounds.some(frame => frame.boxes.quick));
  assert.ok(!take.bounds.at(-1)?.boxes.quick);

  const host = await openExportHost(store);
  try {
    const output = join(root, 'smoke.mp4');
    await exportCut(host, cut, takes, output);
    assert.ok((await stat(output)).size > 0);
  } finally {
    await host.close();
  }
});
