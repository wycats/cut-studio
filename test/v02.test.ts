import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CodeMapSchema,
  CutManifestSchema,
  addTarget,
  clipSourceDurationMs,
  codePanes,
  codeSurfaceFor,
  compactTargets,
  compose,
  describeTarget,
  evaluateCutAt,
  formatLineTarget,
  formatTarget,
  hitTestCodePanes,
  parseLineTarget,
  parseTarget,
  removeTarget,
  renderOverlay,
  resizeStillClip,
  resolveTarget,
  stillDurationFloorMs,
  takeFor,
  targetList,
  validateCut,
  webVtt,
  type CodeMap,
  type MultiCodeMap,
} from '../src/core/index.ts';
import {
  defineWebSnapshot,
  orderAndKeyPanes,
  recordSnapshot,
} from '../src/capture/index.ts';
import { runCli } from '../src/cli.ts';
import {
  defineConfig,
  ffmpegArgs,
  loadTakeFromRoot,
  openProject,
  planFrames,
  runScene,
} from '../src/node/index.ts';
import { initStudioWasmSync } from '../src/studio-ui/core.ts';
import { StudioStore } from '../src/studio-ui/state/store.ts';
import {
  defineVscodeSnapshot,
  defineVscodeStage,
  type StageHost,
  type StageSession,
} from '../src/vscode/index.ts';

beforeAll(() => {
  initStudioWasmSync(readFileSync(new URL('../src/wasm/cut_studio_wasm_bg.wasm', import.meta.url)));
});

function fakePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  // PNG signature
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

const splitCode: MultiCodeMap = {
  mode: 'multi',
  panes: {
    left: {
      file: 'packages/policy/src/caveats.ts',
      x: 0.04,
      width: 0.44,
      textX: 0.08,
      charWidth: 0.005,
      lines: [
        { line: 10, y: 0.20, height: 0.05, text: 'export interface Caveats {' },
        { line: 11, y: 0.25, height: 0.05, text: '  readonly maxCalls?: number;' },
        { line: 12, y: 0.30, height: 0.05, text: '}' },
      ],
      symbols: [{ name: 'Caveats', kind: 'interface', startLine: 10, endLine: 12 }],
    },
    right: {
      file: 'packages/capabilities/capability.ts',
      x: 0.52,
      width: 0.44,
      textX: 0.56,
      charWidth: 0.005,
      lines: [
        { line: 40, y: 0.20, height: 0.05, text: 'export interface Capability {' },
        { line: 41, y: 0.25, height: 0.05, text: '  readonly holder: Principal;' },
        { line: 42, y: 0.30, height: 0.05, text: '}' },
      ],
      symbols: [{ name: 'Capability', kind: 'interface', startLine: 40, endLine: 42 }],
    },
  },
};

type TestProfile = 'main' | 'preview';

class FakeSnapshotStageHost implements StageHost<TestProfile> {
  alive = false;
  vscodeVersion = '1.150.0';
  extensions: { id: string; version: string }[] = [];
  bundledExtensions: { id: string; version: string }[] = [];

