import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { expect } from '@workspace/utils/expect';
import { parse, type ParseError } from 'jsonc-parser';
import { chromium, type CDPSession, type Page } from 'playwright-core';
import { z } from 'zod';
import { SceneManifestSchema, TakeProvenanceSchema } from './schema.ts';

const run = promisify(execFile);
const contents = '/Applications/Visual Studio Code.app/Contents';
const code = join(contents, 'MacOS/Code');
const app = join(contents, 'Resources/app');
const internalId = 'wycats.vscode-vercel';
const defaultRoot = join(homedir(), 'Library/Application Support/vscode-vercel-demo');
export const ProfileSchema = SceneManifestSchema.shape.profile;
export type Profile = z.infer<typeof ProfileSchema>;

const portSchema = z.int().min(1).max(65535);
const endpointSchema = z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/).refine(url =>
  portSchema.safeParse(Number(url.split(':').at(-1))).success);
const handleSchema = z.strictObject({
  profile: ProfileSchema,
  workspace: z.string().min(1),
  pid: z.int().positive(),
  cdpUrl: endpointSchema,
  browserPath: z.string().regex(/^\/devtools\/browser\/[\w-]+$/),
  vsixSha256: TakeProvenanceSchema.shape.vsixSha256.nullable(),
  vscodeVersion: TakeProvenanceSchema.shape.vscodeVersion,
  copilotVersion: TakeProvenanceSchema.shape.copilotVersion,
});

export type DemoStageHandle = z.infer<typeof handleSchema>;

export interface StageSession {
  page: Page;
  cdp: CDPSession;
  close(): Promise<void>;
}

export interface DemoStage {
  open(profile: Profile, workspace: string, options: { port?: number; vsix?: string }): Promise<DemoStageHandle>;
  status(profile: Profile): Promise<DemoStageHandle | undefined>;
  close(profile: Profile): Promise<void>;
  attach(cdpUrl: string): Promise<StageSession>;
}

export interface StageHost {
  install(profile: Profile, args: string[], vsix: string): Promise<void>;
  launch(args: string[], port: number): Promise<number>;
  running(pid: number, userData: string): Promise<boolean>;
  endpoint(url: string): Promise<string | undefined>;
  stop(pid: number): Promise<void>;
  warm(handle: DemoStageHandle): Promise<void>;
  versions(extensions: string): Promise<Pick<DemoStageHandle, 'vscodeVersion' | 'copilotVersion'>>;
}

const settings = {
  'workbench.colorTheme': 'Default Dark Modern',
  'workbench.startupEditor': 'none',
  'workbench.tips.enabled': false,
  'git.openRepositoryInParentFolders': 'never',
  'git.autoRepositoryDetection': false,
  'window.commandCenter': true,
  'window.zoomLevel': 0,
  'window.newWindowDimensions': 'default',
  'window.restoreWindows': 'none',
  'chat.tools.global.autoApprove': false,
  'chat.tools.eligibleForAutoApproval': {
    vercel_connect_blob_store: false,
    connectBlobStore: false,
  },
  'extensions.autoCheckUpdates': false,
  'extensions.autoUpdate': false,
  'extensions.ignoreRecommendations': true,
  'update.mode': 'none',
  'update.showReleaseNotes': false,
  'settingsSync.enabled': false,
  'window.title': '${rootName}',
  'telemetry.telemetryLevel': 'off',
};

export function stageEnvironment(env: NodeJS.ProcessEnv) {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    key !== 'ELECTRON_RUN_AS_NODE' && !key.startsWith('VSCODE_')));
}

