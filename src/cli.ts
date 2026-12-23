#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { access, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { NameSchema, compose } from './core/index.ts';
import { expect } from './expect.ts';
import {
  exportCut,
  initCut,
  listTakesInRoot,
  loadProjectConfig,
  openExportHost,
  openProject,
  resolveProjectPaths,
  runScene,
  startStudio,
  type LoadedProjectConfig,
} from './node/index.ts';
import { createMacStage } from './vscode/index.ts';

const usage = `Usage:
  cut-studio record <scene> [--cdp <url>] [--rehearse] [--fixture <name-or-path>] [--root <dir>] [--config <path>]
  cut-studio scenes [--config <path>]
  cut-studio cut init [cut] [pins...] [--force] [--root <dir>] [--config <path>]
  cut-studio stage open <profile> <workspace> [--vsix <path>] [--port <port>] [--config <path>]
  cut-studio stage status [profile] [--config <path>]
  cut-studio stage close <profile> [--config <path>]
  cut-studio studio [cut] [pins...] [--root <dir>] [--port <port>] [--config <path>]
  cut-studio export [cut] [pins...] [--root <dir>] [--out <file.mp4>] [--config <path>]
  cut-studio validate [cut] [--root <dir>] [--config <path>]
  cut-studio takes [--root <dir>] [--sample] [--config <path>]
  cut-studio vscode stage <open|status|close> ...   (zero-config fallback)`;

function parseCutAndPins(positionals: string[]): { cut: string | undefined; pins: string[] } {
  if (!positionals.length) return { cut: undefined, pins: [] };
  if (positionals[0]!.includes('@')) {
    return { cut: undefined, pins: positionals };
  }
  const [cut, ...pins] = positionals;
  return { cut, pins };
}

