import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { parse, type ParseError } from 'jsonc-parser';
import { z } from 'zod';
import { NameSchema, type PresentationPolicy } from '../core/index.ts';
import type { StageDefinition } from '../node/config.ts';
import { expect } from '../expect.ts';
import {
  InstalledExtensionSchema,
  hashVsix,
  installVsix,
  readInstalledExtensions,
  readVsCodeVersion,
  readVsixPackageJson,
  type InstalledExtension,
} from './extensions.ts';
import {
  connectWorkbench,
  enableDoNotDisturb,
  loopbackEndpointSchema,
  type StageSession,
} from './workbench.ts';

const run = promisify(execFile);
const defaultAppContents = '/Applications/Visual Studio Code.app/Contents';
const defaultStorageRoot = join(homedir(), 'Library/Application Support/cut-studio-vscode');

const portSchema = z.int().min(1).max(65535);
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

export const StageHandleSchema = z.strictObject({
  profile: NameSchema,
  workspace: z.string().min(1),
  pid: z.int().positive(),
  cdpUrl: loopbackEndpointSchema,
  browserPath: z.string().regex(/^\/devtools\/browser\/[\w-]+$/),
  vsixSha256: sha256Schema.nullable(),
  vscodeVersion: z.string().min(1),
  extensions: z.array(InstalledExtensionSchema),
  bundledExtensions: z.array(InstalledExtensionSchema).optional(),
});

export interface StageHandle<P extends string = string> {
  profile: P;
  workspace: string;
  pid: number;
  cdpUrl: string;
  browserPath: string;
  vsixSha256: string | null;
  vscodeVersion: string;
  extensions: InstalledExtension[];
  bundledExtensions?: InstalledExtension[] | undefined;
}

export interface StageProfileConfig {
  defaultPort: number;
  proposedApiExtensions?: readonly string[];
  settings?: Readonly<Record<string, unknown>>;
  validateVsix?: (manifest: Record<string, unknown>, vsixPath: string) => void;
}

export interface StageOpenOptions {
  port?: number;
  vsix?: string;
}

export interface DemoStage<P extends string = string> {
  readonly profiles: readonly P[];
  open<K extends P>(profile: K, workspace: string, options?: StageOpenOptions): Promise<StageHandle<K>>;
  status<K extends P>(profile: K): Promise<StageHandle<K> | undefined>;
  close(profile: P): Promise<void>;
  attach(cdpUrl: string): Promise<StageSession>;
}

export interface StageHost<P extends string = string> {
  install(profile: P, args: string[], vsixPath: string): Promise<void>;
  launch(args: string[], port: number): Promise<number>;
  running(pid: number, userData: string): Promise<boolean>;
  endpoint(url: string): Promise<string | undefined>;
  stop(pid: number): Promise<void>;
  warm(handle: StageHandle<P>): Promise<void>;
  attach?(cdpUrl: string, browserPath: string): Promise<StageSession>;
  inspect(extensionsDir: string): Promise<{
    vscodeVersion: string;
    extensions: InstalledExtension[];
    bundledExtensions?: InstalledExtension[] | undefined;
  }>;
}

export interface MacStageConfig<P extends string = string> {
  root?: string;
  profiles: Readonly<Record<P, StageProfileConfig>>;
  settings?: Readonly<Record<string, unknown>>;
  appContentsPath?: string;
  host?: StageHost<P>;
}

export const defaultStageSettings: Readonly<Record<string, unknown>> = {
  'workbench.colorTheme': 'Default Dark Modern',
  'workbench.startupEditor': 'none',
  'workbench.tips.enabled': false,
  'git.openRepositoryInParentFolders': 'never',
  'git.autoRepositoryDetection': false,
  'window.commandCenter': true,
  'window.zoomLevel': 0,
  'window.newWindowDimensions': 'default',
  'window.restoreWindows': 'none',
  'extensions.autoCheckUpdates': false,
  'extensions.autoUpdate': false,
  'extensions.ignoreRecommendations': true,
  'update.mode': 'none',
  'update.showReleaseNotes': false,
  'settingsSync.enabled': false,
  'window.title': '${rootName}',
  'telemetry.telemetryLevel': 'off',
};

