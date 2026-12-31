/* tslint:disable */
/* eslint-disable */

export class WasmComposition {
  free(): void;
  [Symbol.dispose](): void;
  clipsJson(): string;
  durationMs(): number;
  captionsJson(): string;
  frameAtJson(output_time_ms: number): string;
  durationTicks(): number;
  sourceAtJson(output_time_ms: number): string;
  diagnosticsJson(): string;
  outputSpecJson(): string;
  renderOverlayAt(output_time_ms: number, wash_id?: string | null, clip_id?: string | null): string;
  frameAtIndexJson(index: number): string;
  frameAtSettledJson(output_time_ms: number): string;
  overlaySceneAtJson(output_time_ms: number): string;
  constructor(cut_json: string, takes_json: string);
  webVtt(): string;
  outputAt(clip_index: number, source_ms: number): number;
}

export function availableLatencyJson(windows_json: string, active_json: string): string;

export function boxAtJson(frames_json: string, target: string, t: number): string;

export function buildOverlaySceneJson(frame_json: string): string;

export function chapterOutlineJson(cut_json: string, current: number, title: string): string;

export function codeLinesBoxJson(surface_json: string, start_line: number, end_line: number): string;

export function codeRangeBoxesJson(surface_json: string, range_json: string): string;

export function describeTargetJson(target_json: string, code_json?: string | null): string;

export function editableTrimLimitsJson(clip_json: string, take_json: string, track: string, index: number): string;

export function evaluateCutAtJson(cut_json: string, takes_json: string, output_time_ms: number): string;

export function formatLineTarget(start_line: number, end_line: number, start_col?: number | null, end_col?: number | null, pane?: string | null): string;

export function formatTargetJson(target_json: string): string;

export function hitTestCodeCursorJson(surface_json: string, take_json: string, view_json: string, canvas_x: number, canvas_y: number): string;

export function hitTestCodePanesJson(code_json: string, take_json: string, view_json: string, canvas_x: number, canvas_y: number): string;

export function initialClipJson(pin: string, take_json: string, title?: string | null): string;

export function latencyWindowsJson(events_json: string): string;

export function layoutJson(cut_json: string, takes_json: string): string;

export function measureGeistPx(text: string, font_size: number, weight: number, tracking_em: number): number;

export function outputToSourceJson(clip_json: string, local_ms: number): string;

export function overlayLayoutJson(frame_json: string): string;

export function overriddenRealtimeReasonsJson(span_json: string, windows_json: string): string;

export function parseBoundFrameJson(raw: string): string;

export function parseClipJson(raw: string): string;

export function parseCodeMapJson(raw: string): string;

export function parseCutJson(raw: string): string;

export function parseEvidenceEventJson(raw: string): string;

export function parseLineTargetJson(raw: string): string;

export function parseProjectJson(raw: string): string;

export function parseTakeFilesJson(raw: string): string;

export function parseTakeJson(raw: string): string;

export function parseTakeManifestJson(raw: string): string;

export function parseTakeSummariesJson(raw: string): string;

export function parseTargetJson(raw: string): string;

export function projectOverlaySvgJson(scene_json: string, wash_id?: string | null, clip_id?: string | null): string;

export function projectRectJson(rect_json: string, take_json: string, view_json: string): string;

export function protectedWindowsJson(events_json: string, take_duration_ms?: number | null): string;

export function renderOverlayWithLayoutJson(frame_json: string, wash_id?: string | null, clip_id?: string | null): string;

export function resizeStillClipJson(clip_json: string, duration_ms: number): string;

export function resolvePresentationJson(clip_json: string, take_json: string): string;

export function resolveTargetJson(take_json: string, target_json: string, t: number): string;

export function sourceToOutputJson(clip_json: string, source_ms: number): number;

export function stillDurationFloorMsJson(clip_json: string): number;

export function summarizeTakeManifestJson(raw_manifest_json: string, pin: string, scene: string, fallback_recorded_at: string): string;

export function takeMarkersJson(take_json: string): string;

export function targetBoxAtJson(take_json: string, target_json: string, t: number): string;