  async install() {}
  async launch() {
    this.alive = true;
    return 9101;
  }
  async running(pid: number) {
    return this.alive && pid === 9101;
  }
  async stop() {
    this.alive = false;
  }
  async endpoint() {
    return '/devtools/browser/fake-snapshot';
  }
  async warm() {}
  async attach(): Promise<StageSession> {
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

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'cut-studio-v02-'));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe('still clip durationMs override and safe resizing', () => {
  it('overrides still duration in composition, frame planning, WebVTT, and ffmpeg args, and rejects video overrides', async () => {
    const { project: { cut, takes } } = await openProject(import.meta.dirname, 'still-duration');
    const take = takeFor(takes, 'studio@example');
    const clip = cut.clips[0]!;
    clip.compression = [];
    clip.spotlights = [];
    clip.punches = [];
    clip.captions = [{ startMs: 0, endMs: 2500, text: 'Extended caption' }];

    // Default sample take is a 7000ms still; extend to 10000ms.
    clip.durationMs = 10000;
    validateCut(cut, takes);
    expect(clipSourceDurationMs(clip, take)).toBe(10000);

    const comp = compose(cut, takes);
    expect(comp.output.frameCount).toBe(300);
    expect(planFrames(cut, takes).count).toBe(300);
    expect(webVtt(comp)).toContain('00:00:00.000 --> 00:00:02.500');

    const { runs } = planFrames(cut, takes);
    const args = ffmpegArgs(runs, takes, new Map([[clip.take, '/tmp/still.png']]), '%d.png', 'out.mp4');
    expect(args).toContain('-loop');
    expect(args).toContain('1');

    // Shorten to 3000ms -> 90 frames.
    clip.durationMs = 3000;
    validateCut(cut, takes);
    expect(planFrames(cut, takes).count).toBe(90);

    // Interval past edited clip.durationMs fails validation.
    clip.durationMs = 2000;
    expect(() => validateCut(cut, takes)).toThrow(/exceeds take duration/);

    // Video take rejects clip.durationMs.
    take.media = {
      kind: 'video',
      file: 'capture.mp4',
      width: 1280,
      height: 720,
      scale: 1,
      fps: 30,
      frameCount: 210,
    };
    clip.captions = [];
    clip.durationMs = 4000;
    expect(() => validateCut(cut, takes)).toThrow(/only allowed for still takes/);
  });

  it('trims overhanging interval tails and floors at the latest interval startMs with single-step undo in StudioStore', async () => {
    const { project } = await openProject(import.meta.dirname, 'still-resize');
    const clip = project.cut.clips[0]!;
    clip.compression = [];
    clip.spotlights = [{ startMs: 1000, endMs: 5000, target: 'review' }];
    clip.punches = [{ startMs: 2500, endMs: 6000, target: 'confirm' }];
    clip.captions = [{ startMs: 500, endMs: 4500, text: 'Narration' }];

    expect(stillDurationFloorMs(clip)).toBe(2501);

    // Direct core helper rejects shortening past startMs without mutating.
    expect(() => resizeStillClip(clip, 2500)).toThrow(/at or after 2\.5s/);
    expect(clip.durationMs).toBeUndefined();
    expect(clip.punches[0]?.endMs).toBe(6000);

    // StudioStore trims overhangs undoably and rejects past-floor shortening.
    const store = new StudioStore(project, 'rev-1');
    expect(store.setStillDuration(2500)).toBe(false);
    expect(store.session.errorStatus).toMatch(/2\.5s/);
    expect(store.doc.cut.clips[0]?.durationMs).toBeUndefined();

    expect(store.setStillDuration(4000)).toBe(true);
    const resized = store.doc.cut.clips[0]!;
    expect(resized.durationMs).toBe(4000);
    expect(resized.spotlights[0]?.endMs).toBe(4000);
    expect(resized.punches[0]?.endMs).toBe(4000);
    expect(resized.captions[0]?.endMs).toBe(4000);

    // One undo restores both original duration and untrimmed tails.
    expect(store.undo()).toBe(true);
    const restored = store.doc.cut.clips[0]!;
    expect(restored.durationMs).toBeUndefined();
    expect(restored.spotlights[0]?.endMs).toBe(5000);
    expect(restored.punches[0]?.endMs).toBe(6000);
    expect(restored.captions[0]?.endMs).toBe(4500);
  });
});

