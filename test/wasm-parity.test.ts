import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { expect as requireValue } from '../src/expect.ts';
import { loadSampleProject } from './helpers.ts';
import {
  availableLatency,
  compose,
  describeTarget,
  editableTrimLimits,
  evaluateCutAt,
  formatTarget,
  hitTestCodeCursor,
  hitTestCodePanes,
  initialClip,
  latencyWindows,
  layout,
  mediaDurationMs,
  outputToSource,
  overlayLayout,
  parseTakeFiles,
  parseTarget,
  previewLabel,
  protectedWindows,
  renderOverlay,
  resizeStillClip,
  resolvePresentation,
  resolveTarget,
  sourceToOutput,
  stillDurationFloorMs,
  summarizeTakeManifest,
  takeFor,
  takeMarkers,
  textLimits,
  validateCut,
  webVtt,
  type CodeMap,
  type CodeSurface,
  type CutManifest,
  type Take,
  type Takes,
  type TimelineFrameState,
} from '../src/core/index.ts';
import { textLimits as studioTextLimits } from '../src/studio-ui/core.ts';

interface WasmCompositionInstance {
  free(): void;
  durationMs(): number;
  durationTicks(): number;
  outputSpecJson(): string;
  diagnosticsJson(): string;
  clipsJson(): string;
  frameAtJson(outputTimeMs: number): string;
  frameAtIndexJson(index: number): string;
  outputAt(clipIndex: number, sourceMs: number): number;
  sourceAtJson(outputTimeMs: number): string;
  captionsJson(): string;
  webVtt(): string;
  planFramesJson(): string;
  overlaySceneAtJson(outputTimeMs: number): string;
  renderOverlayAt(outputTimeMs: number, washId?: string | null, clipId?: string | null): string;
}

interface CutStudioWasmModule {
  initSync(input: { module: BufferSource | WebAssembly.Module }): unknown;
  WasmComposition: new (cutJson: string, takesJson: string) => WasmCompositionInstance;
  availableLatencyJson(windowsJson: string, activeJson: string): string;
  buildOverlaySceneJson(frameJson: string): string;
  describeTargetJson(targetJson: string, codeJson?: string | null): string;
  editableTrimLimitsJson(clipJson: string, takeJson: string, track: string, index: number): string;
  evaluateCutAtJson(cutJson: string, takesJson: string, outputTimeMs: number): string;
  formatTargetJson(targetJson: string): string;
  hitTestCodeCursorJson(
    surfaceJson: string,
    takeJson: string,
    viewJson: string,
    canvasX: number,
    canvasY: number,
  ): string;
  hitTestCodePanesJson(
    codeJson: string,
    takeJson: string,
    viewJson: string,
    canvasX: number,
    canvasY: number,
  ): string;
  initialClipJson(pin: string, takeJson: string, title?: string | null): string;
  latencyWindowsJson(eventsJson: string): string;
  layoutJson(cutJson: string, takesJson: string): string;
  measureGeistPx(text: string, fontSize: number, weight: number, trackingEm: number): number;
  outputToSourceJson(clipJson: string, localMs: number): string;
  overlayLayoutJson(frameJson: string): string;
  parseBoundFrameJson(raw: string): string;
  parseCutJson(raw: string): string;
  parseTakeFilesJson(raw: string): string;
  parseTakeJson(raw: string): string;
  parseTargetJson(raw: string): string;
  projectOverlaySvgJson(sceneJson: string, washId?: string | null, clipId?: string | null): string;
  protectedWindowsJson(eventsJson: string, takeDurationMs?: number | null): string;
  resizeStillClipJson(clipJson: string, durationMs: number): string;
  resolvePresentationJson(clipJson: string, takeJson: string): string;
  resolveTargetJson(takeJson: string, targetJson: string, t: number): string;
  sourceToOutputJson(clipJson: string, sourceMs: number): number;
  stillDurationFloorMsJson(clipJson: string): number;
  summarizeTakeManifestJson(
    rawManifestJson: string,
    pin: string,
    scene: string,
    fallbackRecordedAt: string,
  ): string;
  takeMarkersJson(takeJson: string): string;
  validateCutJson(cutJson: string, takesJson: string): void;
}

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const wasmDir = join(repoRoot, 'src', 'wasm');
const wasmJsPath = join(wasmDir, 'cut_studio_wasm.js');
const wasmBinPath = join(wasmDir, 'cut_studio_wasm_bg.wasm');