async function assertSavedCutExists(root: string, name: string): Promise<void> {
  const cutName = NameSchema.parse(name);
  const cutPath = join(root, 'cuts', `${cutName}.json`);
  try {
    await access(cutPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const realTakes = await listTakesInRoot(root, false);
    if (cutName === 'example' && realTakes.length === 0) {
      return;
    }

    const initHint = cutName === 'default'
      ? 'cut-studio cut init'
      : `cut-studio cut init ${cutName}`;
    throw new Error(
      `Cut "${cutName}" not found at ${cutPath}. Initialize it with "${initHint}" or open "cut-studio studio" and save.`,
    );
  }
}

function requireConfig(loaded: LoadedProjectConfig, command: string) {
  if (!loaded.config) {
    throw new Error(
      `No cut-studio.config.ts found for "${command}". Create a cut-studio.config.ts or pass --config <path>.`,
    );
  }
  return loaded.config;
}

async function runConfiguredStage(args: string[]) {
  const [action, ...rest] = args;
  const { positionals, values } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      vsix: { type: 'string' },
      port: { type: 'string' },
      config: { type: 'string' },
    },
  });

  const loaded = await loadProjectConfig({ config: values.config });
  const config = requireConfig(loaded, `stage ${action ?? ''}`.trim());
  const stage = config.stage;
  if (!stage) {
    throw new Error(
      'No stage is configured in cut-studio.config.ts. Define stage with defineVscodeStage(...) or use "cut-studio vscode stage" for ad hoc stages.',
    );
  }

  const profileNames = Object.keys(stage.profiles);
  function assertProfile(name: string): string {
    if (!Object.hasOwn(stage!.profiles, name)) {
      throw new Error(`Unknown stage profile "${name}" (configured: ${profileNames.join(', ')})`);
    }
    return name;
  }

  if (action === 'status') {
    if (positionals.length > 1) {
      throw new Error('Expected: cut-studio stage status [profile]');
    }

    if (positionals[0]) {
      const profile = assertProfile(positionals[0]);
      const handle = await stage.statusProfile(profile, { configDir: loaded.configDir });
      console.log(`${profile}: ${handle ? `${handle.cdpUrl} (pid ${handle.pid})` : 'closed'}`);
      return;
    }

    const failures: string[] = [];
    for (const profile of profileNames) {
      try {
        const handle = await stage.statusProfile(profile, { configDir: loaded.configDir });
        console.log(`${profile}: ${handle ? `${handle.cdpUrl} (pid ${handle.pid})` : 'closed'}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.log(`${profile}: error (${message})`);
        failures.push(`${profile}: ${message}`);
      }
    }

    if (failures.length) {
      throw new Error(`Stage status check failed (${failures.join('; ')})`);
    }
    return;
  }

  if (action === 'close') {
    if (positionals.length !== 1 || !positionals[0]) {
      throw new Error('Expected: cut-studio stage close <profile>');
    }
    const profile = assertProfile(positionals[0]);
    await stage.closeProfile(profile, { configDir: loaded.configDir });
    console.log(`${profile}: closed`);
    return;
  }

  if (action === 'open') {
    const [profileArg, workspace] = positionals;
    if (!profileArg || !workspace || positionals.length !== 2) {
      throw new Error('Expected: cut-studio stage open <profile> <workspace>');
    }
    const profile = assertProfile(profileArg);
    console.log(`Opening isolated ${profile} VS Code stage; startup may activate it.`);
    const handle = await stage.openProfile(profile, workspace, {
      configDir: loaded.configDir,
      ...(values.vsix !== undefined ? { vsix: values.vsix } : {}),
      ...(values.port !== undefined ? { port: Number(values.port) } : {}),
    });
    console.log(`Stage ready: ${handle.cdpUrl}`);
    return;
  }

  throw new Error('Expected: cut-studio stage <open|status|close>');
}

async function runVscodeStage(args: string[]) {
  const [action, ...rest] = args;
  const { positionals, values } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      profile: { type: 'string' },
      vsix: { type: 'string' },
      port: { type: 'string' },
      'stage-root': { type: 'string' },
    },
  });

  const profile = NameSchema.parse(values.profile ?? 'default');
  const stage = createMacStage({
    ...(values['stage-root'] ? { root: resolve(values['stage-root']) } : {}),
    profiles: {
      [profile]: { defaultPort: values.port ? Number(values.port) : 9322 },
    },
  });

  if (action === 'status') {
    const handle = await stage.status(profile);
    console.log(`${profile}: ${handle ? `${handle.cdpUrl} (pid ${handle.pid})` : 'closed'}`);
    return;
  }

  if (action === 'close') {
    await stage.close(profile);
    console.log(`${profile}: closed`);
    return;
  }

  if (action !== 'open') {
    throw new Error('Expected: cut-studio vscode stage <open|status|close>');
  }

  const [workspace] = positionals;
  expect(workspace, 'Expected a workspace directory');
  if (positionals.length !== 1) {
    throw new Error('Expected one workspace directory');
  }

  console.log(`Opening isolated ${profile} VS Code stage; startup may activate it.`);
  const handle = await stage.open(profile, workspace, {
    ...(values.vsix !== undefined ? { vsix: values.vsix } : {}),
    ...(values.port !== undefined ? { port: Number(values.port) } : {}),
  });
  console.log(`Stage ready: ${handle.cdpUrl}`);
}

export async function runCli(argv: string[]) {
  const [command, ...args] = argv;
  if (!command || command === '--help' || command === '-h') {
    console.log(usage);
    return;
  }

  if (command === 'stage') {
    await runConfiguredStage(args);
    return;
  }

  if (command === 'vscode') {
    const [sub, ...rest] = args;
    if (sub !== 'stage') {
      throw new Error('Expected: cut-studio vscode stage <open|status|close>');
    }
    await runVscodeStage(rest);
    return;
  }

  if (command === 'scenes') {
    const { values } = parseArgs({
      args,
      options: { config: { type: 'string' } },
    });
    const loaded = await loadProjectConfig({ config: values.config });
    const config = requireConfig(loaded, 'scenes');
    const scenes = config.scenes ?? {};
    for (const [id, scene] of Object.entries(scenes)) {
      const target = scene.profile ? `${scene.kind}:${scene.profile}` : scene.kind;
      const extras = [
        ...(scene.fixtureName ? [`fixture:${scene.fixtureName}`] : []),
        ...(scene.supportsRehearse ? ['rehearse'] : []),
      ];
      console.log(`${id}\t${target}${extras.length ? `\t${extras.join(' ')}` : ''}`);
    }
    return;
  }

  if (command === 'record') {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        cdp: { type: 'string' },
        rehearse: { type: 'boolean' },
        fixture: { type: 'string' },
        root: { type: 'string' },
        config: { type: 'string' },
      },
    });
    const [sceneId] = positionals;
    expect(sceneId, 'Expected a scene ID');
    if (positionals.length !== 1) {
      throw new Error('Expected one scene ID');
    }

    const loaded = await loadProjectConfig({ config: values.config });
    const config = requireConfig(loaded, 'record');
    const pin = await runScene(config, sceneId, {
      configDir: loaded.configDir,
      root: values.root,
      cdp: values.cdp,
      rehearse: values.rehearse,
      fixture: values.fixture,
    });
    console.log(`Recorded ${pin}`);
    return;
  }

  if (command === 'takes') {
    const { values } = parseArgs({
      args,
      options: {
        root: { type: 'string' },
        sample: { type: 'boolean' },
        config: { type: 'string' },
      },
    });
    const loaded = await loadProjectConfig({ config: values.config });
    const { root } = resolveProjectPaths(loaded, { root: values.root });
    const takes = await listTakesInRoot(root, values.sample ?? false);
    for (const take of takes) {
      const badges = take.badges.map(badge => `[${badge.label}]`).join(' ');
      console.log(`${take.pin}\t${take.durationMs}ms\t${take.media}${badges ? `\t${badges}` : ''}`);
    }
    return;
  }

  if (command === 'cut') {
    const [action, ...rest] = args;
    if (action !== 'init') {
      throw new Error('Expected: cut-studio cut init [cut] [pins...] [--force] [--root <dir>] [--config <path>]');
    }

    const { positionals, values } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        force: { type: 'boolean' },
        root: { type: 'string' },
        config: { type: 'string' },
      },
    });
    const { cut: positionalCut, pins } = parseCutAndPins(positionals);
    const loaded = await loadProjectConfig({ config: values.config });
    const { root, defaultCut: name } = resolveProjectPaths(loaded, {
      root: values.root,
      cut: positionalCut,
    });
    const sceneOrder = Object.keys(loaded.config?.scenes ?? {});
    const result = await initCut(root, name, {
      pins,
      sceneOrder,
      force: values.force,
    });
    console.log(`Initialized cut "${name}" (${result.cut.clips.length} clip(s)) at ${result.path}`);
    return;
  }

  if (command === 'validate') {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        config: { type: 'string' },
      },
    });
    if (positionals.length > 1 || positionals[0]?.includes('@')) {
      throw new Error('Expected: cut-studio validate [cut] [--root <dir>] [--config <path>]');
    }

    const [positionalCut] = positionals;
    const loaded = await loadProjectConfig({ config: values.config });
    const { root, defaultCut: name } = resolveProjectPaths(loaded, {
      root: values.root,
      cut: positionalCut,
    });
    await assertSavedCutExists(root, name);

    const sceneOrder = Object.keys(loaded.config?.scenes ?? {});
    const store = await openProject(root, name, [], { sceneOrder });
    const composition = compose(store.project.cut, store.project.takes);
    for (const diagnostic of composition.diagnostics) {
      console.warn(`Warning [${diagnostic.code}]: ${diagnostic.message}`);
    }
    const { width, height, frameCount, deviceScaleFactor } = composition.output;
    console.log(`Valid cut "${name}": ${composition.clips.length} clip(s), ${frameCount} frames (${composition.durationMs}ms) at ${width}x${height} (${deviceScaleFactor}x)`);
    return;
  }

  if (command === 'studio') {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        port: { type: 'string' },
        config: { type: 'string' },
      },
    });
    const { cut: positionalCut, pins } = parseCutAndPins(positionals);
    const loaded = await loadProjectConfig({ config: values.config });
    const { root, defaultCut: name } = resolveProjectPaths(loaded, {
      root: values.root,
      cut: positionalCut,
    });
    const sceneOrder = Object.keys(loaded.config?.scenes ?? {});
    const store = await openProject(root, name, pins, { sceneOrder });

    const parsedPort = Number(values.port ?? process.env.PORT);
    const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 4178;
    const server = await startStudio(store, port);
    console.log(`Cut Studio: ${server.origin}`);
    return;
  }

  if (command === 'export') {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        out: { type: 'string' },
        config: { type: 'string' },
      },
    });
    const { cut: positionalCut, pins } = parseCutAndPins(positionals);
    const loaded = await loadProjectConfig({ config: values.config });
    const { root, defaultCut: name } = resolveProjectPaths(loaded, {
      root: values.root,
      cut: positionalCut,
    });
    if (!pins.length) {
      await assertSavedCutExists(root, name);
    }

    const sceneOrder = Object.keys(loaded.config?.scenes ?? {});
    const store = await openProject(root, name, pins, { sceneOrder });
    const output = values.out ? resolve(values.out) : join(root, 'exports', `${name}.mp4`);
    await mkdir(dirname(output), { recursive: true });

    const host = await openExportHost(store);
    try {
      const { cut, takes } = store.project;
      const composition = compose(cut, takes);
      for (const diagnostic of composition.diagnostics) {
        console.warn(`Warning [${diagnostic.code}]: ${diagnostic.message}`);
      }
      await exportCut(host, cut, takes, output);
      console.log(`Rendered ${output} and WebVTT sidecar`);
    } finally {
      await host.close();
    }
    return;
  }

  throw new Error(`Unknown command: ${command}\n\n${usage}`);
}

function isCliEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isCliEntrypoint()) {
  try {
    await runCli(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