describe('multi-pane CodeMap and pane-prefixed targets', () => {
  it('parses, formats, describes, and hit-tests pane-prefixed targets while preserving static single-pane compatibility', async () => {
    expect(CodeMapSchema.parse(splitCode)).toEqual(splitCode);
    expect(() => CodeMapSchema.parse({ mode: 'multi', panes: {} })).toThrow();

    expect(parseLineTarget('left:lines:10-12')).toEqual({ pane: 'left', startLine: 10, endLine: 12 });
    expect(parseLineTarget('right:lines:40:4-42:18')).toEqual({
      pane: 'right',
      startLine: 40,
      endLine: 42,
      startCol: 4,
      endCol: 18,
    });
    expect(parseLineTarget('left:lines:12-10')).toBeUndefined();
    expect(parseLineTarget('bad/pane:lines:10-12')).toBeUndefined();

    expect(formatLineTarget(10, 12, undefined, undefined, 'left')).toBe('left:lines:10-12');
    expect(formatLineTarget(40, 42, 4, 18, 'right')).toBe('right:lines:40:4-42:18');
    expect(formatTarget(parseTarget('left:lines:10-12')!)).toBe('left:lines:10-12');
    expect(describeTarget('left:lines:10-12', splitCode)).toBe('left · Caveats (L10–12)');
    expect(describeTarget('right:lines:41', splitCode)).toBe('right · L41');

    expect(codePanes(splitCode).map(p => p.id)).toEqual(['left', 'right']);
    expect(codeSurfaceFor(splitCode, 'right')?.file).toBe('packages/capabilities/capability.ts');
    expect(codeSurfaceFor(splitCode, 'missing')).toBeUndefined();

    const { project: { takes } } = await openProject(import.meta.dirname, 'multi-hit');
    const take = takeFor(takes, 'studio@example');
    take.code = splitCode;
    const view = {
      crop: { x: 0, y: 0, width: take.media.width, height: take.media.height },
      viewport: { x: 0, y: 0, width: 1280, height: 720 },
    };

    const leftHit = hitTestCodePanes(splitCode, take, view, 0.05 * 1280, 0.22 * 720);
    expect(leftHit?.pane).toBe('left');
    expect(leftHit?.cursor).toEqual({ line: 10, inText: false });

    const rightHit = hitTestCodePanes(splitCode, take, view, 0.60 * 1280, 0.27 * 720);
    expect(rightHit?.pane).toBe('right');
    expect(rightHit?.cursor.line).toBe(41);
    expect(rightHit?.cursor.inText).toBe(true);
  });

  it('orders and keys multi-pane layouts deterministically (left/right, top/bottom, pane-1..N, custom paneNames)', () => {
    // 2 side-by-side (input intentionally reversed to verify spatial sort)
    const sideBySide = orderAndKeyPanes([
      { x: 0.52, y: 0.1, width: 0.44, height: 0.8, file: 'b.ts' },
      { x: 0.04, y: 0.1, width: 0.44, height: 0.8, file: 'a.ts' },
    ]);
    expect(sideBySide.map(p => [p.id, p.pane.file])).toEqual([['left', 'a.ts'], ['right', 'b.ts']]);

    // 2 stacked
    const stacked = orderAndKeyPanes([
      { x: 0.05, y: 0.52, width: 0.9, height: 0.4, file: 'bottom.ts' },
      { x: 0.05, y: 0.08, width: 0.9, height: 0.4, file: 'top.ts' },
    ]);
    expect(stacked.map(p => [p.id, p.pane.file])).toEqual([['top', 'top.ts'], ['bottom', 'bottom.ts']]);

    // 3 panes
    const triple = orderAndKeyPanes([
      { x: 0.68, y: 0.1, width: 0.3, height: 0.8, file: 'c.ts' },
      { x: 0.02, y: 0.1, width: 0.3, height: 0.8, file: 'a.ts' },
      { x: 0.35, y: 0.1, width: 0.3, height: 0.8, file: 'b.ts' },
    ]);
    expect(triple.map(p => [p.id, p.pane.file])).toEqual([
      ['pane-1', 'a.ts'],
      ['pane-2', 'b.ts'],
      ['pane-3', 'c.ts'],
    ]);

    // Custom paneNames
    const named = orderAndKeyPanes([
      { x: 0.52, y: 0.1, width: 0.44, height: 0.8, file: 'api.ts' },
      { x: 0.04, y: 0.1, width: 0.44, height: 0.8, file: 'kit.ts' },
    ], ['kit', 'api']);
    expect(named.map(p => [p.id, p.pane.file])).toEqual([['kit', 'kit.ts'], ['api', 'api.ts']]);

    // Validation errors on custom paneNames
    expect(() => orderAndKeyPanes([
      { x: 0.04, y: 0.1, width: 0.44, height: 0.8 },
      { x: 0.52, y: 0.1, width: 0.44, height: 0.8 },
    ], ['only-one'])).toThrow(/expected 2/);

    expect(() => orderAndKeyPanes([
      { x: 0.04, y: 0.1, width: 0.44, height: 0.8 },
      { x: 0.52, y: 0.1, width: 0.44, height: 0.8 },
    ], ['dup', 'dup'])).toThrow(/Duplicate code pane/);
  });
});

