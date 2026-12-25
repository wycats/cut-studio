import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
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
  orderAndKeyPanes,
  web,
} from '../src/capture/index.ts';
import { initStudioWasmSync } from '../src/studio-ui/core.ts';
import { StudioStore } from '../src/studio-ui/state/store.ts';
import {
  vscode,
  type StageHandleContext,
  type StageSession,
} from '../src/vscode/index.ts';
import { createMemoryRecordTransport, loadSampleProject } from './helpers.ts';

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

function createFakeStageContext(workspace: string): StageHandleContext {
  return {
    kind: 'vscode',
    handle: {
      profile: 'preview',
      workspace,
      pid: 9101,
      cdpUrl: 'http://127.0.0.1:9323',
      browserPath: '/devtools/browser/fake-snapshot',
      vsixSha256: 'a'.repeat(64),
      vscodeVersion: '1.150.0',
      extensions: [{ id: 'github.copilot-chat', version: '0.40.0' }],
      bundledExtensions: [],
    },
    buildScope: 'internal-preview',
    settings: {},
    async attach(): Promise<StageSession> {
      return {
        page: {} as StageSession['page'],
        cdp: {} as StageSession['cdp'],
        async close() {},
      };
    },
  };
}

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'cut-studio-v02-'));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe('still clip durationMs override and safe resizing', () => {
  it('overrides still duration in composition and WebVTT, and rejects video overrides', async () => {
    const { cut, takes } = await loadSampleProject('still-duration');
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
    expect(webVtt(comp)).toContain('00:00:00.000 --> 00:00:02.500');

    // Shorten to 3000ms -> 90 frames.
    clip.durationMs = 3000;
    validateCut(cut, takes);
    expect(compose(cut, takes).output.frameCount).toBe(90);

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
    const { project } = await loadSampleProject('still-resize');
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

    const { takes } = await loadSampleProject('multi-hit');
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
    const { cut, takes } = await loadSampleProject('multi-target');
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

describe('snapshot recording (web.snapshot, vscode.snapshot)', () => {
  it('executes web.snapshot and vscode.snapshot over RecordTransport and rejects --rehearse', async () => {
    const workspace = join(tempDir, 'ws');
    await mkdir(workspace, { recursive: true });
    const stageCtx = createFakeStageContext(workspace);

    const diagram = web.snapshot({
      durationMs: 7500,
      metadata: () => ({ beat: 1 }),
    });
    const splitScene = vscode.snapshot({
      requireVsix: true,
      durationMs: 9000,
      code: async () => splitCode as CodeMap,
      metadata: ({ profile }) => ({ beat: 2, profile }),
    });

    const webRec = createMemoryRecordTransport({
      sceneId: 'diagram',
      producer: { name: 'walkthrough', version: '0.3.0' },
    });
    const webPin = await diagram.execute(
      {
        sceneId: 'diagram',
        root: join(tempDir, 'takes-out'),
        fixturesDir: join(tempDir, 'fixtures'),
        producer: { name: 'walkthrough', version: '0.3.0' },
        rehearse: false,
        transport: webRec.transport,
      },
      {
        capture: async () => ({
          image: fakePng(2560, 1440),
          width: 2560,
          height: 1440,
          scale: 2,
          boxes: { boxA: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } },
        }),
      },
    );
    const webTake = webRec.takes.get(webPin)!.take;
    expect(webTake.media).toEqual({
      kind: 'still',
      file: 'capture.png',
      width: 2560,
      height: 1440,
      scale: 2,
      durationMs: 7500,
    });
    expect(webTake.provenance.metadata).toEqual({ beat: 1 });
    expect(Object.keys(webTake.bounds[0]!.boxes)).toEqual(['boxA']);

    const vscodeRec = createMemoryRecordTransport({
      sceneId: 'split-code',
      producer: { name: 'walkthrough', version: '0.3.0' },
    });
    const vscodePin = await splitScene.execute(
      {
        sceneId: 'split-code',
        root: join(tempDir, 'takes-out'),
        fixturesDir: join(tempDir, 'fixtures'),
        profile: 'preview',
        stage: stageCtx,
        producer: { name: 'walkthrough', version: '0.3.0' },
        rehearse: false,
        transport: vscodeRec.transport,
      },
      {
        capture: async () => ({
          image: fakePng(2560, 1440),
          width: 2560,
          height: 1440,
          scale: 2,
        }),
      },
    );
    const vscodeTake = vscodeRec.takes.get(vscodePin)!.take;
    expect(vscodeTake.media.kind).toBe('still');
    expect(vscodeTake.media.kind === 'still' && vscodeTake.media.durationMs).toBe(9000);
    expect(vscodeTake.provenance.build?.scope).toBe('internal-preview');
    expect(vscodeTake.provenance.metadata).toEqual({
      beat: 2,
      profile: 'preview',
      vscode: { vscodeVersion: '1.150.0', copilotVersion: '0.40.0' },
    });
    expect(vscodeTake.code?.mode).toBe('multi');

    // Both reject --rehearse
    await expect(diagram.execute({
      sceneId: 'diagram',
      root: join(tempDir, 'takes-out'),
      fixturesDir: join(tempDir, 'fixtures'),
      rehearse: true,
      transport: webRec.transport,
    })).rejects.toThrow(/--rehearse/);

    await expect(splitScene.execute({
      sceneId: 'split-code',
      root: join(tempDir, 'takes-out'),
      fixturesDir: join(tempDir, 'fixtures'),
      profile: 'preview',
      stage: stageCtx,
      rehearse: true,
      transport: vscodeRec.transport,
    })).rejects.toThrow(/--rehearse/);
  });
});
