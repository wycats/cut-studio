import { access } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { NameSchema, type PresentationPolicy } from '../core/index.ts';

export const configFilenames = [
  'cut-studio.config.ts',
  'cut-studio.config.mts',
  'cut-studio.config.mjs',
  'cut-studio.config.js',
] as const;

export interface ProducerConfig {
  readonly name: string;
  readonly version?: string | undefined;
}

export interface StageProfileSummary {
  readonly defaultPort: number;
  readonly buildScope?: string | undefined;
  readonly policy?: PresentationPolicy | undefined;
}

export interface StageHandleSummary {
  readonly cdpUrl: string;
  readonly pid: number;
}

export interface StageDefinition<P extends string = string> {
  readonly kind: string;
  readonly profiles: Readonly<Record<P, StageProfileSummary>>;
  openProfile(
    profile: P,
    workspace: string,
    options?: { configDir?: string | undefined; port?: number | undefined; vsix?: string | undefined },
  ): Promise<StageHandleSummary>;
  statusProfile(
    profile: P,
    options?: { configDir?: string | undefined },
  ): Promise<StageHandleSummary | undefined>;
  closeProfile(
    profile: P,
    options?: { configDir?: string | undefined },
  ): Promise<void>;
}

export interface SceneRuntimeContext {
  readonly sceneId: string;
  readonly configDir?: string | undefined;
  readonly root: string;
  readonly fixturesDir: string;
  readonly producer?: ProducerConfig | undefined;
  readonly stage?: StageDefinition<any> | undefined;
  readonly cdp?: string | undefined;
  readonly rehearse: boolean;
  readonly fixtureOverride?: string | undefined;
}

export interface SceneDefinition<
  out P extends string = never,
  O extends object = Record<string, never>,
> {
  readonly kind: string;
  readonly profile?: P | undefined;
  readonly supportsRehearse?: boolean | undefined;
  readonly fixtureName?: string | undefined;
  readonly policy?: PresentationPolicy | undefined;
  execute(runtime: SceneRuntimeContext, overrides?: O): Promise<string>;
}

export interface ProjectConfig<
  P extends string = never,
  S extends Record<string, SceneDefinition<NoInfer<P>, any>> = Record<string, SceneDefinition<NoInfer<P>, any>>,
> {
  readonly root?: string | undefined;
  readonly defaultCut?: string | undefined;
  readonly fixturesDir?: string | undefined;
  readonly producer?: ProducerConfig | undefined;
  readonly stage?: StageDefinition<P> | undefined;
  readonly scenes?: S | undefined;
}

export function defineConfig<
  P extends string = never,
  S extends Record<string, SceneDefinition<NoInfer<P>, any>> = Record<string, SceneDefinition<NoInfer<P>, any>>,
>(config: ProjectConfig<P, S>): ProjectConfig<P, S> {
  return config;
}

export type AnyProjectConfig = ProjectConfig<any, Record<string, SceneDefinition<any, any>>>;

export interface LoadedProjectConfig {
  readonly config: AnyProjectConfig | undefined;
  readonly configPath: string | undefined;
  readonly configDir: string | undefined;
}

export interface ResolvedProjectPaths {
  readonly root: string;
  readonly fixturesDir: string;
  readonly defaultCut: string;
  readonly configPath: string | undefined;
  readonly configDir: string | undefined;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function findConfigFile(startDir = process.cwd()): Promise<string | undefined> {
  let directory = resolve(startDir);

  while (true) {
    const matches: string[] = [];
    for (const filename of configFilenames) {
      const candidate = join(directory, filename);
      if (await exists(candidate)) {
        matches.push(candidate);
      }
    }

    if (matches.length > 1) {
      throw new Error(
        `Multiple cut-studio config files found in ${directory}: ${matches.join(', ')}. Keep only one.`,
      );
    }

    if (matches[0]) {
      return matches[0];
    }

    if (await exists(join(directory, '.git'))) {
      return undefined;
    }

    const parent = dirname(directory);
    if (parent === directory) {
      return undefined;
    }

    directory = parent;
  }
}

export function validateProjectConfig(config: AnyProjectConfig): void {
  if (config.defaultCut !== undefined) {
    NameSchema.parse(config.defaultCut);
  }

  if (!config.scenes) return;

  for (const [sceneId, scene] of Object.entries(config.scenes)) {
    NameSchema.parse(sceneId);

    if (scene.profile !== undefined) {
      if (!config.stage) {
        throw new Error(`Scene "${sceneId}" targets stage profile "${scene.profile}", but no stage is configured.`);
      }

      if (!Object.hasOwn(config.stage.profiles, scene.profile)) {
        const known = Object.keys(config.stage.profiles).join(', ');
        throw new Error(
          `Scene "${sceneId}" targets unknown stage profile "${scene.profile}" (configured: ${known}).`,
        );
      }

      const profileConfig = config.stage.profiles[scene.profile];
      if (profileConfig?.policy && scene.policy) {
        throw new Error(
          `Scene "${sceneId}" cannot declare policy because stage profile "${scene.profile}" already defines a mandatory policy.`,
        );
      }
    }
  }
}

export async function loadProjectConfig(
  options: { config?: string | undefined; cwd?: string | undefined } = {},
): Promise<LoadedProjectConfig> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const explicit = options.config ?? process.env.CUT_STUDIO_CONFIG;

