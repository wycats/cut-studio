import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { loadTakeFromRoot, repoRoot, runCutStudio } from './helpers.ts';

test('installed VS Code → attach-only take → pinned native Cut Studio export', async t => {
  // Keep Electron's profile socket below the macOS Unix socket path limit.
  const root = await mkdtemp('/tmp/demo-record-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'empty-folder');
  await mkdir(workspace);

  const configPath = join(root, 'cut-studio.toml');
  await writeFile(configPath, [
    `root = ${JSON.stringify(root)}`,
    'default_cut = "smoke"',
    '',
    '[producer]',
    'name = "cut-studio-vscode-smoke"',
    'version = "0.3.0"',
    '',
    '[stage.vscode]',
    `storage_root = ${JSON.stringify(join(root, 'profiles'))}`,
    '',
    '[stage.vscode.profiles.default]',
    'default_port = 19322',
    '',
    '[scenes.workbench-smoke]',
    `file = ${JSON.stringify(join(repoRoot, 'examples', 'vscode', 'smoke.ts'))}`,
    'profile = "default"',
    '',
  ].join('\n'));

  console.log('Opening a temporary, isolated VS Code window for real-host qualification');
  const opened = await runCutStudio([
    'stage', 'open', 'default', workspace, '--port', '19322', '--config', configPath,
  ]);
  const cdpMatch = /http:\/\/127\.0\.0\.1:\d+/.exec(opened.stdout);
  assert.ok(cdpMatch, `Expected CDP URL in stage open output: ${opened.stdout}`);
  const cdpUrl = cdpMatch[0];

  let pin: string;
  try {
    const recorded = await runCutStudio([
      'record', 'workbench-smoke', '--cdp', cdpUrl, '--config', configPath,
    ]);
    const recordedLine = recorded.stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? '';
    pin = recordedLine.replace(/^Recorded\s+/, '');
    assert.match(pin, /^workbench-smoke@/);

    const status = await runCutStudio(['stage', 'status', 'default', '--config', configPath]);
    assert.ok(status.stdout.includes(cdpUrl));
  } finally {
    await runCutStudio(['stage', 'close', 'default', '--config', configPath]);
  }

  const { take } = await loadTakeFromRoot(root, pin);
  assert.deepEqual(take.events.map(e => e.kind), ['press', 'marker', 'marker']);
  assert.ok(take.bounds.some(frame => frame.boxes.command));
  assert.ok(take.bounds.some(frame => frame.boxes.quick));
  assert.ok(!take.bounds.at(-1)?.boxes.quick);

  await runCutStudio(['cut', 'init', 'smoke', pin, '--root', root, '--config', configPath]);
  const output = join(root, 'smoke.mp4');
  await runCutStudio(['export', 'smoke', '--root', root, '--out', output, '--config', configPath]);
  assert.ok((await stat(output)).size > 0);
});