let wasm: CutStudioWasmModule;

/**
 * Recursively compare two JSON-compatible values allowing tiny floating-point
 * rounding drift (1e-9) while requiring exact agreement on structure, keys,
 * strings, booleans, nulls, and integers.
 */
function expectDeepClose(actual: unknown, expected: unknown, path = '$'): void {
  if (typeof expected === 'number' && typeof actual === 'number') {
    if (Number.isNaN(expected)) {
      expect(Number.isNaN(actual), `${path} expected NaN`).toBe(true);
      return;
    }
    expect(actual, `${path} mismatch: got ${actual}, expected ${expected}`).toBeCloseTo(
      expected,
      9,
    );
    return;
  }

  if (Array.isArray(expected)) {
    expect(Array.isArray(actual), `${path} expected array`).toBe(true);
    const actualArr = actual as unknown[];
    expect(actualArr.length, `${path}.length mismatch`).toBe(expected.length);
    for (let i = 0; i < expected.length; i += 1) {
      expectDeepClose(actualArr[i], expected[i], `${path}[${i}]`);
    }
    return;
  }

  if (expected !== null && typeof expected === 'object') {
    expect(
      actual !== null && typeof actual === 'object' && !Array.isArray(actual),
      `${path} expected object`,
    ).toBe(true);
    const expEntries = Object.entries(expected as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    );
    const actEntries = Object.entries(actual as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    );
    expect(actEntries.map(([k]) => k).sort(), `${path} keys mismatch`).toEqual(
      expEntries.map(([k]) => k).sort(),
    );
    for (const [k, v] of expEntries) {
      expectDeepClose((actual as Record<string, unknown>)[k], v, `${path}.${k}`);
    }
    return;
  }

  expect(actual, `${path} mismatch`).toEqual(expected);
}

beforeAll(async () => {
  if (!existsSync(wasmJsPath) || !existsSync(wasmBinPath)) {
    throw new Error(
      `Missing compiled WASM artifacts in ${wasmDir}. Run "pnpm run build:wasm" before running differential tests.`,
    );
  }
  const mod = (await import(pathToFileURL(wasmJsPath).href)) as CutStudioWasmModule;
  mod.initSync({ module: readFileSync(wasmBinPath) });
  wasm = mod;
});

async function sampleFixture(): Promise<{ cut: CutManifest; takes: Takes; take: Take }> {
  const { cut, takes } = await loadSampleProject('wasm-parity');
  const take = takeFor(takes, 'studio@example');
  return { cut, takes, take };
}