  let configPath: string | undefined;
  if (explicit) {
    configPath = resolve(cwd, explicit);
    if (!await exists(configPath)) {
      throw new Error(`Config file not found: ${configPath}`);
    }
  } else {
    configPath = await findConfigFile(cwd);
  }

  if (!configPath) {
    return { config: undefined, configPath: undefined, configDir: undefined };
  }

  const mod = await import(pathToFileURL(configPath).href) as { default?: unknown };
  if (!mod.default || typeof mod.default !== 'object' || Array.isArray(mod.default)) {
    throw new Error(`Config file ${configPath} must export a default configuration object.`);
  }

  const config = mod.default as AnyProjectConfig;
  validateProjectConfig(config);

  return {
    config,
    configPath,
    configDir: dirname(configPath),
  };
}

export function resolveProjectPaths(
  loaded: LoadedProjectConfig,
  overrides: {
    root?: string | undefined;
    cut?: string | undefined;
    cwd?: string | undefined;
  } = {},
): ResolvedProjectPaths {
  const cwd = resolve(overrides.cwd ?? process.cwd());
  const configDir = loaded.configDir;
  const config = loaded.config;

  const envRoot = process.env.CUT_STUDIO_ROOT;
  let root: string;
  if (overrides.root !== undefined) {
    root = resolve(cwd, overrides.root);
  } else if (envRoot) {
    root = resolve(cwd, envRoot);
  } else if (config?.root !== undefined) {
    root = resolve(configDir ?? cwd, config.root);
  } else {
    root = cwd;
  }

  const fixturesDir = config?.fixturesDir !== undefined
    ? resolve(configDir ?? cwd, config.fixturesDir)
    : join(root, 'fixtures');

  const defaultCut = overrides.cut
    ?? (process.env.CUT_STUDIO_CUT || undefined)
    ?? config?.defaultCut
    ?? 'example';

  return {
    root,
    fixturesDir,
    defaultCut,
    configPath: loaded.configPath,
    configDir,
  };
}

export interface RunSceneOptions<O extends object = Record<string, never>> {
  readonly configDir?: string | undefined;
  readonly root?: string | undefined;
  readonly fixturesDir?: string | undefined;
  readonly cdp?: string | undefined;
  readonly rehearse?: boolean | undefined;
  readonly fixture?: string | undefined;
  readonly overrides?: O | undefined;
}

export async function runScene<
  P extends string,
  S extends Record<string, SceneDefinition<NoInfer<P>, any>>,
  K extends keyof S & string,
>(
  config: ProjectConfig<P, S>,
  sceneId: K,
  options: RunSceneOptions<S[K] extends SceneDefinition<any, infer O> ? O : never> = {},
): Promise<string> {
  validateProjectConfig(config);

  const scenes = config.scenes;
  if (!scenes || !Object.hasOwn(scenes, sceneId)) {
    throw new Error(`Unknown scene: ${sceneId}`);
  }

  const scene = scenes[sceneId]!;
  const rehearse = options.rehearse ?? false;
  if (rehearse && !scene.supportsRehearse) {
    throw new Error(`Scene "${sceneId}" does not support --rehearse.`);
  }

  const paths = resolveProjectPaths(
    {
      config,
      configPath: undefined,
      configDir: options.configDir,
    },
    { root: options.root },
  );

  const fixturesDir = options.fixturesDir
    ? resolve(options.fixturesDir)
    : paths.fixturesDir;

  const runtime: SceneRuntimeContext = {
    sceneId,
    configDir: options.configDir,
    root: paths.root,
    fixturesDir,
    producer: config.producer,
    stage: config.stage,
    cdp: options.cdp,
    rehearse,
    fixtureOverride: options.fixture,
  };

  return scene.execute(runtime, options.overrides);
}
