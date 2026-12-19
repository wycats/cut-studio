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
  listTakesInRoot,
  openExportHost,
  openProject,
  startStudio,
} from './node/index.ts';
import { createMacStage } from './vscode/index.ts';

const usage = `Usage:
  cut-studio studio [name] [pins...] [--root <dir>] [--port <port>]
  cut-studio export [name] [pins...] [--root <dir>] [--out <file.mp4>]
  cut-studio validate [name] [--root <dir>]
  cut-studio takes [--root <dir>] [--sample]
  cut-studio vscode stage open <workspace> [--profile <name>] [--vsix <path>] [--port <port>]
  cut-studio vscode stage status [--profile <name>]
  cut-studio vscode stage close [--profile <name>]`;

function resolveRoot(flag: string | undefined): string {
  return resolve(flag ?? process.env.CUT_STUDIO_ROOT ?? process.cwd());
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

  console.log(`Opening isolated ${profile} VS Code stage; startup may activate the window.`);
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

  if (command === 'vscode') {
    const [sub, ...rest] = args;
    if (sub !== 'stage') {
      throw new Error('Expected: cut-studio vscode stage <open|status|close>');
    }
    await runVscodeStage(rest);
    return;
  }

  if (command === 'takes') {
    const { values } = parseArgs({
      args,
      options: {
        root: { type: 'string' },
        sample: { type: 'boolean' },
      },
    });
    const takes = await listTakesInRoot(resolveRoot(values.root), values.sample ?? false);
    for (const take of takes) {
      const badges = take.badges.map(badge => `[${badge.label}]`).join(' ');
      console.log(`${take.pin}\t${take.durationMs}ms\t${take.media}${badges ? `\t${badges}` : ''}`);
    }
    return;
  }

  if (command === 'validate') {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: { root: { type: 'string' } },
    });
    const [name = 'example'] = positionals;
    const root = resolveRoot(values.root);
    if (name !== 'example') {
      await access(join(root, 'cuts', `${NameSchema.parse(name)}.json`));
    }

    const store = await openProject(root, name);
    const composition = compose(store.project.cut, store.project.takes);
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
      },
    });
    const [name = 'example', ...pins] = positionals;
    const root = resolveRoot(values.root);
    const store = await openProject(root, name, pins);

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
      },
    });
    const [name = 'example', ...pins] = positionals;
    const root = resolveRoot(values.root);
    if (name !== 'example' && !pins.length) {
      await access(join(root, 'cuts', `${NameSchema.parse(name)}.json`));
    }

    const store = await openProject(root, name, pins);
    const output = values.out ? resolve(values.out) : join(root, 'exports', `${name}.mp4`);
    await mkdir(dirname(output), { recursive: true });

    const host = await openExportHost(store);
    try {
      const { cut, takes } = store.project;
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
  await runCli(process.argv.slice(2));
}
