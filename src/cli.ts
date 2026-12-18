import { access, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { expect } from './expect.ts';
import { exportCut } from './exporter.ts';
import { openExportHost } from './playwright-host.ts';
import { openProject } from './project.ts';
import { record } from './recorder.ts';
import { NameSchema } from './schema.ts';
import { macStage, ProfileSchema } from './stage.ts';
import { startStudio } from './studio-server.ts';

const root = process.env.CUT_STUDIO_ROOT ?? fileURLToPath(new URL('../.local/demo-takes/', import.meta.url));
const [command, ...args] = process.argv.slice(2);

async function stageCommand([action, ...args]: string[]) {
  const stage = macStage();
  if (action === 'status' && !args.length) {
    for (const profile of ProfileSchema.options) {
      const handle = await stage.status(profile);
      console.log(`${profile}: ${handle ? `${handle.cdpUrl} (pid ${handle.pid})` : 'closed'}`);
    }
    return;
  }

  if (action === 'close' && args.length === 1) {
    await stage.close(ProfileSchema.parse(args[0]));
    return;
  }

  if (action !== 'open') throw new Error('Expected stage open, status or close');
  const { positionals, values } = parseArgs({
    args, allowPositionals: true, options: { vsix: { type: 'string' }, port: { type: 'string' } },
  });
  const [name, workspace] = positionals;
  if (!workspace || positionals.length !== 2) throw new Error('Expected profile and workspace');

  const profile = ProfileSchema.parse(name);
  console.log(`Opening isolated ${profile} VS Code window; startup may activate it.`);
  const handle = await stage.open(profile, workspace, {
    ...(values.vsix !== undefined ? { vsix: values.vsix } : {}),
    ...(values.port !== undefined ? { port: Number(values.port) } : {}),
  });
  console.log(`Stage ready: ${handle.cdpUrl}`);
}

if (command === 'stage') {
  await stageCommand(args);
} else if (command === 'record') {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: { cdp: { type: 'string' }, rehearse: { type: 'boolean' } },
  });
  const [scene] = positionals;
  expect(scene, 'Expected a scene path');
  if (positionals.length !== 1) throw new Error('Expected one scene path');

  const pin = await record(macStage(), root, scene, { ...values });
  console.log(`Recorded ${pin}`);
} else {
  await edit();
}

async function edit() {
  if (command !== 'studio' && command !== 'export') throw new Error('Expected stage, record, studio or export');
  const [name = 'example', ...pins] = args;
  if (command === 'export' && name !== 'example') {
    await access(join(root, 'cuts', `${NameSchema.parse(name)}.json`));
  }

  const store = await openProject(root, name, pins);
  if (command === 'studio') {
    const parsedPort = Number(process.env.PORT);
    const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 4178;
    const server = await startStudio(store, port);
    console.log(`Cut Studio: ${server.origin}`);
    return;
  }

  const directory = join(root, 'exports');
  await mkdir(directory, { recursive: true });

  const host = await openExportHost(store);
  try {
    const output = join(directory, `${name}.mp4`);
    const { cut, takes } = store.project;
    await exportCut(host, cut, takes, output);
    console.log(`Rendered ${output} and WebVTT sidecar`);
  } finally {
    await host.close();
  }
}
