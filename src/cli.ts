import { access, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportCut } from './exporter.ts';
import { openExportHost } from './playwright-host.ts';
import { openProject } from './project.ts';
import { NameSchema } from './schema.ts';
import { startStudio } from './studio-server.ts';

const root = fileURLToPath(new URL('../../../.local/demo-takes/', import.meta.url));
const [command, name = 'example', ...pins] = process.argv.slice(2);
if (command === 'export' && name !== 'example') {
  await access(join(root, 'cuts', `${NameSchema.parse(name)}.json`));
}

const store = await openProject(root, name, pins);

if (command === 'studio') {
  const parsedPort = Number(process.env.PORT);
  const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 4178;
  const server = await startStudio(store, port);
  console.log(`Cut Studio: ${server.origin}`);
} else if (command === 'export') {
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
} else {
  throw new Error('Expected studio or export');
}
