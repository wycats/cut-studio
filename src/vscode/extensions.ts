import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

export const InstalledExtensionSchema = z.strictObject({
  id: z.string().min(1),
  version: z.string().min(1),
});

export type InstalledExtension = z.infer<typeof InstalledExtensionSchema>;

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

export async function readBundledExtensionVersion(
  appResourcesDir: string,
  extensionFolder: string,
): Promise<string | undefined> {
  const raw = await readOptionalJson(join(appResourcesDir, 'extensions', extensionFolder, 'package.json'));
  if (raw === undefined) return undefined;
  return packageVersionSchema.parse(raw).version;
}