async function json(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function publish(path: string, data: unknown) {
  const temp = `${path}.${randomUUID()}`;
  try {
    await writeFile(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function configure(path: string) {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;

    text = '{}';
  }

  const errors: ParseError[] = [];
  const existing: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length) throw new Error('Repair the demo profile settings before opening it');

  const previous = z.record(z.string(), z.unknown()).parse(existing);
  await publish(path, { ...previous, ...settings });
}

async function optional(path: string) {
  try {
    return await json(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;

    return undefined;
  }
}

const nativeHost: StageHost = {
  async install(profile, args, vsix) {
    const { stdout } = await run('/usr/bin/unzip', ['-p', vsix, 'extension/package.json']);
    const publisher = profile === 'internal' ? 'wycats' : 'vercel';
    z.object({ name: z.literal('vscode-vercel'), publisher: z.literal(publisher) }).parse(JSON.parse(stdout));

    await run(join(app, 'bin/code'), [...args, '--install-extension', vsix, '--force'], {
      env: stageEnvironment(process.env), timeout: 120_000,
    });
  },
  async launch(args, port) {
    const check = createServer();
    check.listen(port, '127.0.0.1');
    await once(check, 'listening');
    await new Promise<void>(resolve => check.close(() => resolve()));

    const child = spawn(code, args, {
      detached: true, stdio: 'ignore', env: stageEnvironment(process.env),
    });
    await once(child, 'spawn');
    child.unref();
    expect(child.pid, 'VS Code did not start');

    return child.pid;
  },
  async running(pid, userData) {
    try {
      const { stdout } = await run('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command=']);
      return stdout.startsWith(`${code} `) && stdout.includes(`--user-data-dir=${userData} `);
    } catch (error) {
      if ((error as { code?: number }).code === 1) return false;

      throw error;
    }
  },
  async endpoint(url) {
    try {
      const response = await fetch(`${endpointSchema.parse(url)}/json/version`, {
        redirect: 'error', signal: AbortSignal.timeout(1000),
      });
      const info = z.object({ webSocketDebuggerUrl: z.string() }).parse(await response.json());
      return new URL(info.webSocketDebuggerUrl).pathname;
    } catch {
      return undefined;
    }
  },
  async stop(pid) {
    process.kill(pid, 'SIGTERM');
  },
  async warm({ cdpUrl, browserPath }) {
    const session = await connect(cdpUrl, browserPath);
    try {
      const { page } = session;
      const bell = page.locator('[id="status.notifications"] .codicon');
      await bell.waitFor();
      if (await page.locator('.monaco-dialog-box:visible').count()) {
        console.warn('Complete stage setup off camera, then close and reopen the stage.');
        return;
      }

      // Do Not Disturb is a persisted workbench command, not a user setting.
      if (!await bell.evaluate(icon => icon.className.includes('bell-slash'))) {
        await page.keyboard.press('F1');
        const command = 'Notifications: Toggle Do Not Disturb Mode';
        await page.locator('.quick-input-widget input:visible').fill(`>${command}`);
        await page.locator('.quick-input-list .monaco-list-row').filter({
          hasText: /^Notifications: Toggle Do Not Disturb Mode$/,
        }).click();
        await page.locator('[id="status.notifications"] .codicon-bell-slash').waitFor();
      }
    } finally {
      await session.close();
    }
  },
  async versions(extensions) {
    const manifest = z.object({ version: z.string() });
    const installed = z.array(manifest.extend({ identifier: z.object({ id: z.string() }) }))
      .parse(await optional(join(extensions, 'extensions.json')) ?? []);
    const chat = installed.find(item => item.identifier.id.toLowerCase() === 'github.copilot-chat');
    const bundled = await optional(join(app, 'extensions/copilot/package.json'));

    return {
      vscodeVersion: manifest.parse(await json(join(app, 'package.json'))).version,
      copilotVersion: chat?.version ?? (bundled ? manifest.parse(bundled).version : 'not-installed'),
    };
  },
};

async function connect(url: string, browserPath: string): Promise<StageSession> {
  const ws = endpointSchema.parse(url).replace('http:', 'ws:') + browserPath;
  const browser = await chromium.connectOverCDP(ws, { noDefaults: true, timeout: 10_000 });
  try {
    const workbenches = () => browser.contexts().flatMap(context => context.pages()).filter(page =>
      page.url().startsWith('vscode-file://vscode-app/') && page.url().includes('/workbench.html'));
    const deadline = performance.now() + 15_000;
    while (!workbenches().length && performance.now() < deadline) await delay(100);

    const pages = workbenches();
    const [page] = pages;
    if (!page || pages.length !== 1) throw new Error('Expected exactly one VS Code workbench');

    page.setDefaultTimeout(10_000);
    await page.locator('.monaco-workbench').waitFor();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });

    return {
      page, cdp,
      async close() {
        try {
          await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
          await cdp.detach();
        } finally {
          await browser.close();
        }
      },
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

export function macStage(root = defaultRoot, host: StageHost = nativeHost): DemoStage {
  const directory = (profile: Profile) => join(root, ProfileSchema.parse(profile));
  const handlePath = (profile: Profile) => join(directory(profile), 'stage-handle.json');
  const data = (profile: Profile) => join(directory(profile), 'user-data');

  async function current(profile: Profile) {
    const raw = await optional(handlePath(profile));
    if (raw === undefined) return;

    const handle = handleSchema.parse(raw);
    if (handle.profile !== profile) throw new Error('Stage profile mismatch');
    return await host.running(handle.pid, data(profile)) ? handle : undefined;
  }

  async function stop(profile: Profile, pid: number) {
    if (!await host.running(pid, data(profile))) return;

    await host.stop(pid);
    for (let i = 0; i < 50; i++) {
      if (!await host.running(pid, data(profile))) return;

      await delay(200);
    }

    throw new Error('Stage is still running; close it manually');
  }

  async function acquire(profile: Profile) {
    const home = directory(profile);
    await mkdir(home, { recursive: true, mode: 0o700 });
    const lock = join(home, '.busy');
    try {
      await writeFile(lock, String(process.pid), { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;

      throw new Error(`Stage is busy. Check the owning process in ${lock}`);
    }

    return () => rm(lock);
  }

  async function exclusive<T>(profile: Profile, work: () => Promise<T>) {
    const release = await acquire(profile);
    try {
      return await work();
    } finally {
      await release();
    }
  }

  const stage: DemoStage = {
    async open(profile, workspace, options) {
      const folder = await realpath(workspace);
      if (!(await stat(folder)).isDirectory()) throw new Error('Expected a workspace directory');
      if (await current(profile)) throw new Error('Close the existing stage first');

      const port = portSchema.parse(options.port ?? (profile === 'internal' ? 9323 : 9322));
      const cdpUrl = `http://127.0.0.1:${port}`;
      const home = directory(profile);
      const extensions = join(home, 'extensions');
      const user = join(data(profile), 'User');
      await mkdir(user, { recursive: true });
      await mkdir(extensions, { recursive: true });

      const internal = profile === 'internal';
      await configure(join(user, 'settings.json'));
      await publish(join(data(profile), 'argv.json'), internal ? { 'enable-proposed-api': [internalId] } : {});

      const args = [`--user-data-dir=${data(profile)}`, `--extensions-dir=${extensions}`];
      const receipt = join(home, 'vsix.json');
      if (options.vsix) {
        const path = resolve(options.vsix);
        const sha = createHash('sha256').update(await readFile(path)).digest('hex');
        await host.install(profile, args, path);
        await publish(receipt, sha);
      }

      const vsixSha256 = await optional(receipt) ?? null;
      const versions = await host.versions(extensions);
      const pid = await host.launch([
        ...args, '--new-window', '--skip-welcome', '--skip-release-notes', '--disable-updates',
        '--sync', 'off', '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${port}`,
        ...(internal ? [`--enable-proposed-api=${internalId}`] : []), folder,
      ], port);

      try {
        const deadline = performance.now() + 45_000;
        while (performance.now() < deadline) {
          if (!await host.running(pid, data(profile))) throw new Error('VS Code exited during startup');

          const browserPath = await host.endpoint(cdpUrl);
          if (browserPath) {
            const handle = handleSchema.parse({
              profile, workspace: folder, cdpUrl, pid, browserPath, vsixSha256, ...versions,
            });
            await host.warm(handle);
            await publish(handlePath(profile), handle);
            return handle;
          }

          await delay(250);
        }

        throw new Error('Timed out warming VS Code');
      } catch (error) {
        await stop(profile, pid);
        throw error;
      }
    },
    async status(profile) {
      const handle = await current(profile);
      if (handle && await host.endpoint(handle.cdpUrl) !== handle.browserPath) {
        throw new Error(`Lost ${profile} stage endpoint`);
      }

      return handle;
    },
    async close(profile) {
      const handle = await current(profile);
      if (handle) await stop(profile, handle.pid);

      await rm(handlePath(profile), { force: true });
    },
    async attach(cdpUrl) {
      const url = endpointSchema.parse(cdpUrl);
      for (const profile of ProfileSchema.options) {
        const handle = await current(profile);
        if (handle?.cdpUrl !== url) continue;

        const release = await acquire(profile);
        try {
          const session = await connect(url, handle.browserPath);
          return { ...session, close: () => session.close().finally(release) };
        } catch (error) {
          await release();
          throw error;
        }
      }

      throw new Error('No matching open demo stage');
    },
  };

  return {
    ...stage,
    open: (profile, folder, options) => exclusive(profile, () => stage.open(profile, folder, options)),
    close: profile => exclusive(profile, () => stage.close(profile)),
  };
}
