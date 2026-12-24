import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { SceneDefinition, SceneRuntimeContext } from '../node/config.ts';
import type { DemoStage, StageHandle, VscodeStageDefinition } from '../vscode/stage.ts';
import { connectWorkbench } from '../vscode/workbench.ts';
import {
  IpcClient,
  PROTOCOL_VERSION,
  createIpcRecordSink,
  withIpcRecordSink,
  type StageHandleConfig,
} from './ipc-client.ts';

function readSdkVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function createLockFreeStageFacade(cfg: StageHandleConfig): VscodeStageDefinition<string> {
  const handle: StageHandle<string> = {
    profile: cfg.profile,
    workspace: cfg.workspace,
    pid: 1,
    cdpUrl: cfg.cdpUrl,
    browserPath: cfg.browserPath,
    vsixSha256: cfg.vsixSha256,
    vscodeVersion: cfg.vscodeVersion,
    extensions: cfg.extensions,
    ...(cfg.bundledExtensions !== undefined ? { bundledExtensions: cfg.bundledExtensions } : {}),
  };

  const demoStage: DemoStage<string> = {
    profiles: [cfg.profile],
    async open() {
      throw new Error('Stage lifecycle is owned by the native cut-studio supervisor.');
    },
    async status<K extends string>(profile: K) {
      return (profile === cfg.profile ? handle : undefined) as StageHandle<K> | undefined;
    },
    async close() {
      throw new Error('Stage lifecycle is owned by the native cut-studio supervisor.');
    },
    async attach(cdpUrl: string) {
      if (cdpUrl !== cfg.cdpUrl) {
        throw new Error(`Wrong stage endpoint (expected ${cfg.cdpUrl}, got ${cdpUrl})`);
      }
      // Rust supervisor already owns `<storageRoot>/<profile>/.busy`; attach lock-free.
      return connectWorkbench(cfg.cdpUrl, cfg.browserPath);
    },
  };

  const profilePort = Number(cfg.cdpUrl.split(':').at(-1) ?? 9322);
  return {
    kind: 'vscode',
    appContentsPath: cfg.appContentsPath,
    settings: cfg.settings,
    profiles: {
      [cfg.profile]: {
        defaultPort: profilePort,
        buildScope: cfg.buildScope,
        settings: cfg.settings,
      },
    },
    validateVsix() {},
    create: () => demoStage,
    openProfile: async () => {
      throw new Error('Stage lifecycle is owned by the native cut-studio supervisor.');
    },
    statusProfile: async profile => (profile === cfg.profile ? { cdpUrl: handle.cdpUrl, pid: handle.pid } : undefined),
    closeProfile: async () => {
      throw new Error('Stage lifecycle is owned by the native cut-studio supervisor.');
    },
  };
}

function isSceneDefinition(value: unknown): value is SceneDefinition<any, any> {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof (value as { execute?: unknown }).execute === 'function',
  );
}

export async function runIpcWorker(ipcPath: string): Promise<void> {
  const client = await IpcClient.connect(ipcPath);
  try {
    await client.sendHello({
      protocolVersion: PROTOCOL_VERSION,
      sdkVersion: readSdkVersion(),
      runtime: 'node',
    });

    const cliHello = await client.readHello();
    if (cliHello.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(
        `Incompatible CLI protocolVersion ${cliHello.protocolVersion} (expected ${PROTOCOL_VERSION})`,
      );
    }

    const config = await client.readConfig();
    const mod = (await import(pathToFileURL(config.modulePath).href)) as { default?: unknown };
    if (!isSceneDefinition(mod.default)) {
      throw new Error(
        `Scene module ${config.modulePath} must export a default scene definition (web.scene, web.snapshot, vscode.scene, or vscode.snapshot).`,
      );
    }

    const scene = mod.default;
    const runtime: SceneRuntimeContext = {
      sceneId: config.sceneId,
      root: config.root,
      fixturesDir: config.fixturesDir,
      rehearse: config.rehearse,
      ...(config.cdp !== undefined ? { cdp: config.cdp } : {}),
      ...(config.fixtureOverride !== undefined
        ? { fixtureOverride: config.fixtureOverride }
        : config.fixtureDefault !== undefined
          ? { fixtureOverride: config.fixtureDefault }
          : {}),
      ...(config.stageHandle ? { stage: createLockFreeStageFacade(config.stageHandle) } : {}),
    };

    const sink = createIpcRecordSink(client, config.rehearse);
    await withIpcRecordSink(sink, () => scene.execute(runtime));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await client.sendAbort(message);
    throw error;
  } finally {
    client.close();
  }
}

function isWorkerEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

const ipcPath = process.env.CUT_STUDIO_IPC;
if (ipcPath && isWorkerEntrypoint()) {
  runIpcWorker(ipcPath).catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