describe('simultaneous multi-target spotlights and punches', () => {
  it('resolves multi-target spotlights to multiple cutouts and multi-target punches to their union box', async () => {
    const { project: { cut, takes } } = await openProject(import.meta.dirname, 'multi-target');
    const take = takeFor(takes, 'studio@example');
    take.code = splitCode;
    const clip = cut.clips[0]!;
    clip.compression = [];

    // Helper functions
    expect(targetList('review')).toEqual(['review']);
    expect(targetList(['review', 'confirm'])).toEqual(['review', 'confirm']);
    expect(compactTargets(['review'])).toBe('review');
    expect(addTarget('review', 'confirm')).toEqual(['review', 'confirm']);
    expect(addTarget(['review', 'confirm'], 'review')).toEqual(['review', 'confirm']);
    expect(removeTarget(['review', 'confirm'], 0)).toBe('confirm');
    expect(removeTarget('review', 0)).toBeUndefined();

    // Multi-target spotlight across left & right panes
    clip.spotlights = [{
      startMs: 100,
      endMs: 2000,
      target: ['left:lines:10-12', 'right:lines:40-42'],
    }];
    // Multi-target punch across two DOM regions
    clip.punches = [{
      startMs: 100,
      endMs: 2000,
      target: ['left:lines:10-12', 'right:lines:40-42'],
    }];
    expect(CutManifestSchema.parse(cut)).toBeTruthy();
    validateCut(cut, takes);

    const resolved = resolveTarget(take, ['left:lines:10-12', 'right:lines:40-42'], 500);
    expect(resolved).toBeDefined();
    expect(resolved!.regions).toHaveLength(2);
    expect(resolved!.bounds.x).toBeCloseTo(0.04);
    expect(resolved!.bounds.x + resolved!.bounds.width).toBeCloseTo(0.96);

    const frame = evaluateCutAt(cut, takes, 1000);
    expect(frame.spotlightRects).toHaveLength(2);
    const svg = renderOverlay(frame);
    expect(svg).toContain('fill-rule="evenodd"');
    // Spotlight path has outer canvas subpath + 2 cutout subpaths (3 M commands) and 2 outlines
    const pathMatch = svg.match(/<path fill="black" fill-opacity="\.35" fill-rule="evenodd" d="([^"]+)"/);
    expect(pathMatch?.[1]?.match(/M/g)).toHaveLength(3);
    expect(svg.match(/stroke-opacity="\.75"/g)).toHaveLength(2);

    expect(describeTarget(['left:lines:10-12', 'right:lines:40-42'], splitCode)).toBe(
      'left · Caveats (L10–12) + right · Capability (L40–42)',
    );

    // Strict validation: one missing target in an array fails validateCut.
    clip.spotlights = [{ startMs: 100, endMs: 2000, target: ['left:lines:10-12', 'right:lines:99'] }];
    expect(() => validateCut(cut, takes)).toThrow(/Missing target at start/);

    // Schema rejects empty target arrays.
    clip.spotlights = [{ startMs: 100, endMs: 2000, target: [] }];
    expect(CutManifestSchema.safeParse(cut).success).toBe(false);
  });
});

