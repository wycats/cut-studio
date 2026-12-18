import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

const run = promisify(execFile);

export const InstalledExtensionSchema = z.strictObject({
  id: z.string().min(1),
  version: z.string().min(1),
});

export type InstalledExtension = z.infer<typeof InstalledExtensionSchema>;

const extensionEntrySchema = z.object({
  identifier: z.object({ id: z.string().min(1) }),
  version: z.string().min(1),
});

const packageVersionSchema = z.object({
  version: z.string().min(1),
});

async function readOptionalJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function readVsixPackageJson(vsixPath: string): Promise<Record<string, unknown>> {
  const { stdout } = await run('/usr/bin/unzip', ['-p', vsixPath, 'extension/package.json']);
  return z.record(z.string(), z.unknown()).parse(JSON.parse(stdout));
}

export async function hashVsix(vsixPath: string): Promise<string> {
  return createHash('sha256').update(await readFile(vsixPath)).digest('hex');
}

export async function readInstalledExtensions(extensionsDir: string): Promise<InstalledExtension[]> {
  const raw = await readOptionalJson(join(extensionsDir, 'extensions.json'));
  if (raw === undefined) return [];

  return z.array(extensionEntrySchema).parse(raw).map(item => ({
    id: item.identifier.id,
    version: item.version,
  }));
}

export async function readVsCodeVersion(appResourcesDir: string): Promise<string> {
  const raw = JSON.parse(await readFile(join(appResourcesDir, 'package.json'), 'utf8')) as unknown;
  return packageVersionSchema.parse(raw).version;
}

export async function readBundledExtensionVersion(
  appResourcesDir: string,
  extensionFolder: string,
): Promise<string | undefined> {
  const raw = await readOptionalJson(join(appResourcesDir, 'extensions', extensionFolder, 'package.json'));
  if (raw === undefined) return undefined;
  return packageVersionSchema.parse(raw).version;
}

export async function installVsix(
  appResourcesDir: string,
  stageArgs: readonly string[],
  vsixPath: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  await run(join(appResourcesDir, 'bin/code'), [...stageArgs, '--install-extension', vsixPath, '--force'], {
    env,
    timeout: 120_000,
  });
}
