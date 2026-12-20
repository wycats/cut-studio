import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  assertUserDataSocketPath,
  createMacStage,
  expectedWindowTitle,
  stageEnvironment,
  type StageHost,
} from '../src/vscode/index.ts';

type Profile = 'stable' | 'preview';

class Host implements StageHost<Profile> {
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

  async inspect() {
    return {
      vscodeVersion: '1.150',
      extensions: [{ id: 'acme.demo-ext', version: '0.78' }],
    };
  }
}

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'demo-profile-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function stageWith(host: StageHost<Profile>) {
  return createMacStage<Profile>({
    root,
    host,
    profiles: {
      stable: { defaultPort: 9322 },
      preview: {
        defaultPort: 9323,
        proposedApiExtensions: ['acme.demo-ext'],
        settings: { 'acme.preview': true },
      },
    },
  });
}

it('separates profiles, preserves installed provenance and never reuses a stale PID or browser', async () => {
  const host = new Host();
  const stage = stageWith(host);
  const vsix = join(root, 'preview.vsix');
  await writeFile(vsix, 'preview');

  const opened = await stage.open('preview', root, { vsix, port: 9999 });
  const data = join(root, 'preview/user-data');
  const settings = JSON.parse(await readFile(join(data, 'User/settings.json'), 'utf8'));

  expect(opened.workspace).toBe(await realpath(root));
  expect(opened.vsixSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(opened.extensions).toEqual([{ id: 'acme.demo-ext', version: '0.78' }]);
  expect(host.args).toContain('--enable-proposed-api=acme.demo-ext');
  expect(host.args).toContain(`--extensions-dir=${join(root, 'preview/extensions')}`);
  expect(host.args).toContain('--remote-debugging-port=9999');
  expect(settings['extensions.autoUpdate']).toBe(false);
  expect(settings['settingsSync.enabled']).toBe(false);
  expect(settings['acme.preview']).toBe(true);
  expect(await stageWith(host).status('preview')).toEqual(opened);
  await expect(stage.open('preview', root, {})).rejects.toThrow(/existing stage/);

  host.browser = '/devtools/browser/replacement';
  await expect(stage.status('preview')).rejects.toThrow(/Lost/);
  await stage.close('preview');
  expect(await readdir(join(root, 'preview'))).not.toContain('stage-handle.json');

  const path = join(data, 'User/settings.json');
  await writeFile(path, '{ // configured off camera\n "acme.customFlag":true, "extensions.autoUpdate":true, }');
  const reopened = await stage.open('preview', root, {});
  const retained = JSON.parse(await readFile(path, 'utf8'));
  expect(retained['acme.customFlag']).toBe(true);
  expect(retained['extensions.autoUpdate']).toBe(false);
  expect(reopened.vsixSha256).toEqual(opened.vsixSha256);
  expect(host.installed).toBe(1);

  host.alive = false;
  expect(await stage.status('preview')).toBeUndefined();

  const stable = await stage.open('stable', root, {});
  expect(stable.vsixSha256).toBeNull();
  expect(host.args.join(' ')).not.toContain('enable-proposed-api');
  expect(await readFile(join(root, 'stable/user-data/argv.json'), 'utf8')).not.toContain('proposed');
});

it('stops failed warmups, rejects remote endpoints and isolates the child environment', async () => {
  const host = new Host();
  const stage = stageWith(host);
  host.warmFailure = true;

  await expect(stage.open('stable', root, {})).rejects.toThrow(/Workbench/);
  expect(host.alive).toBe(false);
  expect(await stage.status('stable')).toBeUndefined();
  await expect(stage.attach('http://example.org:1234')).rejects.toThrow();
  await expect(stage.attach('http://127.0.0.1:9322')).rejects.toThrow(/No matching/);
  expect(stageEnvironment({ ELECTRON_RUN_AS_NODE: '1', VSCODE_IPC_HOOK_CLI: 'hook', PATH: 'bin' }))
    .toEqual({ PATH: 'bin' });
});

it('accepts .code-workspace files, computes expected window titles, and guards macOS IPC socket paths', async () => {
  const host = new Host();
  const stage = stageWith(host);

  const workspaceFile = join(root, 'walkthrough.code-workspace');
  await writeFile(workspaceFile, JSON.stringify({ folders: [{ path: '.' }] }));
  const opened = await stage.open('stable', workspaceFile, {});
  expect(opened.workspace).toBe(await realpath(workspaceFile));
  expect(host.args.at(-1)).toBe(await realpath(workspaceFile));
  await stage.close('stable');

  const plainFile = join(root, 'notes.txt');
  await writeFile(plainFile, 'not a workspace');
  await expect(stage.open('stable', plainFile, {})).rejects.toThrow(/workspace directory or \.code-workspace file/);

  expect(expectedWindowTitle('/tmp/demo-workspace')).toBe('demo-workspace');
  expect(expectedWindowTitle('/tmp/walkthrough.code-workspace')).toBe('walkthrough (Workspace)');

  expect(() => assertUserDataSocketPath('/Users/alice/.cache/cs/walkthrough/user-data', 'darwin')).not.toThrow();
  expect(() => assertUserDataSocketPath(
    '/Users/alice/Library/Application Support/very-long-walkthrough-stage-root/walkthrough/user-data',
    'darwin',
  )).toThrow(/103-byte Unix socket limit.*storageRoot/);
  expect(() => assertUserDataSocketPath(
    '/Users/alice/Library/Application Support/very-long-walkthrough-stage-root/walkthrough/user-data',
    'linux',
  )).not.toThrow();
});