describe('snapshot recording (recordSnapshot, defineWebSnapshot, defineVscodeSnapshot)', () => {
  it('writes an Evidence v2 still take atomically via recordSnapshot and cleans up on error', async () => {
    const pin = await recordSnapshot({
      root: tempDir,
      scene: 'arch-diagram',
      durationMs: 6500,
      capture: async () => ({
        image: fakePng(2560, 1440),
        width: 2560,
        height: 1440,
        scale: 2,
        boxes: {
          policy: { x: 0.1, y: 0.2, width: 0.3, height: 0.2 },
          caps: { x: 0.6, y: 0.2, width: 0.3, height: 0.2 },
        },
      }),
      codeObserver: async () => splitCode,
      provenance: { producer: { name: 'test-suite', version: '0.2.0' } },
    });

    expect(pin).toMatch(/^arch-diagram@/);
    const { take } = await loadTakeFromRoot(tempDir, pin);
    expect(take.media).toEqual({
      kind: 'still',
      file: 'capture.png',
      width: 2560,
      height: 1440,
      scale: 2,
      durationMs: 6500,
    });
    expect(take.events).toEqual([]);
    expect(take.bounds).toHaveLength(1);
    expect(Object.keys(take.bounds[0]!.boxes)).toEqual(['policy', 'caps']);
    expect(take.code).toEqual(splitCode);

    // Invalid scene name fails cleanly.
    await expect(recordSnapshot({
      root: tempDir,
      scene: '../escape',
      capture: async () => ({ image: fakePng(1280, 720), width: 1280, height: 720, scale: 1 }),
      provenance: {},
    })).rejects.toThrow();
  });

  it('executes defineWebSnapshot and defineVscodeSnapshot through runScene and lists them in CLI scenes', async () => {
    const workspace = join(tempDir, 'ws');
    await mkdir(workspace, { recursive: true });
    const vsix = join(tempDir, 'ext.vsix');
    await writeFile(vsix, 'vsix-payload');

    const host = new FakeSnapshotStageHost();
    host.extensions = [{ id: 'github.copilot-chat', version: '0.40.0' }];

    const stageDef = defineVscodeStage({
      storageRoot: './stage-storage',
      profiles: {
        main: { defaultPort: 9322 },
        preview: {
          defaultPort: 9323,
          buildScope: 'internal-preview',
          policy: { disclosure: { text: 'Internal preview', tint: 'preview' } },
        },
      },
    });
    await stageDef.create({ configDir: tempDir, host }).open('preview', workspace, { vsix });

    const config = defineConfig({
      root: './takes-out',
      producer: { name: 'walkthrough', version: '0.2.0' },
      stage: stageDef,
      scenes: {
        diagram: defineWebSnapshot({
          durationMs: 7500,
          metadata: () => ({ beat: 1 }),
        }),
        'split-code': defineVscodeSnapshot({
          profile: 'preview',
          requireVsix: true,
          durationMs: 9000,
          paneNames: ['left', 'right'],
          codeObserver: async () => splitCode as CodeMap,
          metadata: () => ({ beat: 2 }),
        }),
      },
    });

    const webPin = await runScene(config, 'diagram', {
      configDir: tempDir,
      overrides: {
        capture: async () => ({
          image: fakePng(2560, 1440),
          width: 2560,
          height: 1440,
          scale: 2,
          boxes: { boxA: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } },
        }),
      },
    });
    const { take: webTake } = await loadTakeFromRoot(join(tempDir, 'takes-out'), webPin);
    expect(webTake.media.kind).toBe('still');
    expect(webTake.media.kind === 'still' && webTake.media.durationMs).toBe(7500);
    expect(webTake.provenance.metadata).toEqual({ beat: 1 });

    const vscodePin = await runScene(config, 'split-code', {
      configDir: tempDir,
      overrides: {
        stageHost: host,
        capture: async () => ({
          image: fakePng(2560, 1440),
          width: 2560,
          height: 1440,
          scale: 2,
        }),
      },
    });
    const { take: vscodeTake } = await loadTakeFromRoot(join(tempDir, 'takes-out'), vscodePin);
    expect(vscodeTake.media.kind).toBe('still');
    expect(vscodeTake.media.kind === 'still' && vscodeTake.media.durationMs).toBe(9000);
    expect(vscodeTake.policy).toEqual({ disclosure: { text: 'Internal preview', tint: 'preview' } });
    expect(vscodeTake.provenance.build?.scope).toBe('internal-preview');
    expect(vscodeTake.provenance.metadata).toEqual({
      beat: 2,
      vscode: { vscodeVersion: '1.150.0', copilotVersion: '0.40.0' },
    });
    expect(vscodeTake.code?.mode).toBe('multi');

    // Both reject --rehearse
    await expect(runScene(config, 'diagram', { configDir: tempDir, rehearse: true })).rejects.toThrow(/--rehearse/);
    await expect(runScene(config, 'split-code', { configDir: tempDir, rehearse: true })).rejects.toThrow(/--rehearse/);

    // CLI `scenes` lists web:snapshot and vscode:snapshot:<profile>
    const configPath = join(tempDir, 'cut-studio.config.ts');
    await writeFile(configPath, `
      import { defineWebSnapshot } from ${JSON.stringify(join(process.cwd(), 'src/capture/index.ts'))};
      import { defineConfig } from ${JSON.stringify(join(process.cwd(), 'src/node/index.ts'))};
      import { defineVscodeSnapshot, defineVscodeStage } from ${JSON.stringify(join(process.cwd(), 'src/vscode/index.ts'))};
      export default defineConfig({
        stage: defineVscodeStage({ profiles: { main: { defaultPort: 9322 } } }),
        scenes: {
          diagram: defineWebSnapshot({ url: 'http://localhost:3000/map' }),
          code: defineVscodeSnapshot({ profile: 'main' }),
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
    expect(lines).toEqual([
      'diagram\tweb:snapshot',
      'code\tvscode:snapshot:main',
    ]);
  });
});
