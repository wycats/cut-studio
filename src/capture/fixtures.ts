import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Page } from 'playwright-core';
import { z } from 'zod';
import { expect } from '../expect.ts';

export const NameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/);

export const domProbeSchema = z.strictObject({
  selector: z.string().trim().min(1).max(160),
  text: z.string().trim().min(1).max(160),
});

export type DomProbe = z.infer<typeof domProbeSchema>;

export const baseFixtureSchema = z.strictObject({
  checks: z.record(NameSchema, domProbeSchema).default({}),
});

export type BaseFixture = z.infer<typeof baseFixtureSchema>;

export interface FixtureSpec<F> {
  readonly schema: z.ZodType<F>;
  readonly requires?: readonly string[] | undefined;
}

export function resolveFixturePath(
  fixturesDir: string,
  nameOrPath: string,
  cwd = process.cwd(),
): string {
  if (nameOrPath.includes('/') || nameOrPath.includes('\\') || nameOrPath.endsWith('.json')) {
    return resolve(cwd, nameOrPath);
  }

  return join(fixturesDir, `${NameSchema.parse(nameOrPath)}.json`);
}

export async function loadFixture<F>(
  spec: FixtureSpec<F>,
  fixturesDir: string,
  nameOrPath: string | undefined,
  cwd = process.cwd(),
): Promise<{ readonly data: F; readonly path: string }> {
  if (!nameOrPath) {
    throw new Error(
      'Scene declares a fixture schema, but no fixture was configured. Set `fixture = "<name>"` in cut-studio.toml or pass `--fixture <name-or-path>`.',
    );
  }

  const path = resolveFixturePath(fixturesDir, nameOrPath, cwd);
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
  return {
    data: spec.schema.parse(raw),
    path,
  };
}

export async function assertDomProbes(
  page: Page,
  fixture: unknown,
  requires: readonly string[] | undefined,
): Promise<void> {
  if (!requires?.length) return;

  const checks = fixture && typeof fixture === 'object' && 'checks' in fixture
    ? (fixture as { checks?: Record<string, DomProbe> }).checks
    : undefined;

  for (const requirement of requires) {
    const probe = checks?.[requirement];
    expect(probe, `Missing preflight check in fixture: ${requirement}`);

    const locator = page.locator(probe.selector);
    await locator.waitFor();
    if ((await locator.innerText()).trim() !== probe.text) {
      throw new Error(`Failed preflight check: ${requirement}`);
    }
  }
}
