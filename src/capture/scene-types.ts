import type { RecordTransport } from './ipc-client.ts';

export interface ProducerConfig {
  readonly name: string;
  readonly version?: string | undefined;
}

export interface SceneRuntimeContext {
  readonly sceneId: string;
  readonly configDir?: string | undefined;
  readonly root: string;
  readonly fixturesDir: string;
  readonly profile?: string | undefined;
  readonly producer?: ProducerConfig | undefined;
  readonly stage?: unknown;
  readonly cdp?: string | undefined;
  readonly rehearse: boolean;
  readonly fixtureOverride?: string | undefined;
  readonly transport?: RecordTransport | undefined;
}

export interface SceneDefinition<
  O extends object = Record<string, never>,
> {
  readonly kind: string;
  execute(runtime: SceneRuntimeContext, overrides?: O): Promise<string>;
}
