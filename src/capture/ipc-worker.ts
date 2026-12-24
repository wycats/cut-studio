import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { StageHandle, StageHandleContext } from '../vscode/stage.ts';
import { connectWorkbench } from '../vscode/workbench.ts';
import {
  IpcClient,
  PROTOCOL_VERSION,
  createIpcRecordSink,
  withIpcRecordSink,
  type StageHandleConfig,
} from './ipc-client.ts';
import type { SceneDefinition, SceneRuntimeContext } from './scene-types.ts';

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

function createLockFreeStageContext(cfg: StageHandleConfig): StageHandleContext<string> {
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

  return {
    kind: 'vscode',
    handle,
    appContentsPath: cfg.appContentsPath,
    buildScope: cfg.buildScope,
    settings: cfg.settings,
    async attach() {
      // Rust supervisor already owns `<storageRoot>/<profile>/.busy`; attach lock-free.
      return connectWorkbench(cfg.cdpUrl, cfg.browserPath);
    },
  };
}

function isSceneDefinition(value: unknown): value is SceneDefinition<any> {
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
      ...(config.profile !== undefined ? { profile: config.profile } : {}),
      ...(config.cdp !== undefined ? { cdp: config.cdp } : {}),
      ...(config.fixtureOverride !== undefined
        ? { fixtureOverride: config.fixtureOverride }
        : config.fixtureDefault !== undefined
          ? { fixtureOverride: config.fixtureDefault }
          : {}),
      ...(config.stageHandle ? { stage: createLockFreeStageContext(config.stageHandle) } : {}),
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