export function stageEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    key !== 'ELECTRON_RUN_AS_NODE' && !key.startsWith('VSCODE_')));
}

// macOS sockaddr_un.sun_path is 104 bytes including NUL; VS Code creates `<user-data>/<ver>-main.sock`.
const MACOS_SOCKET_PATH_LIMIT = 103;
const VSCODE_SOCKET_SAMPLE = '1.999-main.sock';

export function assertUserDataSocketPath(userDataDir: string, platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'darwin') return;
  const sampleSocketPath = join(userDataDir, VSCODE_SOCKET_SAMPLE);
  const byteLength = Buffer.byteLength(sampleSocketPath, 'utf8');
  if (byteLength > MACOS_SOCKET_PATH_LIMIT) {
    throw new Error(
      `Stage user-data path "${userDataDir}" exceeds macOS's ${MACOS_SOCKET_PATH_LIMIT}-byte Unix socket limit for VS Code IPC (${byteLength} bytes for "${sampleSocketPath}"); configure a shorter storageRoot (for example ~/.cache/<name>).`,
    );
  }
}

async function publishJson(path: string, data: unknown) {
  const temp = `${path}.${randomUUID()}`;
  try {
    await writeFile(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function readOptionalJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function configureSettings(path: string, merged: Readonly<Record<string, unknown>>) {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    text = '{}';
  }

  const errors: ParseError[] = [];
  const existing: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length) {
    throw new Error('Repair the stage profile settings before opening it');
  }

  const previous = z.record(z.string(), z.unknown()).parse(existing);
  await publishJson(path, { ...previous, ...merged });
}

function createNativeHost<P extends string>(
  appContentsPath: string,
  profiles: Readonly<Record<P, StageProfileConfig>>,
  stageSettings?: Readonly<Record<string, unknown>>,
): StageHost<P> {
  const codeBin = join(appContentsPath, 'MacOS/Code');
  const appResources = join(appContentsPath, 'Resources/app');

  return {
    async install(profile, args, vsixPath) {
      const validate = profiles[profile]?.validateVsix;
      if (validate) {
        const manifest = await readVsixPackageJson(vsixPath);
        validate(manifest, vsixPath);
      }

      await installVsix(appResources, args, vsixPath, stageEnvironment(process.env));
    },
    async launch(args, port) {
      const userDataArg = args.find(arg => arg.startsWith('--user-data-dir='));
      if (userDataArg) {
        assertUserDataSocketPath(userDataArg.slice('--user-data-dir='.length));
      }

      const check = createServer();
      check.listen(port, '127.0.0.1');
      await once(check, 'listening');
      await new Promise<void>(resolveClose => check.close(() => resolveClose()));

      const child = spawn(codeBin, args, {
        detached: true,
        stdio: 'ignore',
        env: stageEnvironment(process.env),
      });
      await once(child, 'spawn');
      child.unref();
      expect(child.pid, 'VS Code did not start');

      return child.pid;
    },
    async running(pid, userData) {
      try {
        const { stdout } = await run('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command=']);
        return stdout.startsWith(`${codeBin} `) && stdout.includes(`--user-data-dir=${userData} `);
      } catch (error) {
        if ((error as { code?: number }).code === 1) return false;
        throw error;
      }
    },
    async endpoint(url) {
      try {
        const response = await fetch(`${loopbackEndpointSchema.parse(url)}/json/version`, {
          redirect: 'error',
          signal: AbortSignal.timeout(1000),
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
    async warm({ profile, cdpUrl, browserPath }) {
      const statusBarVisible = profiles[profile]?.settings?.['workbench.statusBar.visible']
        ?? stageSettings?.['workbench.statusBar.visible'];
      if (statusBarVisible === false) return;

      const session = await connectWorkbench(cdpUrl, browserPath);
      try {
        await enableDoNotDisturb(session.page);
      } finally {
        await session.close();
      }
    },
    async inspect(extensionsDir) {
      const [vscodeVersion, extensions] = await Promise.all([
        readVsCodeVersion(appResources),
        readInstalledExtensions(extensionsDir),
      ]);
      return { vscodeVersion, extensions };
    },
  };
}

export function createMacStage<P extends string>(config: MacStageConfig<P>): DemoStage<P> {
  const root = config.root ?? defaultStorageRoot;
  const appContentsPath = config.appContentsPath ?? defaultAppContents;
  const profileNames = Object.keys(config.profiles) as P[];
  if (!profileNames.length) {
    throw new Error('At least one stage profile must be configured');
  }

  for (const name of profileNames) {
    NameSchema.parse(name);
  }

  const host = config.host ?? createNativeHost(appContentsPath, config.profiles, config.settings);

  function requireProfile(profile: P): StageProfileConfig {
    if (!Object.hasOwn(config.profiles, profile)) {
      throw new Error(`Unknown stage profile: ${profile}`);
    }
    return config.profiles[profile];
  }

  const directory = (profile: P) => {
    requireProfile(profile);
    return join(root, profile);
  };
  const handlePath = (profile: P) => join(directory(profile), 'stage-handle.json');
  const data = (profile: P) => join(directory(profile), 'user-data');

  async function current<K extends P>(profile: K): Promise<StageHandle<K> | undefined> {
    const raw = await readOptionalJson(handlePath(profile));
    if (raw === undefined) return undefined;

    const handle = StageHandleSchema.parse(raw) as StageHandle<K>;
    if (handle.profile !== profile) {
      throw new Error('Stage profile mismatch');
    }

    return await host.running(handle.pid, data(profile)) ? handle : undefined;
  }

  async function stop(profile: P, pid: number) {
    if (!await host.running(pid, data(profile))) return;

    await host.stop(pid);
    for (let i = 0; i < 50; i++) {
      if (!await host.running(pid, data(profile))) return;
      await delay(200);
    }

    throw new Error('Stage is still running; close it manually');
  }

  async function acquire(profile: P) {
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

  async function exclusive<T>(profile: P, work: () => Promise<T>): Promise<T> {
    const release = await acquire(profile);
    try {
      return await work();
    } finally {
      await release();
    }
  }

  async function openUnlocked<K extends P>(
    profile: K,
    workspace: string,
    options: StageOpenOptions = {},
  ): Promise<StageHandle<K>> {
    const profileConfig = requireProfile(profile);
    const folder = await realpath(workspace);
    const workspaceStats = await stat(folder);
    if (!workspaceStats.isDirectory() && !(workspaceStats.isFile() && folder.endsWith('.code-workspace'))) {
      throw new Error('Expected a workspace directory or .code-workspace file');
    }

    if (await current(profile)) {
      throw new Error('Close the existing stage first');
    }

    const port = portSchema.parse(options.port ?? profileConfig.defaultPort);
    const cdpUrl = `http://127.0.0.1:${port}`;
    const home = directory(profile);
    const extensionsDir = join(home, 'extensions');
    const userDir = join(data(profile), 'User');
    await mkdir(userDir, { recursive: true });
    await mkdir(extensionsDir, { recursive: true });

    const mergedSettings = {
      ...defaultStageSettings,
      ...(config.settings ?? {}),
      ...(profileConfig.settings ?? {}),
    };
    await configureSettings(join(userDir, 'settings.json'), mergedSettings);

    const proposed = profileConfig.proposedApiExtensions ?? [];
    await publishJson(
      join(data(profile), 'argv.json'),
      proposed.length ? { 'enable-proposed-api': [...proposed] } : {},
    );

    const args = [`--user-data-dir=${data(profile)}`, `--extensions-dir=${extensionsDir}`];
    const receipt = join(home, 'vsix.json');
    if (options.vsix) {
      const vsixPath = resolve(options.vsix);
      const sha = await hashVsix(vsixPath);
      await host.install(profile, args, vsixPath);
      await publishJson(receipt, sha);
    }

    const vsixSha256 = (await readOptionalJson(receipt) as string | undefined) ?? null;
    const { vscodeVersion, extensions, bundledExtensions } = await host.inspect(extensionsDir);

    const pid = await host.launch([
      ...args,
      '--new-window',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-updates',
      '--sync', 'off',
      '--remote-debugging-address=127.0.0.1',
      `--remote-debugging-port=${port}`,
      ...proposed.map(id => `--enable-proposed-api=${id}`),
      folder,
    ], port);

    try {
      const deadline = performance.now() + 45_000;
      while (performance.now() < deadline) {
        if (!await host.running(pid, data(profile))) {
          throw new Error('VS Code exited during startup');
        }

        const browserPath = await host.endpoint(cdpUrl);
        if (browserPath) {
          const handle = StageHandleSchema.parse({
            profile,
            workspace: folder,
            cdpUrl,
            pid,
            browserPath,
            vsixSha256,
            vscodeVersion,
            extensions,
            ...(bundledExtensions !== undefined ? { bundledExtensions } : {}),
          }) as StageHandle<K>;
          await host.warm(handle);
          await publishJson(handlePath(profile), handle);
          return handle;
        }

        await delay(250);
      }

      throw new Error('Timed out warming VS Code');
    } catch (error) {
      await stop(profile, pid);
      throw error;
    }
  }

  return {
    profiles: profileNames,
    open: (profile, workspace, options) => exclusive(profile, () => openUnlocked(profile, workspace, options)),
    async status(profile) {
      const handle = await current(profile);
      if (handle && await host.endpoint(handle.cdpUrl) !== handle.browserPath) {
        throw new Error(`Lost ${profile} stage endpoint`);
      }

      return handle;
    },
    close: profile => exclusive(profile, async () => {
      const handle = await current(profile);
      if (handle) await stop(profile, handle.pid);
      await rm(handlePath(profile), { force: true });
    }),
    async attach(cdpUrl) {
      const url = loopbackEndpointSchema.parse(cdpUrl);
      for (const profile of profileNames) {
        const handle = await current(profile);
        if (handle?.cdpUrl !== url) continue;

        const release = await acquire(profile);
        try {
          const session = host.attach
            ? await host.attach(url, handle.browserPath)
            : await connectWorkbench(url, handle.browserPath);
          return { ...session, close: () => session.close().finally(release) };
        } catch (error) {
          await release();
          throw error;
        }
      }

      throw new Error('No matching open demo stage');
    },
  };
}

export function defaultMacStage(root?: string) {
  return createMacStage({
    ...(root !== undefined ? { root } : {}),
    profiles: {
      default: { defaultPort: 9322 },
    },
  });
}

export interface VsixIdentity {
  readonly name: string;
  readonly publisher: string;
}

export interface VscodeStageProfileConfig {
  readonly defaultPort: number;
  readonly proposedApiExtensions?: readonly string[] | undefined;
  readonly settings?: Readonly<Record<string, unknown>> | undefined;
  readonly vsix?: VsixIdentity | ((manifest: Record<string, unknown>, vsixPath: string) => void) | undefined;
  readonly buildScope?: string | undefined;
  readonly policy?: PresentationPolicy | undefined;
}

export interface VscodeStageDefinitionConfig<P extends string> {
  readonly storageRoot?: string | undefined;
  readonly appContentsPath?: string | undefined;
  readonly settings?: Readonly<Record<string, unknown>> | undefined;
  readonly profiles: Readonly<Record<P, VscodeStageProfileConfig>>;
}

export interface VscodeStageDefinition<P extends string = string> extends StageDefinition<P> {
  readonly kind: 'vscode';
  readonly appContentsPath: string;
  readonly settings?: Readonly<Record<string, unknown>> | undefined;
  readonly profiles: Readonly<Record<P, VscodeStageProfileConfig>>;
  validateVsix(profile: P, manifest: Record<string, unknown>, vsixPath?: string): void;
  create(options?: {
    configDir?: string | undefined;
    storageRoot?: string | undefined;
    host?: StageHost<P> | undefined;
  }): DemoStage<P>;
}

function expandStorageRoot(storageRoot: string | undefined, configDir: string | undefined): string | undefined {
  if (storageRoot === undefined) return undefined;
  if (storageRoot === '~') return homedir();
  if (storageRoot.startsWith('~/')) return join(homedir(), storageRoot.slice(2));
  return resolve(configDir ?? process.cwd(), storageRoot);
}

function compileVsixValidator(
  vsix: VscodeStageProfileConfig['vsix'],
): ((manifest: Record<string, unknown>, vsixPath: string) => void) | undefined {
  if (!vsix) return undefined;
  if (typeof vsix === 'function') return vsix;

  const schema = z.object({
    name: z.literal(vsix.name),
    publisher: z.literal(vsix.publisher),
  });
  return manifest => {
    schema.parse(manifest);
  };
}

export function defineVscodeStage<P extends string>(
  config: VscodeStageDefinitionConfig<P>,
): VscodeStageDefinition<P> {
  const appContentsPath = config.appContentsPath ?? defaultAppContents;
  const profileNames = Object.keys(config.profiles) as P[];
  if (!profileNames.length) {
    throw new Error('At least one stage profile must be configured');
  }

  const macProfiles = {} as Record<P, StageProfileConfig>;
  const validators = {} as Record<P, ((manifest: Record<string, unknown>, vsixPath: string) => void) | undefined>;
  for (const name of profileNames) {
    NameSchema.parse(name);
    const profileConfig = config.profiles[name];
    const validateVsix = compileVsixValidator(profileConfig.vsix);
    validators[name] = validateVsix;
    macProfiles[name] = {
      defaultPort: profileConfig.defaultPort,
      ...(profileConfig.proposedApiExtensions ? { proposedApiExtensions: profileConfig.proposedApiExtensions } : {}),
      ...(profileConfig.settings ? { settings: profileConfig.settings } : {}),
      ...(validateVsix ? { validateVsix } : {}),
    };
  }

  function create(options: {
    configDir?: string | undefined;
    storageRoot?: string | undefined;
    host?: StageHost<P> | undefined;
  } = {}): DemoStage<P> {
    const resolvedRoot = options.storageRoot !== undefined
      ? expandStorageRoot(options.storageRoot, undefined)
      : expandStorageRoot(config.storageRoot, options.configDir);

    return createMacStage<P>({
      ...(resolvedRoot !== undefined ? { root: resolvedRoot } : {}),
      appContentsPath,
      ...(config.settings ? { settings: config.settings } : {}),
      ...(options.host ? { host: options.host } : {}),
      profiles: macProfiles,
    });
  }

  return {
    kind: 'vscode',
    appContentsPath,
    settings: config.settings,
    profiles: config.profiles,
    validateVsix(profile, manifest, vsixPath = '') {
      if (!Object.hasOwn(config.profiles, profile)) {
        throw new Error(`Unknown stage profile: ${profile}`);
      }
      validators[profile]?.(manifest, vsixPath);
    },
    create,
    openProfile: (profile, workspace, options) => create({ configDir: options?.configDir }).open(profile, workspace, {
      ...(options?.port !== undefined ? { port: options.port } : {}),
      ...(options?.vsix !== undefined ? { vsix: options.vsix } : {}),
    }),
    statusProfile: (profile, options) => create({ configDir: options?.configDir }).status(profile),
    closeProfile: (profile, options) => create({ configDir: options?.configDir }).close(profile),
  };
}
