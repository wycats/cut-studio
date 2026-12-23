import { cp, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { CaptureHost, Encoder } from '../src/capture/index.ts';
import {
  baseFixtureSchema,
  defineWebScene,
  resolveFixturePath,
} from '../src/capture/index.ts';
import { runCli } from '../src/cli.ts';
import {
  defineConfig,
  findConfigFile,
  loadProjectConfig,
  loadTakeFromRoot,
  openProject,
  resolveProjectPaths,
  runScene,
  sampleRoot,
  validateProjectConfig,
} from '../src/node/index.ts';
import {
  baseChatFixtureSchema,
  baseVscodeFixtureSchema,
  defineVscodeScene,
  defineVscodeStage,
  workbenchSmokeScene,
  type StageHost,
  type StageSession,
} from '../src/vscode/index.ts';

type TestProfile = 'marketplace' | 'internal';

class FakeStageHost implements StageHost<TestProfile> {
  alive = false;
  browserPath = '/devtools/browser/fake';
  vscodeVersion = '1.150.0';
  extensions: { id: string; version: string }[] = [];
  bundledExtensions: { id: string; version: string }[] = [];
  attachCount = 0;
  endpointFailure = false;

  async install() {}

  async launch() {
    this.alive = true;
    return 9001;
  }

  async running(pid: number) {
    return this.alive && pid === 9001;
  }

  async stop() {
    this.alive = false;
  }

  async endpoint() {
    return this.endpointFailure ? undefined : this.browserPath;
  }

  async warm() {}

  async attach(): Promise<StageSession> {
    this.attachCount++;
    return {
      page: {} as StageSession['page'],
      cdp: {} as StageSession['cdp'],
      async close() {},
    };
  }

  async inspect() {
    return {
      vscodeVersion: this.vscodeVersion,
      extensions: this.extensions,
      bundledExtensions: this.bundledExtensions,
    };
  }
}

function fakePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function fakeCaptureHost(): CaptureHost {
  let tick = 1000;
  return {
    now: () => tick,
    async start(frame) {
      await frame(fakePng(2560, 1440), 1000);
      tick = 1100;
      await frame(fakePng(2560, 1440), 1100);
    },
    async stop() {},
    async sample() {
      return { boxes: {}, scale: 2, width: 1280, height: 720 };
    },
  };
}

const fakeEncoder: Encoder = {
  async encode(_sequence, output) {
    await writeFile(output, 'mp4-bytes');
  },
};

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'cut-studio-config-'));
});

afterEach(async () => {
  delete process.env.CUT_STUDIO_CONFIG;
  delete process.env.CUT_STUDIO_ROOT;
  delete process.env.CUT_STUDIO_CUT;
  await rm(tempDir, { recursive: true, force: true });
});