describe('differential parity: TypeScript src/core vs Rust cut-studio-wasm', () => {
  it('matches compose, layout, evaluateCutAt, frameAtIndex, planFrames, captions, and WebVTT on the sample project', async () => {
    const { cut, takes } = await sampleFixture();
    const cutJson = JSON.stringify(cut);
    const takesJson = JSON.stringify(takes);

    const tsComp = compose(cut, takes);
    const rustComp = new wasm.WasmComposition(cutJson, takesJson);

    try {
      expect(rustComp.durationMs()).toBeCloseTo(tsComp.durationMs, 9);
      expect(rustComp.durationTicks()).toBe(tsComp.durationTicks);
      expectDeepClose(JSON.parse(rustComp.outputSpecJson()), tsComp.output, 'output');
      expectDeepClose(JSON.parse(rustComp.diagnosticsJson()), tsComp.diagnostics, 'diagnostics');
      expectDeepClose(JSON.parse(rustComp.clipsJson()), tsComp.clips, 'clips');
      expectDeepClose(JSON.parse(rustComp.captionsJson()), tsComp.captions(), 'captions');
      expect(rustComp.webVtt()).toBe(webVtt(tsComp));

      // Layout summary parity
      expectDeepClose(JSON.parse(wasm.layoutJson(cutJson, takesJson)), layout(cut, takes), 'layout');

      // Dense frame sampling across opening card, active motion, compression, punch, spotlight, press, and end boundary
      const sampleTimes = [
        0,
        1,
        250,
        500,
        999,
        1000,
        1200,
        1500,
        1750,
        2000,
        2500,
        3000,
        3500,
        4000,
        4500,
        5000,
        5400,
        tsComp.durationMs - 1,
        tsComp.durationMs,
      ];
      for (const t of sampleTimes) {
        const tsFrame = tsComp.frameAt(t);
        const rustFrame = JSON.parse(rustComp.frameAtJson(t)) as TimelineFrameState;
        expectDeepClose(rustFrame, tsFrame, `frameAt(${t})`);

        const tsEval = evaluateCutAt(cut, takes, t);
        const rustEval = JSON.parse(wasm.evaluateCutAtJson(cutJson, takesJson, t)) as TimelineFrameState;
        expectDeepClose(rustEval, tsEval, `evaluateCutAt(${t})`);

        const tsSrc = tsComp.sourceAt(t);
        const rustSrc = JSON.parse(rustComp.sourceAtJson(t));
        expectDeepClose(rustSrc, tsSrc, `sourceAt(${t})`);
      }

      // Exact frame-index stepping parity (every exported frame)
      const rustPlan = JSON.parse(rustComp.planFramesJson()) as {
        count: number;
        runs: Array<{ frames: number; take: string }>;
      };
      expect(rustPlan.count).toBe(tsComp.output.frameCount);
      expect(rustPlan.runs.reduce((sum, run) => sum + run.frames, 0)).toBe(tsComp.output.frameCount);

      // Spot check frameAtIndex across the full output frame count
      for (let idx = 0; idx < tsComp.output.frameCount; idx += 7) {
        expectDeepClose(
          JSON.parse(rustComp.frameAtIndexJson(idx)),
          tsComp.frameAtIndex(idx),
          `frameAtIndex(${idx})`,
        );
      }
    } finally {
      rustComp.free();
    }
  });

  it('matches multi-clip timelines with chapters, compression, mixed-build, realtime-override, and strict pacing', async () => {
    const { cut, takes, take } = await sampleFixture();
    take.provenance.build = { scope: 'marketplace', fingerprint: 'a'.repeat(64) };
    take.events.splice(
      5,
      0,
      { kind: 'wait-start', at: 3100, reason: 'model' },
      { kind: 'wait-end', at: 4000 },
    );

    const takeB = structuredClone(take);
    takeB.provenance.build = { scope: 'marketplace', fingerprint: 'f'.repeat(64) };
    const allTakes: Takes = { ...takes, 'studio@second': takeB };

    const clipA = cut.clips[0];
    requireValue(clipA, 'Missing clip 0');
    clipA.chapter = { title: 'Part One', durationMs: 600 };
    clipA.compression = [
      { startMs: 900, endMs: 1300, rate: 4 },
      { startMs: 3100, endMs: 4000, rate: 4 },
    ];
    const clipB = structuredClone(clipA);
    clipB.take = 'studio@second';
    clipB.chapter = { title: 'Part Two', durationMs: 800 };
    clipB.compression = [{ startMs: 1700, endMs: 2900, rate: 4 }];
    cut.clips.push(clipB);

    const cutJson = JSON.stringify(cut);
    const takesJson = JSON.stringify(allTakes);

    const tsComp = compose(cut, allTakes);
    const rustComp = new wasm.WasmComposition(cutJson, takesJson);

    try {
      expect(rustComp.durationMs()).toBeCloseTo(tsComp.durationMs, 9);
      expect(rustComp.durationTicks()).toBe(tsComp.durationTicks);
      expectDeepClose(JSON.parse(rustComp.outputSpecJson()), tsComp.output, 'multi.output');
      expectDeepClose(JSON.parse(rustComp.diagnosticsJson()), tsComp.diagnostics, 'multi.diagnostics');
      expect(rustComp.webVtt()).toBe(webVtt(tsComp));

      for (const source of [0, 450, 900, 1100, 1500, 2900, 3550, 4200, 6999]) {
        expect(wasm.sourceToOutputJson(JSON.stringify(clipA), source)).toBeCloseTo(
          sourceToOutput(clipA, source),
          9,
        );
        expect(rustComp.outputAt(0, source)).toBeCloseTo(tsComp.outputAt(0, source), 9);
        expect(rustComp.outputAt(1, source)).toBeCloseTo(tsComp.outputAt(1, source), 9);
      }

      for (let t = 0; t <= tsComp.durationMs; t += 250) {
        expectDeepClose(
          JSON.parse(rustComp.frameAtJson(t)),
          tsComp.frameAt(t),
          `multi.frameAt(${t})`,
        );
      }

      for (const localMs of [0, 500, 900, 1000, 2500, 4500]) {
        expectDeepClose(
          JSON.parse(wasm.outputToSourceJson(JSON.stringify(clipA), localMs)),
          outputToSource(clipA, localMs),
          `outputToSource(${localMs})`,
        );
      }
    } finally {
      rustComp.free();
    }

    // Strict pacing rejection must match TS validateCut
    take.policy = { pacing: 'strict' };
    expect(() => validateCut(cut, allTakes)).toThrow(/latency/);
    expect(() => wasm.validateCutJson(JSON.stringify(cut), JSON.stringify(allTakes))).toThrow(
      /latency/,
    );
  });

  it('matches mandatory disclosure policy, trim limits, latency/protected windows, takeMarkers, initialClip, and still resize', async () => {
    const { cut, take } = await sampleFixture();
    const clip = cut.clips[0];
    requireValue(clip, 'Missing clip');

    take.policy = { disclosure: { text: previewLabel, tint: 'preview' } };
    clip.boundary = 'Attempted override';
    clip.tint = 'light';

    const clipJson = JSON.stringify(clip);
    const takeJson = JSON.stringify(take);
    const durationMs = mediaDurationMs(take.media);

    expectDeepClose(
      JSON.parse(wasm.resolvePresentationJson(clipJson, takeJson)),
      resolvePresentation(clip, take),
      'resolvePresentation',
    );

    expectDeepClose(
      JSON.parse(wasm.latencyWindowsJson(JSON.stringify(take.events))),
      latencyWindows(take.events),
      'latencyWindows',
    );
    expectDeepClose(
      JSON.parse(wasm.protectedWindowsJson(JSON.stringify(take.events), durationMs)),
      protectedWindows(take.events, durationMs),
      'protectedWindows',
    );
    expectDeepClose(
      JSON.parse(
        wasm.availableLatencyJson(
          JSON.stringify(latencyWindows(take.events)),
          JSON.stringify(clip.compression),
        ),
      ),
      availableLatency(latencyWindows(take.events), clip.compression),
      'availableLatency',
    );
    expectDeepClose(
      JSON.parse(wasm.takeMarkersJson(takeJson)),
      takeMarkers(take),
      'takeMarkers',
    );
    expectDeepClose(
      JSON.parse(wasm.initialClipJson('studio@example', takeJson, 'Opening')),
      initialClip('studio@example', take, 'Opening'),
      'initialClip',
    );

    // Editable trim limits across all tracks
    for (const [track, items] of [
      ['captions', clip.captions],
      ['spotlights', clip.spotlights],
      ['punches', clip.punches],
      ['compression', clip.compression],
    ] as const) {
      for (let i = 0; i < items.length; i += 1) {
        expectDeepClose(
          JSON.parse(wasm.editableTrimLimitsJson(clipJson, takeJson, track, i)),
          editableTrimLimits(clip, take, track, i),
          `editableTrimLimits(${track}, ${i})`,
        );
      }
    }

    // Still clip floor & resize parity
    const bound0 = take.bounds[0];
    requireValue(bound0, 'Missing bound 0');
    const stillTake: Take = {
      ...structuredClone(take),
      media: {
        kind: 'still',
        file: 'capture.svg',
        width: 1280,
        height: 720,
        scale: 1,
        durationMs: 3000,
      },
      events: [],
      bounds: [bound0],
    };
    const stillClip = initialClip('still@1', stillTake, 'Static card');
    stillClip.captions = [{ startMs: 0, endMs: 1200, text: 'Hold' }];
    stillClip.spotlights = [{ startMs: 200, endMs: 1800, target: 'sidebar' }];
    stillClip.punches = [{ startMs: 0, endMs: 1500, target: 'sidebar' }];

    expect(wasm.stillDurationFloorMsJson(JSON.stringify(stillClip))).toBe(
      stillDurationFloorMs(stillClip),
    );
    const tsResized = structuredClone(stillClip);
    resizeStillClip(tsResized, 4500);
    const rustResized = JSON.parse(wasm.resizeStillClipJson(JSON.stringify(stillClip), 4500));
    expectDeepClose(rustResized, tsResized, 'resizeStillClip');
  });

  it('matches targets codec, multi-pane code maps, union targets, resolveTarget, and hit testing', async () => {
    const { take } = await sampleFixture();
    const leftPane: CodeSurface = {
      file: 'src/left.ts',
      x: 0.05,
      width: 0.42,
      textX: 0.08,
      charWidth: 0.01,
      lines: [
        { line: 10, y: 0.2, height: 0.05, text: 'export function alpha() {' },
        { line: 11, y: 0.25, height: 0.05, text: '  return 42;' },
        { line: 12, y: 0.3, height: 0.05, text: '}' },
      ],
      symbols: [{ name: 'alpha', kind: 'function', startLine: 10, endLine: 12 }],
    };
    const rightPane: CodeSurface = {
      file: 'src/right.ts',
      x: 0.52,
      width: 0.42,
      textX: 0.55,
      charWidth: 0.01,
      lines: [
        { line: 1, y: 0.2, height: 0.05, text: 'import { alpha } from "./left";' },
        { line: 2, y: 0.25, height: 0.05, text: 'console.log(alpha());' },
        { line: 3, y: 0.3, height: 0.05, text: '  const badge = "a😀b";' },
        { line: 4, y: 0.35, height: 0.05, text: '  return badge;' },
      ],
      symbols: [],
    };
    const linesPane: CodeSurface = {
      file: 'src/lines.ts',
      x: 0.52,
      width: 0.42,
      textX: 0.55,
      charWidth: 0.01,
      lines: [
        { line: 1, y: 0.55, height: 0.05, text: 'export const ok = true;' },
        { line: 2, y: 0.6, height: 0.05, text: 'export const done = true;' },
      ],
      symbols: [],
    };
    const codeMap: CodeMap = {
      mode: 'multi',
      panes: { left: leftPane, right: rightPane, lines: linesPane },
    };
    take.code = codeMap;

    const sampleRegion = Object.keys(take.bounds[0]?.boxes ?? {})[0] ?? 'sidebar';
    const rawTargets = [
      sampleRegion,
      'missing-region',
      'lines:10',
      'lines:10-12',
      'lines:10:8-10:15',
      'left:lines:10-12',
      'right:lines:1:8-2:12',
      'right:lines:3:3-4:8',
      'lines:lines:1',
      'lines:lines:1-2',
      'bad:target:syntax',
      '',
    ];

    const takeJson = JSON.stringify(take);
    const codeJson = JSON.stringify(codeMap);

    for (const raw of rawTargets) {
      const tsParsed = parseTarget(raw);
      const rustParsed = JSON.parse(wasm.parseTargetJson(raw));
      expectDeepClose(rustParsed, tsParsed ?? null, `parseTarget(${raw})`);

      if (tsParsed) {
        expect(wasm.formatTargetJson(JSON.stringify(tsParsed))).toBe(formatTarget(tsParsed));
        expect(wasm.describeTargetJson(JSON.stringify(raw), codeJson)).toBe(
          describeTarget(raw, codeMap),
        );
        expectDeepClose(
          JSON.parse(wasm.resolveTargetJson(takeJson, JSON.stringify(raw), 500)),
          resolveTarget(take, raw, 500) ?? null,
          `resolveTarget(${raw})`,
        );
      }
    }

    // Multi-target union resolution + description
    const unionTarget = ['left:lines:10-12', 'right:lines:1-2'];
    expect(wasm.describeTargetJson(JSON.stringify(unionTarget), codeJson)).toBe(
      describeTarget(unionTarget, codeMap),
    );
    expectDeepClose(
      JSON.parse(wasm.resolveTargetJson(takeJson, JSON.stringify(unionTarget), 500)),
      resolveTarget(take, unionTarget, 500),
      'resolveTarget(union)',
    );

    // Hit testing (single surface & multi-pane)
    const view = {
      crop: { x: 0, y: 0, width: take.media.width, height: take.media.height },
      viewport: { x: 0, y: 0, width: 1280, height: 720 },
    };
    const viewJson = JSON.stringify(view);
    for (const [cx, cy] of [
      [0.06 * 1280, 0.22 * 720],
      [0.12 * 1280, 0.22 * 720],
      [0.6 * 1280, 0.27 * 720],
      [0.92 * 1280, 0.32 * 720],
      [0.5 * 1280, 0.9 * 720],
    ] as const) {
      expectDeepClose(
        JSON.parse(wasm.hitTestCodeCursorJson(JSON.stringify(leftPane), takeJson, viewJson, cx, cy)),
        hitTestCodeCursor(leftPane, take, view, cx, cy) ?? null,
        `hitTestCodeCursor(${cx},${cy})`,
      );
      expectDeepClose(
        JSON.parse(wasm.hitTestCodePanesJson(codeJson, takeJson, viewJson, cx, cy)),
        hitTestCodePanes(codeMap, take, view, cx, cy) ?? null,
        `hitTestCodePanes(${cx},${cy})`,
      );
    }
  });

  it('matches legacy v1 take translation and manifest summarization', () => {
    const legacyManifest = {
      schemaVersion: 1,
      buildTarget: 'internal-preview',
      vsixSha256: 'b'.repeat(64),
      vscodeVersion: '1.100.0',
      copilotVersion: '0.26.0',
      modelId: 'claude-sonnet',
      media: 'capture.mp4',
      width: 1280,
      height: 720,
      deviceScaleFactor: 2,
      durationMs: 4200,
      fps: 30,
    };
    const legacyEvents = [
      { schemaVersion: 1, event: 'prompt-submitted', tMs: 0, meta: {} },
      { schemaVersion: 1, event: 'cdp-click', tMs: 800, meta: { x: 0.5, y: 0.5 } },
      { schemaVersion: 1, event: 'latency-start', tMs: 1200, meta: { kind: 'network' } },
      { schemaVersion: 1, event: 'latency-end', tMs: 2400, meta: {} },
      { schemaVersion: 1, event: 'verified', tMs: 3900, meta: {} },
    ];
    const legacyBounds = [
      { schemaVersion: 1, tMs: 0, boxes: { button: { x: 0.4, y: 0.4, width: 0.2, height: 0.1 } } },
    ];
    const fallbackRecordedAt = '2026-04-01T12:00:00.000Z';

    const tsTake = parseTakeFiles({
      manifest: legacyManifest,
      events: legacyEvents,
      bounds: legacyBounds,
      recordedAt: fallbackRecordedAt,
    });
    const rustTake = JSON.parse(
      wasm.parseTakeFilesJson(
        JSON.stringify({
          manifest: legacyManifest,
          events: legacyEvents,
          bounds: legacyBounds,
          recordedAt: fallbackRecordedAt,
        }),
      ),
    );
    expectDeepClose(rustTake, tsTake, 'parseTakeFiles(v1)');

    const tsSummary = summarizeTakeManifest(
      legacyManifest,
      'blob@v1',
      'blob-setup',
      fallbackRecordedAt,
    );
    const rustSummary = JSON.parse(
      wasm.summarizeTakeManifestJson(
        JSON.stringify(legacyManifest),
        'blob@v1',
        'blob-setup',
        fallbackRecordedAt,
      ),
    );
    expectDeepClose(rustSummary, tsSummary, 'summarizeTakeManifest(v1)');
  });

  it('produces structural OverlayScene + SVG parity with real variable Geist HVAR metrics', async () => {
    const { cut, takes } = await sampleFixture();
    const clip0 = cut.clips[0];
    requireValue(clip0, 'Missing clip 0');
    clip0.chapter = {
      title: 'Shape pacing and focus',
      subtitle: 'Adjust spotlights, captions, and 4x idle compression without re-recording.',
      durationMs: 900,
    };
    const clip1 = structuredClone(clip0);
    clip1.chapter = { title: 'Export at 2x Retina', durationMs: 800 };
    cut.clips.push(clip1);

    const cutJson = JSON.stringify(cut);
    const takesJson = JSON.stringify(takes);
    const tsComp = compose(cut, takes);
    const rustComp = new wasm.WasmComposition(cutJson, takesJson);

    try {
      // 1. Multi-chapter opening card state (with chapter outline + subtitle)
      const t0 = 400;
      const tsFrame0 = tsComp.frameAt(t0);
      const tsLayout0 = overlayLayout(tsFrame0);
      const tsSvg0 = renderOverlay(tsFrame0, tsLayout0, 'w0');
      const rustSvg0 = rustComp.renderOverlayAt(t0, 'w0', 'c0');
      const rustLayout0 = JSON.parse(wasm.overlayLayoutJson(JSON.stringify(tsFrame0)));

      expect(rustSvg0).toContain('id="w0"');
      expect(tsSvg0).toContain('id="w0"');
      expect(rustSvg0).toContain('data-field="chapter"');
      expect(rustSvg0).toContain('data-field="subtitle"');
      expect(rustSvg0).toContain('data-state="current"');
      expect(rustSvg0).toContain('data-state="upcoming"');
      expect(rustSvg0).toContain('data-clip-index="1"');
      expect(tsSvg0).toContain('data-field="chapter"');
      const expectedBoundaryWidth = Math.min(
        960,
        wasm.measureGeistPx(tsLayout0.boundary.text, tsLayout0.size, 550, 0) + tsLayout0.size * 2,
      );
      expect(rustLayout0.width).toBeCloseTo(expectedBoundaryWidth, 6);
      expect(rustLayout0.gutter).toBe(tsLayout0.gutter);
      expect(rustLayout0.scale).toBeCloseTo(tsLayout0.scale, 9);
      expect(rustLayout0.chapter.text).toBe(tsLayout0.chapter.text);
      expect(rustLayout0.boundary.text).toBe(tsLayout0.boundary.text);
      expect(rustLayout0.rows?.length).toBe(tsLayout0.rows?.length);

      // 2. Active scene with spotlight + caption + accelerated badge
      for (const t of [1500, 2600, 3500]) {
        const tsFrame = tsComp.frameAt(t);
        const rustSvg = rustComp.renderOverlayAt(t, 'wash-s', 'clip-s');
        const rustLayout = JSON.parse(wasm.overlayLayoutJson(JSON.stringify(tsFrame)));
        const tsLayout = overlayLayout(tsFrame);

        expect(rustLayout.caption.text).toBe(tsLayout.caption.text);
        if (tsFrame.caption) {
          expect(rustSvg).toContain('data-field="caption"');
        }
        if (tsFrame.spotlight) {
          expect(rustSvg).toContain('id="clip-s"');
          expect(rustSvg).toContain('fill="black"');
        }
        if (tsFrame.rate > 1) {
          expect(rustSvg).toContain(`${tsFrame.rate}×`);
        }
      }

      // 3. Real variable Geist HVAR metrics distinguish variable weights and glyph widths
      const thinWidth = wasm.measureGeistPx('Shape pacing and focus', 46, 430, -0.025);
      const boldWidth = wasm.measureGeistPx('Shape pacing and focus', 46, 630, -0.025);
      expect(boldWidth).toBeGreaterThan(thinWidth + 1.0);

      const narrowGlyphs = wasm.measureGeistPx('iiiiiiiiii', 24, 430, 0);
      const wideGlyphs = wasm.measureGeistPx('WWWWWWWWWW', 24, 430, 0);
      expect(wideGlyphs).toBeGreaterThan(narrowGlyphs * 3.0);

      // 4. Studio UI textLimits stay aligned with core/Rust validator limits
      expect(studioTextLimits).toEqual(textLimits);

      // 5. Cut validator accepts code targets for panes named "lines"
      const linesPaneCut = structuredClone(cut);
      linesPaneCut.clips[0]!.spotlights = [{ startMs: 0, endMs: 500, target: 'lines:lines:1' }];
      const parsedLinesCut = JSON.parse(wasm.parseCutJson(JSON.stringify(linesPaneCut))) as CutManifest;
      expect(parsedLinesCut.clips[0]?.spotlights[0]?.target).toBe('lines:lines:1');
    } finally {
      rustComp.free();
    }
  });
});
