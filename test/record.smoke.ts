import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { recordWorkbenchSmoke } from '../examples/vscode/smoke.ts';
import { takeFor } from '../src/core/index.ts';
import { exportCut, openExportHost, openProject } from '../src/node/index.ts';
import { createMacStage } from '../src/vscode/index.ts';

test('installed VS Code → attach-only take → pinned Cut Studio export', async t => {
  // Keep Electron's profile socket below the macOS Unix socket path limit.
  const root = await mkdtemp('/tmp/demo-record-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'empty-folder');
  await mkdir(workspace);

  const stage = createMacStage({
    root: join(root, 'profiles'),
    profiles: {
      default: { defaultPort: 19322 },
    },
  });

  console.log('Opening a temporary, isolated VS Code window for real-host qualification');
  const handle = await stage.open('default', workspace, { port: 19322 });
  let pin: string;
  try {
    pin = await recordWorkbenchSmoke(stage, 'default', root, { cdp: handle.cdpUrl });
    assert.deepEqual(await stage.status('default'), handle);
  } finally {
    await stage.close('default');
  }

  assert.equal(await stage.status('default'), undefined);
  const store = await openProject(root, 'smoke', [pin]);
  const { takes, cut } = store.project;
  const take = takeFor(takes, pin);
  assert.deepEqual(take.events.map(e => e.kind), ['press', 'marker', 'marker']);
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