describe('config discovery and path resolution', () => {
  it('walks upward to find cut-studio.config.ts and stops at .git (directory or worktree file)', async () => {
    const repo = join(tempDir, 'repo');
    const nested = join(repo, 'packages/app/src');
    await mkdir(nested, { recursive: true });
    await writeFile(join(repo, '.git'), 'gitdir: /somewhere/else\n');
    await writeFile(
      join(repo, 'cut-studio.config.mjs'),
      'export default { root: "./.takes", defaultCut: "launch" };\n',
    );

    const found = await findConfigFile(nested);
    expect(found).toBe(join(repo, 'cut-studio.config.mjs'));

    const loaded = await loadProjectConfig({ cwd: nested });
    expect(loaded.configPath).toBe(join(repo, 'cut-studio.config.mjs'));
    expect(loaded.configDir).toBe(repo);

    const paths = resolveProjectPaths(loaded, { cwd: nested });
    expect(paths.root).toBe(join(repo, '.takes'));
    expect(paths.fixturesDir).toBe(join(repo, '.takes', 'fixtures'));
    expect(paths.defaultCut).toBe('launch');
  });

  it('stops traversal at a .git boundary without picking up parent configs outside the repo', async () => {
    const outer = join(tempDir, 'outer');
    const repo = join(outer, 'child-repo');
    const nested = join(repo, 'sub');
    await mkdir(join(repo, '.git'), { recursive: true });
    await mkdir(nested, { recursive: true });
    await writeFile(join(outer, 'cut-studio.config.mjs'), 'export default { root: "./bad" };\n');

    expect(await findConfigFile(nested)).toBeUndefined();
    const loaded = await loadProjectConfig({ cwd: nested });
    expect(loaded.config).toBeUndefined();
  });

  it('fails on ambiguous sibling config files in the same directory', async () => {
    await writeFile(join(tempDir, 'cut-studio.config.ts'), 'export default {};\n');
    await writeFile(join(tempDir, 'cut-studio.config.mjs'), 'export default {};\n');

    await expect(findConfigFile(tempDir)).rejects.toThrow(/Multiple cut-studio config files/);
  });

  it('fails immediately when explicit --config or CUT_STUDIO_CONFIG is missing', async () => {
    await expect(
      loadProjectConfig({ config: './missing.config.ts', cwd: tempDir }),
    ).rejects.toThrow(/Config file not found/);

    process.env.CUT_STUDIO_CONFIG = join(tempDir, 'nope.ts');
    await expect(loadProjectConfig({ cwd: tempDir })).rejects.toThrow(/Config file not found/);
  });

  it('applies CLI > env > config > default precedence for root, fixturesDir, and cut name', () => {
    const configDir = join(tempDir, 'pkg');
    const loaded = {
      config: defineConfig({
        root: '../artifacts',
        fixturesDir: './custom-fixtures',
        defaultCut: 'release',
      }),
      configPath: join(configDir, 'cut-studio.config.ts'),
      configDir,
    };

    const fromConfig = resolveProjectPaths(loaded, { cwd: tempDir });
    expect(fromConfig.root).toBe(join(tempDir, 'artifacts'));
    expect(fromConfig.fixturesDir).toBe(join(configDir, 'custom-fixtures'));
    expect(fromConfig.defaultCut).toBe('release');

    process.env.CUT_STUDIO_ROOT = './env-root';
    process.env.CUT_STUDIO_CUT = 'env-cut';
    const fromEnv = resolveProjectPaths(loaded, { cwd: tempDir });
    expect(fromEnv.root).toBe(join(tempDir, 'env-root'));
    expect(fromEnv.defaultCut).toBe('env-cut');

    const fromCli = resolveProjectPaths(loaded, { cwd: tempDir, root: './cli-root', cut: 'cli-cut' });
    expect(fromCli.root).toBe(join(tempDir, 'cli-root'));
    expect(fromCli.defaultCut).toBe('cli-cut');
  });

  it('resolves bare fixture names under fixturesDir and path-like values relative to cwd', () => {
    const fixturesDir = join(tempDir, 'fixtures');
    expect(resolveFixturePath(fixturesDir, 'gateway', tempDir)).toBe(join(fixturesDir, 'gateway.json'));
    expect(resolveFixturePath(fixturesDir, './local.json', tempDir)).toBe(join(tempDir, 'local.json'));
    expect(resolveFixturePath(fixturesDir, 'nested/override.json', tempDir)).toBe(
      join(tempDir, 'nested/override.json'),
    );
  });
});