export function validateCutJson(cut_json: string, takes_json: string): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
  readonly memory: WebAssembly.Memory;
  readonly __wbg_wasmcomposition_free: (a: number, b: number) => void;
  readonly availableLatencyJson: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly boxAtJson: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
  readonly buildOverlaySceneJson: (a: number, b: number, c: number) => void;
  readonly chapterOutlineJson: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
  readonly codeLinesBoxJson: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly codeRangeBoxesJson: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly describeTargetJson: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly editableTrimLimitsJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
  readonly evaluateCutAtJson: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
  readonly formatLineTarget: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
  readonly formatTargetJson: (a: number, b: number, c: number) => void;
  readonly hitTestCodeCursorJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly hitTestCodePanesJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly initialClipJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
  readonly latencyWindowsJson: (a: number, b: number, c: number) => void;
  readonly layoutJson: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly measureGeistPx: (a: number, b: number, c: number, d: number, e: number) => number;
  readonly outputToSourceJson: (a: number, b: number, c: number, d: number) => void;
  readonly overlayLayoutJson: (a: number, b: number, c: number) => void;
  readonly overriddenRealtimeReasonsJson: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly parseBoundFrameJson: (a: number, b: number, c: number) => void;
  readonly parseClipJson: (a: number, b: number, c: number) => void;
  readonly parseCodeMapJson: (a: number, b: number, c: number) => void;
  readonly parseCutJson: (a: number, b: number, c: number) => void;
  readonly parseEvidenceEventJson: (a: number, b: number, c: number) => void;
  readonly parseLineTargetJson: (a: number, b: number, c: number) => void;
  readonly parseProjectJson: (a: number, b: number, c: number) => void;
  readonly parseTakeFilesJson: (a: number, b: number, c: number) => void;
  readonly parseTakeJson: (a: number, b: number, c: number) => void;
  readonly parseTakeManifestJson: (a: number, b: number, c: number) => void;
  readonly parseTakeSummariesJson: (a: number, b: number, c: number) => void;
  readonly parseTargetJson: (a: number, b: number, c: number) => void;
  readonly projectOverlaySvgJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
  readonly projectRectJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
  readonly protectedWindowsJson: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly renderOverlayWithLayoutJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
  readonly resizeStillClipJson: (a: number, b: number, c: number, d: number) => void;
  readonly resolvePresentationJson: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly resolveTargetJson: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
  readonly sourceToOutputJson: (a: number, b: number, c: number, d: number) => void;
  readonly stillDurationFloorMsJson: (a: number, b: number, c: number) => void;
  readonly summarizeTakeManifestJson: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => void;
  readonly takeMarkersJson: (a: number, b: number, c: number) => void;
  readonly targetBoxAtJson: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
  readonly validateCutJson: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmcomposition_captionsJson: (a: number, b: number) => void;
  readonly wasmcomposition_clipsJson: (a: number, b: number) => void;
  readonly wasmcomposition_diagnosticsJson: (a: number, b: number) => void;
  readonly wasmcomposition_durationMs: (a: number) => number;
  readonly wasmcomposition_durationTicks: (a: number) => number;
  readonly wasmcomposition_frameAtIndexJson: (a: number, b: number, c: number) => void;
  readonly wasmcomposition_frameAtJson: (a: number, b: number, c: number) => void;
  readonly wasmcomposition_frameAtSettledJson: (a: number, b: number, c: number) => void;
  readonly wasmcomposition_new: (a: number, b: number, c: number, d: number, e: number) => void;
  readonly wasmcomposition_outputAt: (a: number, b: number, c: number, d: number) => void;
  readonly wasmcomposition_outputSpecJson: (a: number, b: number) => void;
  readonly wasmcomposition_overlaySceneAtJson: (a: number, b: number, c: number) => void;
  readonly wasmcomposition_renderOverlayAt: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => void;
  readonly wasmcomposition_sourceAtJson: (a: number, b: number, c: number) => void;
  readonly wasmcomposition_webVtt: (a: number, b: number) => void;
  readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
  readonly __wbindgen_export: (a: number, b: number) => number;
  readonly __wbindgen_export2: (a: number, b: number, c: number, d: number) => number;
  readonly __wbindgen_export3: (a: number, b: number, c: number) => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
* Instantiates the given `module`, which can either be bytes or
* a precompiled `WebAssembly.Module`.
*
* @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
*
* @returns {InitOutput}
*/
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
* If `module_or_path` is {RequestInfo} or {URL}, makes a request and
* for everything else, calls `WebAssembly.instantiate` directly.
*
* @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
*
* @returns {Promise<InitOutput>}
*/
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
