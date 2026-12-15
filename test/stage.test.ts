import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { macStage, stageEnvironment, type StageHost } from '../src/stage.ts';

class Host implements StageHost {
  args: string[] = [];
  alive = false;
  installed = 0;
  browser = '/devtools/browser/demo';
  warmFailure = false;

  async install() {
    this.installed++;
  }

  async launch(args: string[]) {
    this.alive = true;
    this.args = args;
    return 42;
  }

  async running(pid: number) {
    return this.alive && pid === 42;
  }

  async stop() {
    this.alive = false;
  }

  async endpoint() {
    return this.browser;
  }

  async warm() {
    if (this.warmFailure) throw new Error('Workbench did not load');
  }

  async versions() {
    return { vscodeVersion: '1.150', copilotVersion: '0.78' };
  }
}

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'demo-profile-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('separates profiles, preserves installed provenance and never reuses a stale PID or browser', async () => {
  const host = new Host();
  const stage = macStage(root, host);
  const vsix = join(root, 'preview.vsix');
  await writeFile(vsix, 'preview');
  const opened = await stage.open('internal', root, { vsix, port: 9999 });
  const data = join(root, 'internal/user-data');
  const settings = JSON.parse(await readFile(join(data, 'User/settings.json'), 'utf8'));

  expect(opened.workspace).toBe(await realpath(root));
  expect(opened.vsixSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(host.args).toContain('--enable-proposed-api=wycats.vscode-vercel');
  expect(host.args).toContain(`--extensions-dir=${join(root, 'internal/extensions')}`);
  expect(host.args).toContain('--remote-debugging-port=9999');
  expect(settings['extensions.autoUpdate']).toBe(false);
  expect(settings['settingsSync.enabled']).toBe(false);
  expect(await macStage(root, host).status('internal')).toEqual(opened);
  await expect(stage.open('internal', root, {})).rejects.toThrow(/existing stage/);

  host.browser = '/devtools/browser/replacement';
  await expect(stage.status('internal')).rejects.toThrow(/Lost/);
  await stage.close('internal');
  expect(await readdir(join(root, 'internal'))).not.toContain('stage-handle.json');
  const path = join(data, 'User/settings.json');
  await writeFile(path, '{ // configured off camera\n "vscode-vercel.kit.enabled":true, "extensions.autoUpdate":true, }');
  const reopened = await stage.open('internal', root, {});
  const retained = JSON.parse(await readFile(path, 'utf8'));
  expect(retained['vscode-vercel.kit.enabled']).toBe(true);
  expect(retained['extensions.autoUpdate']).toBe(false);
  expect(reopened.vsixSha256).toEqual(opened.vsixSha256);
  expect(host.installed).toBe(1);

  host.alive = false;
  expect(await stage.status('internal')).toBeUndefined();
  const marketplace = await stage.open('marketplace', root, {});
  expect(marketplace.vsixSha256).toBeNull();
  expect(host.args.join(' ')).not.toContain('enable-proposed-api');
  expect(await readFile(join(root, 'marketplace/user-data/argv.json'), 'utf8')).not.toContain('proposed');
});

it('stops failed warmups, rejects remote endpoints and isolates the child environment', async () => {
  const host = new Host();
  const stage = macStage(root, host);
  host.warmFailure = true;
  await expect(stage.open('marketplace', root, {})).rejects.toThrow(/Workbench/);
  expect(host.alive).toBe(false);
  expect(await stage.status('marketplace')).toBeUndefined();
  await expect(stage.attach('http://example.org:1234')).rejects.toThrow();
  await expect(stage.attach('http://127.0.0.1:9322')).rejects.toThrow(/No matching/);
  expect(stageEnvironment({ ELECTRON_RUN_AS_NODE: '1', VSCODE_IPC_HOOK_CLI: 'hook', PATH: 'bin' }))
    .toEqual({ PATH: 'bin' });
});