describe('config validation and compile-time profile typing', () => {
  it('rejects VS Code scenes targeting unknown profiles, missing stages, or conflicting profile policies', () => {
    const stage = defineVscodeStage({
      storageRoot: tempDir,
      profiles: {
        marketplace: { defaultPort: 9322 },
        internal: {
          defaultPort: 9323,
          policy: { disclosure: { text: 'Internal preview', tint: 'preview' } },
        },
      },
    });

    const conflicting = defineVscodeScene({
      profile: 'internal',
      policy: { disclosure: { text: 'Override attempt' } },
      async run() {},
    });

    expect(() => validateProjectConfig(defineConfig({
      stage,
      scenes: { conflict: conflicting },
    }))).toThrow(/already defines a mandatory policy/);

    // Orthogonal policy fields merge cleanly (profile sets disclosure; scene adds pacing: 'strict').
    const strictOnInternal = defineVscodeScene({
      profile: 'internal',
      policy: { pacing: 'strict' },
      async run() {},
    });

    expect(() => validateProjectConfig(defineConfig({
      stage,
      scenes: { strictOnInternal },
    }))).not.toThrow();

    const strictStage = defineVscodeStage({
      storageRoot: tempDir,
      profiles: {
        verified: {
          defaultPort: 9324,
          policy: { pacing: 'strict' },
        },
      },
    });

    expect(() => validateProjectConfig(defineConfig({
      stage: strictStage,
      scenes: {
        weakened: defineVscodeScene({
          profile: 'verified',
          policy: { pacing: 'advisory' },
          async run() {},
        }),
      },
    }))).toThrow(/already defines a mandatory policy/);

    const orphan = defineVscodeScene({
      profile: 'marketplace',
      async run() {},
    });

    // @ts-expect-error VS Code scene requires a configured stage with matching profile
    const withoutStage = defineConfig({ scenes: { orphan } });
    expect(() => validateProjectConfig(withoutStage)).toThrow(/no stage is configured/);

    const badProfile = defineVscodeScene({
      profile: 'canary',
      async run() {},
    });

    // @ts-expect-error 'canary' is not in stage profiles ('marketplace' | 'internal')
    const wrongProfile = defineConfig({ stage, scenes: { bad: badProfile } });
    expect(() => validateProjectConfig(wrongProfile)).toThrow(/unknown stage profile "canary"/);
  });

  it('infers ChatWorkbench for both chat: true and chat: { ... } options', () => {
    const withBool = defineVscodeScene({
      profile: 'marketplace',
      chat: true,
      async run({ chat }) {
        const count: Promise<number> = chat.responseCount();
        void count;
      },
    });

    const withOpts = defineVscodeScene({
      profile: 'marketplace',
      chat: { requireDefaultPermissions: false, modelLabel: false },
      async run({ chat }) {
        const count: Promise<number> = chat.responseCount();
        void count;
      },
    });

    expect(withBool.kind).toBe('vscode');
    expect(withOpts.kind).toBe('vscode');
  });
});

describe('defineVscodeStage and defineVscodeScene', () => {
  it('validates declarative { name, publisher } VSIX manifests via validateVsix', () => {
    const stage = defineVscodeStage({
      storageRoot: tempDir,
      profiles: {
        marketplace: {
          defaultPort: 9322,
          vsix: { name: 'vscode-vercel', publisher: 'vercel' },
        },
        internal: {
          defaultPort: 9323,
          vsix: { name: 'vscode-vercel', publisher: 'wycats' },
        },
      },
    });

    expect(() => stage.validateVsix('marketplace', { name: 'vscode-vercel', publisher: 'vercel' })).not.toThrow();
    expect(() => stage.validateVsix('internal', { name: 'vscode-vercel', publisher: 'wycats' })).not.toThrow();
    expect(() => stage.validateVsix('marketplace', { name: 'vscode-vercel', publisher: 'wycats' })).toThrow();
    expect(() => stage.validateVsix('internal', { name: 'other', publisher: 'wycats' })).toThrow();
  });

  it('runs a VS Code scene hermetically with profile policy, buildScope, fixtures, and rehearse metadata', async () => {
    const workspace = join(tempDir, 'workspace');
    const stageStorage = join(tempDir, 'stage-storage');
    const projectRoot = join(tempDir, 'takes-root');
    const fixturesDir = join(projectRoot, 'fixtures');
    await mkdir(workspace, { recursive: true });
    await mkdir(fixturesDir, { recursive: true });

    const vsix = join(tempDir, 'internal.vsix');
    await writeFile(vsix, 'fake-vsix-bytes');

    const host = new FakeStageHost();
    host.extensions = [{ id: 'github.copilot-chat', version: '0.31.2' }];

    const stageDef = defineVscodeStage({
      storageRoot: './stage-storage',
      profiles: {
        marketplace: { defaultPort: 9322 },
        internal: {
          defaultPort: 9323,
          buildScope: 'internal-preview',
          policy: {
            disclosure: {
              text: 'Internal preview · Not in Marketplace',
              tint: 'preview',
            },
          },
        },
      },
    });

    const openedStage = stageDef.create({ configDir: tempDir, host });
    await openedStage.open('internal', workspace, { vsix });

    await writeFile(join(fixturesDir, 'blob.json'), JSON.stringify({
      workspace,
      modelId: 'claude-sonnet-4',
      modelLabel: 'Claude Sonnet 4',
      store: 'demo-store',
    }));

    const blobScene = defineVscodeScene({
      profile: 'internal',
      requireVsix: true,
      chat: true,
      supportsRehearse: true,
      fixture: {
        name: 'blob',
        schema: baseChatFixtureSchema.extend({ store: z.string().min(1) }),
      },
      metadata: ({ fixture }) => ({ modelId: fixture.modelId, store: fixture.store }),
      async run({ recorder, rehearse }) {
        recorder.mark(rehearse ? 'declined' : 'verified');
      },
    });

    const config = defineConfig({
      root: './takes-root',
      producer: { name: 'vscode-vercel', version: '1.2.3' },
      stage: stageDef,
      scenes: {
        'blob-connect': blobScene,
        'workbench-smoke': workbenchSmokeScene({ profile: 'marketplace' }),
      },
    });

    const pin = await runScene(config, 'blob-connect', {
      configDir: tempDir,
      rehearse: true,
      overrides: {
        stageHost: host,
        host: fakeCaptureHost(),
        encoder: fakeEncoder,
      },
    });

    expect(pin).toMatch(/^blob-connect@/);
    expect(host.attachCount).toBe(1);

    const { take } = await loadTakeFromRoot(projectRoot, pin);
    expect(take.policy).toEqual({
      disclosure: {
        text: 'Internal preview · Not in Marketplace',
        tint: 'preview',
      },
    });
    expect(take.provenance.producer).toEqual({ name: 'vscode-vercel', version: '1.2.3' });
    expect(take.provenance.build?.scope).toBe('internal-preview');
    expect(take.provenance.build?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(take.provenance.metadata).toEqual({
      modelId: 'claude-sonnet-4',
      store: 'demo-store',
      vscode: {
        vscodeVersion: '1.150.0',
        copilotVersion: '0.31.2',
      },
      rehearse: true,
    });
    expect(take.events.some(e => e.kind === 'marker' && e.name === 'declined')).toBe(true);

    // Rejects --rehearse on scenes that don't support it
    await expect(runScene(config, 'workbench-smoke', {
      configDir: tempDir,
      rehearse: true,
    })).rejects.toThrow(/does not support --rehearse/);

    // Hermetically fails when Copilot is absent (bundledExtensions: [] blocks host fallback)
    const noCopilotHost = new FakeStageHost();
    const noCopilotStage = stageDef.create({ storageRoot: join(stageStorage, 'isolated'), host: noCopilotHost });
    await noCopilotStage.open('internal', workspace, { vsix });
    await expect(runScene(config, 'blob-connect', {
      configDir: tempDir,
      rehearse: true,
      overrides: {
        stage: noCopilotStage,
        host: fakeCaptureHost(),
        encoder: fakeEncoder,
      },
    })).rejects.toThrow(/Install Copilot/);

    // Rejects reserved metadata keys
    const reservedScene = defineVscodeScene({
      profile: 'internal',
      metadata: () => ({ vscode: 'clobber' }),
      async run() {},
    });
    const badMetaConfig = defineConfig({
      root: './takes-root',
      stage: stageDef,
      scenes: { bad: reservedScene },
    });
    await expect(runScene(badMetaConfig, 'bad', {
      configDir: tempDir,
      overrides: {
        stageHost: host,
        host: fakeCaptureHost(),
        encoder: fakeEncoder,
      },
    })).rejects.toThrow(/reserved key "vscode"/);

    // Rejects fixture workspace mismatch
    const otherDir = join(tempDir, 'other-workspace');
    await mkdir(otherDir, { recursive: true });
    await writeFile(join(fixturesDir, 'wrong.json'), JSON.stringify({ workspace: otherDir }));
    const mismatchScene = defineVscodeScene({
      profile: 'internal',
      fixture: { name: 'wrong', schema: baseVscodeFixtureSchema },
      async run() {},
    });
    await expect(runScene(defineConfig({
      root: './takes-root',
      stage: stageDef,
      scenes: { mismatch: mismatchScene },
    }), 'mismatch', {
      configDir: tempDir,
      overrides: {
        stageHost: host,
        host: fakeCaptureHost(),
        encoder: fakeEncoder,
      },
    })).rejects.toThrow(/Fixture workspace mismatch/);

    // Rejects missing VSIX when requireVsix is true
    const noVsixHost = new FakeStageHost();
    const noVsixStage = stageDef.create({ storageRoot: join(stageStorage, 'no-vsix'), host: noVsixHost });
    await noVsixStage.open('internal', workspace);
    const vsixScene = defineVscodeScene({
      profile: 'internal',
      requireVsix: true,
      async run() {},
    });
    await expect(runScene(defineConfig({
      root: './takes-root',
      stage: stageDef,
      scenes: { req: vsixScene },
    }), 'req', {
      configDir: tempDir,
      overrides: {
        stage: noVsixStage,
        host: fakeCaptureHost(),
        encoder: fakeEncoder,
      },
    })).rejects.toThrow(/requires a stage-installed VSIX/);

    // Sanity check realpath matches expected workspace
    const handle = await openedStage.status('internal');
    expect(handle?.workspace).toBe(await realpath(workspace));
  });
});

describe('CLI config subcommands', () => {
  it('lists configured scenes and reports zero-config errors cleanly', async () => {
    const configPath = join(tempDir, 'cut-studio.config.ts');
    await writeFile(configPath, `
      import { defineWebScene } from ${JSON.stringify(join(process.cwd(), 'src/capture/index.ts'))};
      import { defineConfig } from ${JSON.stringify(join(process.cwd(), 'src/node/index.ts'))};
      export default defineConfig({
        root: './takes-out',
        scenes: {
          demo: defineWebScene({
            supportsRehearse: true,
            async run() {},
          }),
        },
      });
    `);

    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => lines.push(args.join(' '));
    try {
      await runCli(['scenes', '--config', configPath]);
    } finally {
      console.log = origLog;
    }

    expect(lines).toEqual(['demo\tweb\trehearse']);

    const emptyDir = join(tempDir, 'empty');
    await mkdir(join(emptyDir, '.git'), { recursive: true });
    const prevCwd = process.cwd();
    process.chdir(emptyDir);
    try {
      await expect(runCli(['record', 'demo'])).rejects.toThrow(/No cut-studio\.config\.ts found/);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it('prints all profiles in stage status even when one profile fails, then exits non-zero', async () => {
    const configPath = join(tempDir, 'cut-studio.config.mjs');
    await writeFile(configPath, `
      export default {
        stage: {
          kind: 'vscode',
          profiles: {
            marketplace: { defaultPort: 9322 },
            internal: { defaultPort: 9323 },
          },
          async openProfile() { throw new Error('unused'); },
          async closeProfile() {},
          async statusProfile(profile) {
            if (profile === 'marketplace') throw new Error('Lost marketplace stage endpoint');
            return undefined;
          },
        },
      };
    `);

    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => lines.push(args.join(' '));
    try {
      await expect(runCli(['stage', 'status', '--config', configPath])).rejects.toThrow(
        /Stage status check failed/,
      );
    } finally {
      console.log = origLog;
    }

    expect(lines).toEqual([
      'marketplace: error (Lost marketplace stage endpoint)',
      'internal: closed',
    ]);
  });

  it('rejects malformed web scene fixtures before launching Chromium', async () => {
    const fixturesDir = join(tempDir, 'fixtures');
    await mkdir(fixturesDir, { recursive: true });
    await writeFile(join(fixturesDir, 'bad.json'), JSON.stringify({ checks: 'not-an-object' }));

    const config = defineConfig({
      root: tempDir,
      scenes: {
        bad: defineWebScene({
          fixture: { name: 'bad', schema: baseFixtureSchema },
          async run() {},
        }),
      },
    });

    await expect(runScene(config, 'bad', { configDir: tempDir })).rejects.toThrow();
    expect(await readFile(join(fixturesDir, 'bad.json'), 'utf8')).toContain('not-an-object');
  });

  it('prints realtime-override diagnostics as warnings from cut-studio validate', async () => {
    const store = await openProject(tempDir, 'warn-cut');
    store.project.cut.clips[0]!.compression = [{ startMs: 3100, endMs: 4000, rate: 4 }];
    await store.save(store.project.cut, store.revision);

    const logs: string[] = [];
    const warnings: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    console.log = (...args: unknown[]) => logs.push(args.join(' '));
    console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
    try {
      await runCli(['validate', 'warn-cut', '--root', tempDir]);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
    }

    expect(warnings.some(line => line.includes('[realtime-override]') && line.includes('approval'))).toBe(true);
    expect(logs.some(line => line.includes('Valid cut "warn-cut"'))).toBe(true);
  });

  it('defaults configured projects without defaultCut to "default" while keeping zero-config "example"', () => {
    const noConfig = resolveProjectPaths(
      { config: undefined, configPath: undefined, configDir: undefined },
      { cwd: tempDir },
    );
    expect(noConfig.defaultCut).toBe('example');

    const withConfig = resolveProjectPaths(
      {
        config: defineConfig({ root: './.demo-takes' }),
        configPath: join(tempDir, 'cut-studio.config.ts'),
        configDir: tempDir,
      },
      { cwd: tempDir },
    );
    expect(withConfig.defaultCut).toBe('default');
  });

  it('supports cut-studio cut init (including @-disambiguated pins and --force) and friendly validate errors', async () => {
    const configPath = join(tempDir, 'cut-studio.config.mjs');
    await writeFile(
      configPath,
      'export default { root: "./.takes", defaultCut: "launch", scenes: { intro: { kind: "web", execute() {} }, deploy: { kind: "web", execute() {} } } };\n',
    );

    const takesRoot = join(tempDir, '.takes');

    // Empty takes directory fails cut init with an actionable message.
    await expect(runCli(['cut', 'init', '--config', configPath])).rejects.toThrow(
      /No recorded takes found/,
    );

    // Seed two real takes on disk.
    const introDir = join(takesRoot, 'takes', 'intro', 'one');
    const deployDir = join(takesRoot, 'takes', 'deploy', 'two');
    await cp(join(sampleRoot, 'studio', 'example'), introDir, { recursive: true });
    await cp(join(sampleRoot, 'studio', 'example'), deployDir, { recursive: true });
    const t1 = new Date('2090-01-01');
    const t2 = new Date('2090-01-02');
    await utimes(join(introDir, 'take.json'), t1, t1);
    await utimes(join(deployDir, 'take.json'), t2, t2);

    // Missing cut in validate gives a helpful cut-init hint instead of raw ENOENT,
    // and never silently falls back to studio@example even for "example".
    await expect(runCli(['validate', '--config', configPath])).rejects.toThrow(
      /Cut "launch" not found.*cut-studio cut init launch/,
    );
    await expect(runCli(['validate', 'example', '--config', configPath])).rejects.toThrow(
      /Cut "example" not found/,
    );

    // cut init with no args uses defaultCut and config.scenes order.
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(' '));
    try {
      await runCli(['cut', 'init', '--config', configPath]);
      await runCli(['validate', '--config', configPath]);

      // Refuses overwrite without --force.
      await expect(runCli(['cut', 'init', '--config', configPath])).rejects.toThrow(
        /already exists.*--force/,
      );

      // @-disambiguated positional pin targets defaultCut when --force is passed.
      await runCli(['cut', 'init', 'deploy@two', '--force', '--config', configPath]);
    } finally {
      console.log = origLog;
    }

    expect(logs.some(line => line.includes('Initialized cut "launch" (2 clip(s))'))).toBe(true);
    expect(logs.some(line => line.includes('Valid cut "launch": 2 clip(s)'))).toBe(true);

    const saved = JSON.parse(await readFile(join(takesRoot, 'cuts', 'launch.json'), 'utf8')) as {
      clips: { take: string }[];
    };
    expect(saved.clips.map(clip => clip.take)).toEqual(['deploy@two']);
  });
});
