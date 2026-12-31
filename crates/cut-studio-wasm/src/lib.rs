use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

use cut_studio_core::{
    BoundFrame, Clip, CodeMap, CodeSurface, Composition, CutManifest, EvidenceEvent, GeistMetrics,
    Interval, LineRangeTarget, NormalizedRect, OverlayLayoutMetrics, OverlayScene, ProjectionView,
    ProtectedWindow, SingleCodeMap, StudioProject, SvgProjectionOptions, Take, TakeManifestV2,
    TakeSummary, Takes, Target, TargetValue, TrackKey, available_latency, box_at,
    build_overlay_scene, chapter_outline, code_lines_box, code_range_boxes, compose,
    describe_target, editable_trim_limits, evaluate_cut_at, format_line_target, format_target,
    hit_test_code_cursor, hit_test_code_panes, initial_clip, latency_windows, layout,
    output_to_source, overlay_layout, overridden_realtime_reasons, parse_line_target,
    parse_take_files, parse_target, project, project_overlay_svg, protected_windows,
    render_overlay, resize_still_clip, resolve_presentation, resolve_target, source_to_output,
    still_duration_floor_ms, summarize_take_manifest, take_markers, target_box_at, validate_cut,
    webvtt,
};

fn to_js_err(err: impl std::fmt::Display) -> JsValue {
    JsValue::from_str(&err.to_string())
}

fn from_json<T: serde::de::DeserializeOwned>(raw: &str) -> Result<T, JsValue> {
    serde_json::from_str(raw).map_err(to_js_err)
}

fn to_json<T: serde::Serialize>(val: &T) -> Result<String, JsValue> {
    serde_json::to_string(val).map_err(to_js_err)
}

/// Stateful compiled composition handle for 60 fps scrubbing in Studio UI without
/// re-parsing `cut` and `takes` on every frame evaluation.
#[wasm_bindgen]
pub struct WasmComposition {
    inner: Composition,
}

#[wasm_bindgen]
impl WasmComposition {
    #[wasm_bindgen(constructor)]
    pub fn new(cut_json: &str, takes_json: &str) -> Result<WasmComposition, JsValue> {
        let mut cut: CutManifest = from_json(cut_json)?;
        cut.normalize().map_err(to_js_err)?;
        let mut takes: Takes = from_json(takes_json)?;
        for take in takes.values_mut() {
            take.normalize().map_err(to_js_err)?;
        }
        let inner = compose(&cut, &takes).map_err(to_js_err)?;
        Ok(WasmComposition { inner })
    }

    #[wasm_bindgen(js_name = durationMs)]
    pub fn duration_ms(&self) -> f64 {
        self.inner.duration_ms
    }

    #[wasm_bindgen(js_name = durationTicks)]
    pub fn duration_ticks(&self) -> f64 {
        self.inner.duration_ticks as f64
    }

    #[wasm_bindgen(js_name = outputSpecJson)]
    pub fn output_spec_json(&self) -> Result<String, JsValue> {
        to_json(&self.inner.output)
    }

    #[wasm_bindgen(js_name = diagnosticsJson)]
    pub fn diagnostics_json(&self) -> Result<String, JsValue> {
        to_json(&self.inner.diagnostics)
    }

    #[wasm_bindgen(js_name = clipsJson)]
    pub fn clips_json(&self) -> Result<String, JsValue> {
        to_json(&self.inner.clips)
    }

    #[wasm_bindgen(js_name = frameAtJson)]
    pub fn frame_at_json(&self, output_time_ms: f64) -> Result<String, JsValue> {
        let state = self.inner.frame_at(output_time_ms).map_err(to_js_err)?;
        to_json(&state)
    }

    #[wasm_bindgen(js_name = frameAtSettledJson)]
    pub fn frame_at_settled_json(&self, output_time_ms: f64) -> Result<String, JsValue> {
        let state = self
            .inner
            .frame_at_settled(output_time_ms)
            .map_err(to_js_err)?;
        to_json(&state)
    }

    #[wasm_bindgen(js_name = frameAtIndexJson)]
    pub fn frame_at_index_json(&self, index: u32) -> Result<String, JsValue> {
        let state = self
            .inner
            .frame_at_index(u64::from(index))
            .map_err(to_js_err)?;
        to_json(&state)
    }

    #[wasm_bindgen(js_name = outputAt)]
    pub fn output_at(&self, clip_index: usize, source_ms: f64) -> Result<f64, JsValue> {
        self.inner
            .output_at(clip_index, source_ms)
            .map_err(to_js_err)
    }

    #[wasm_bindgen(js_name = sourceAtJson)]
    pub fn source_at_json(&self, output_time_ms: f64) -> Result<String, JsValue> {
        let pos = self.inner.source_at(output_time_ms).map_err(to_js_err)?;
        to_json(&pos)
    }

    #[wasm_bindgen(js_name = captionsJson)]
    pub fn captions_json(&self) -> Result<String, JsValue> {
        to_json(&self.inner.captions())
    }

    #[wasm_bindgen(js_name = webVtt)]
    pub fn web_vtt(&self) -> String {
        webvtt(&self.inner)
    }

    #[wasm_bindgen(js_name = overlaySceneAtJson)]
    pub fn overlay_scene_at_json(&self, output_time_ms: f64) -> Result<String, JsValue> {
        let frame = self.inner.frame_at(output_time_ms).map_err(to_js_err)?;
        to_json(&build_overlay_scene(&frame))
    }

    #[wasm_bindgen(js_name = renderOverlayAt)]
    pub fn render_overlay_at(
        &self,
        output_time_ms: f64,
        wash_id: Option<String>,
        clip_id: Option<String>,
    ) -> Result<String, JsValue> {
        let frame = self.inner.frame_at(output_time_ms).map_err(to_js_err)?;
        let defaults = SvgProjectionOptions::default();
        let options = SvgProjectionOptions {
            wash_id: wash_id.unwrap_or(defaults.wash_id),
            clip_id: clip_id.unwrap_or(defaults.clip_id),
        };
        Ok(render_overlay(&frame, &options))
    }
}

#[wasm_bindgen(js_name = parseCutJson)]
pub fn parse_cut_json(raw: &str) -> Result<String, JsValue> {
    let mut cut: CutManifest = from_json(raw)?;
    cut.normalize().map_err(to_js_err)?;
    to_json(&cut)
}

#[wasm_bindgen(js_name = parseClipJson)]
pub fn parse_clip_json(raw: &str) -> Result<String, JsValue> {
    let mut clip: Clip = from_json(raw)?;
    clip.normalize().map_err(to_js_err)?;
    to_json(&clip)
}

#[wasm_bindgen(js_name = parseTakeManifestJson)]
pub fn parse_take_manifest_json(raw: &str) -> Result<String, JsValue> {
    let mut manifest: TakeManifestV2 = from_json(raw)?;
    manifest.normalize().map_err(to_js_err)?;
    to_json(&manifest)
}

#[wasm_bindgen(js_name = parseEvidenceEventJson)]
pub fn parse_evidence_event_json(raw: &str) -> Result<String, JsValue> {
    let mut event: EvidenceEvent = from_json(raw)?;
    event.normalize().map_err(to_js_err)?;
    to_json(&event)
}

#[wasm_bindgen(js_name = parseCodeMapJson)]
pub fn parse_code_map_json(raw: &str) -> Result<String, JsValue> {
    let mut code: CodeMap = from_json(raw)?;
    code.normalize().map_err(to_js_err)?;
    to_json(&code)
}

#[wasm_bindgen(js_name = parseTakeJson)]
pub fn parse_take_json(raw: &str) -> Result<String, JsValue> {
    let mut take: Take = from_json(raw)?;
    take.normalize().map_err(to_js_err)?;
    to_json(&take)
}

#[wasm_bindgen(js_name = parseProjectJson)]
pub fn parse_project_json(raw: &str) -> Result<String, JsValue> {
    let mut project: StudioProject = from_json(raw)?;
    project.normalize().map_err(to_js_err)?;
    to_json(&project)
}

#[wasm_bindgen(js_name = parseTakeSummariesJson)]
pub fn parse_take_summaries_json(raw: &str) -> Result<String, JsValue> {
    let summaries: Vec<TakeSummary> = from_json(raw)?;
    to_json(&summaries)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ParseTakeFilesInput {
    manifest: serde_json::Value,
    events: Vec<serde_json::Value>,
    bounds: Vec<serde_json::Value>,
    code: Option<serde_json::Value>,
    recorded_at: Option<String>,
}

#[wasm_bindgen(js_name = parseTakeFilesJson)]
pub fn parse_take_files_json(raw: &str) -> Result<String, JsValue> {
    let input: ParseTakeFilesInput = from_json(raw)?;
    let take = parse_take_files(
        input.manifest,
        input.events,
        input.bounds,
        input.code,
        input.recorded_at.as_deref(),
    )
    .map_err(to_js_err)?;
    to_json(&take)
}

#[wasm_bindgen(js_name = summarizeTakeManifestJson)]
pub fn summarize_take_manifest_json(
    raw_manifest_json: &str,
    pin: &str,
    scene: &str,
    fallback_recorded_at: &str,
) -> Result<String, JsValue> {
    let raw: serde_json::Value = from_json(raw_manifest_json)?;
    let summary =
        summarize_take_manifest(raw, pin, scene, fallback_recorded_at).map_err(to_js_err)?;
    to_json(&summary)
}

#[wasm_bindgen(js_name = initialClipJson)]
pub fn initial_clip_json(
    pin: &str,
    take_json: &str,
    title: Option<String>,
) -> Result<String, JsValue> {
    let mut take: Take = from_json(take_json)?;
    take.normalize().map_err(to_js_err)?;
    let clip = initial_clip(pin, &take, title.as_deref()).map_err(to_js_err)?;
    to_json(&clip)
}

#[wasm_bindgen(js_name = validateCutJson)]
pub fn validate_cut_json(cut_json: &str, takes_json: &str) -> Result<(), JsValue> {
    let mut cut: CutManifest = from_json(cut_json)?;
    cut.normalize().map_err(to_js_err)?;
    let mut takes: Takes = from_json(takes_json)?;
    for take in takes.values_mut() {
        take.normalize().map_err(to_js_err)?;
    }
    validate_cut(&cut, &takes).map_err(to_js_err)
}

#[wasm_bindgen(js_name = layoutJson)]
pub fn layout_json(cut_json: &str, takes_json: &str) -> Result<String, JsValue> {
    let cut: CutManifest = from_json(cut_json)?;
    let takes: Takes = from_json(takes_json)?;
    let summary = layout(&cut, &takes).map_err(to_js_err)?;
    to_json(&summary)
}

#[wasm_bindgen(js_name = evaluateCutAtJson)]
pub fn evaluate_cut_at_json(
    cut_json: &str,
    takes_json: &str,
    output_time_ms: f64,
) -> Result<String, JsValue> {
    let cut: CutManifest = from_json(cut_json)?;
    let takes: Takes = from_json(takes_json)?;
    let state = evaluate_cut_at(&cut, &takes, output_time_ms).map_err(to_js_err)?;
    to_json(&state)
}

#[wasm_bindgen(js_name = buildOverlaySceneJson)]
pub fn build_overlay_scene_json(frame_json: &str) -> Result<String, JsValue> {
    let frame = from_json(frame_json)?;
    to_json(&build_overlay_scene(&frame))
}

#[wasm_bindgen(js_name = overlayLayoutJson)]
pub fn overlay_layout_json(frame_json: &str) -> Result<String, JsValue> {
    let frame = from_json(frame_json)?;
    to_json(&overlay_layout(&frame))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RenderedOverlayWithLayout {
    svg: String,
    layout: OverlayLayoutMetrics,
}

#[wasm_bindgen(js_name = renderOverlayWithLayoutJson)]
pub fn render_overlay_with_layout_json(
    frame_json: &str,
    wash_id: Option<String>,
    clip_id: Option<String>,
) -> Result<String, JsValue> {
    let frame = from_json(frame_json)?;
    let scene = build_overlay_scene(&frame);
    let defaults = SvgProjectionOptions::default();
    let options = SvgProjectionOptions {
        wash_id: wash_id.unwrap_or(defaults.wash_id),
        clip_id: clip_id.unwrap_or(defaults.clip_id),
    };
    let svg = project_overlay_svg(&scene, &options);
    to_json(&RenderedOverlayWithLayout {
        svg,
        layout: scene.layout_metrics,
    })
}

#[wasm_bindgen(js_name = projectOverlaySvgJson)]
pub fn project_overlay_svg_json(
    scene_json: &str,
    wash_id: Option<String>,
    clip_id: Option<String>,
) -> Result<String, JsValue> {
    let scene: OverlayScene = from_json(scene_json)?;
    let defaults = SvgProjectionOptions::default();
    let options = SvgProjectionOptions {
        wash_id: wash_id.unwrap_or(defaults.wash_id),
        clip_id: clip_id.unwrap_or(defaults.clip_id),
    };
    Ok(project_overlay_svg(&scene, &options))
}

#[wasm_bindgen(js_name = editableTrimLimitsJson)]
pub fn editable_trim_limits_json(
    clip_json: &str,
    take_json: &str,
    track: &str,
    index: usize,
) -> Result<String, JsValue> {
    let clip: Clip = from_json(clip_json)?;
    let take: Take = from_json(take_json)?;
    let track_key: TrackKey = from_json(&format!("\"{track}\""))?;
    let limits = editable_trim_limits(&clip, &take, track_key, index).map_err(to_js_err)?;
    to_json(&limits)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IntervalLike {
    start_ms: u64,
    end_ms: u64,
}

impl From<IntervalLike> for Interval {
    fn from(v: IntervalLike) -> Self {
        Interval {
            start_ms: v.start_ms,
            end_ms: v.end_ms,
        }
    }
}

#[wasm_bindgen(js_name = availableLatencyJson)]
pub fn available_latency_json(windows_json: &str, active_json: &str) -> Result<String, JsValue> {
    let windows: Vec<Interval> = from_json::<Vec<IntervalLike>>(windows_json)?
        .into_iter()
        .map(Into::into)
        .collect();
    let active: Vec<Interval> = from_json::<Vec<IntervalLike>>(active_json)?
        .into_iter()
        .map(Into::into)
        .collect();
    to_json(&available_latency(&windows, &active))
}

#[wasm_bindgen(js_name = latencyWindowsJson)]
pub fn latency_windows_json(events_json: &str) -> Result<String, JsValue> {
    let events: Vec<EvidenceEvent> = from_json(events_json)?;
    to_json(&latency_windows(&events))
}

#[wasm_bindgen(js_name = protectedWindowsJson)]
pub fn protected_windows_json(
    events_json: &str,
    take_duration_ms: Option<f64>,
) -> Result<String, JsValue> {
    let events: Vec<EvidenceEvent> = from_json(events_json)?;
    to_json(&protected_windows(
        &events,
        take_duration_ms.map(|v| v as u64),
    ))
}

#[wasm_bindgen(js_name = takeMarkersJson)]
pub fn take_markers_json(take_json: &str) -> Result<String, JsValue> {
    let take: Take = from_json(take_json)?;
    to_json(&take_markers(&take))
}

#[wasm_bindgen(js_name = stillDurationFloorMsJson)]
pub fn still_duration_floor_ms_json(clip_json: &str) -> Result<f64, JsValue> {
    let clip: Clip = from_json(clip_json)?;
    Ok(still_duration_floor_ms(&clip) as f64)
}

#[wasm_bindgen(js_name = resizeStillClipJson)]
pub fn resize_still_clip_json(clip_json: &str, duration_ms: f64) -> Result<String, JsValue> {
    let mut clip: Clip = from_json(clip_json)?;
    resize_still_clip(&mut clip, duration_ms as u64).map_err(to_js_err)?;
    to_json(&clip)
}

#[wasm_bindgen(js_name = sourceToOutputJson)]
pub fn source_to_output_json(clip_json: &str, source_ms: f64) -> Result<f64, JsValue> {
    let clip: Clip = from_json(clip_json)?;
    Ok(source_to_output(&clip, source_ms))
}

#[wasm_bindgen(js_name = outputToSourceJson)]
pub fn output_to_source_json(clip_json: &str, local_ms: f64) -> Result<String, JsValue> {
    let clip: Clip = from_json(clip_json)?;
    to_json(&output_to_source(&clip, local_ms))
}

#[wasm_bindgen(js_name = resolvePresentationJson)]
pub fn resolve_presentation_json(clip_json: &str, take_json: &str) -> Result<String, JsValue> {
    let clip: Clip = from_json(clip_json)?;
    let take: Take = from_json(take_json)?;
    to_json(&resolve_presentation(&clip, &take))
}

#[wasm_bindgen(js_name = parseTargetJson)]
pub fn parse_target_json(raw: &str) -> Result<String, JsValue> {
    to_json(&parse_target(raw))
}

#[wasm_bindgen(js_name = formatTargetJson)]
pub fn format_target_json(target_json: &str) -> Result<String, JsValue> {
    let target: Target = from_json(target_json)?;
    Ok(format_target(&target))
}

#[wasm_bindgen(js_name = describeTargetJson)]
pub fn describe_target_json(
    target_json: &str,
    code_json: Option<String>,
) -> Result<String, JsValue> {
    let target: TargetValue = from_json(target_json)?;
    let code: Option<CodeMap> = match code_json {
        Some(raw) => Some(from_json(&raw)?),
        None => None,
    };
    Ok(describe_target(&target, code.as_ref()))
}

#[wasm_bindgen(js_name = resolveTargetJson)]
pub fn resolve_target_json(take_json: &str, target_json: &str, t: f64) -> Result<String, JsValue> {
    let take: Take = from_json(take_json)?;
    let target: TargetValue = from_json(target_json)?;
    to_json(&resolve_target(&take, &target, t))
}

#[derive(Deserialize)]
#[serde(untagged)]
enum SurfaceOrSingle {
    Single(SingleCodeMap),
    Surface(CodeSurface),
}

impl SurfaceOrSingle {
    fn into_surface(self) -> CodeSurface {
        match self {
            SurfaceOrSingle::Single(single) => single.as_surface(),
            SurfaceOrSingle::Surface(surface) => surface,
        }
    }
}

#[wasm_bindgen(js_name = hitTestCodeCursorJson)]
pub fn hit_test_code_cursor_json(
    surface_json: &str,
    take_json: &str,
    view_json: &str,
    canvas_x: f64,
    canvas_y: f64,
) -> Result<String, JsValue> {
    let surface: CodeSurface = from_json::<SurfaceOrSingle>(surface_json)?.into_surface();
    let take: Take = from_json(take_json)?;
    let view: ProjectionView = from_json(view_json)?;
    to_json(&hit_test_code_cursor(
        &surface, &take, view, canvas_x, canvas_y,
    ))
}

#[wasm_bindgen(js_name = hitTestCodePanesJson)]
pub fn hit_test_code_panes_json(
    code_json: &str,
    take_json: &str,
    view_json: &str,
    canvas_x: f64,
    canvas_y: f64,
) -> Result<String, JsValue> {
    let code: CodeMap = from_json(code_json)?;
    let take: Take = from_json(take_json)?;
    let view: ProjectionView = from_json(view_json)?;
    to_json(&hit_test_code_panes(&code, &take, view, canvas_x, canvas_y))
}

#[wasm_bindgen(js_name = parseBoundFrameJson)]
pub fn parse_bound_frame_json(raw: &str) -> Result<String, JsValue> {
    let frame: BoundFrame = from_json(raw)?;
    frame.validate().map_err(to_js_err)?;
    to_json(&frame)
}

#[wasm_bindgen(js_name = measureGeistPx)]
pub fn measure_geist_px(text: &str, font_size: f64, weight: f32, tracking_em: f32) -> f64 {
    GeistMetrics::measure_px(text, font_size, weight, tracking_em)
}

#[wasm_bindgen(js_name = overriddenRealtimeReasonsJson)]
pub fn overridden_realtime_reasons_json(
    span_json: &str,
    windows_json: &str,
) -> Result<String, JsValue> {
    let span: Interval = from_json::<IntervalLike>(span_json)?.into();
    let windows: Vec<ProtectedWindow> = from_json(windows_json)?;
    to_json(&overridden_realtime_reasons(span, &windows))
}

#[wasm_bindgen(js_name = chapterOutlineJson)]
pub fn chapter_outline_json(
    cut_json: &str,
    current: usize,
    title: &str,
) -> Result<String, JsValue> {
    let cut: CutManifest = from_json(cut_json)?;
    to_json(&chapter_outline(&cut, current, title))
}

#[wasm_bindgen(js_name = parseLineTargetJson)]
pub fn parse_line_target_json(raw: &str) -> Result<String, JsValue> {
    to_json(&parse_line_target(raw))
}

#[wasm_bindgen(js_name = formatLineTarget)]
pub fn format_line_target_wasm(
    start_line: u32,
    end_line: u32,
    start_col: Option<u32>,
    end_col: Option<u32>,
    pane: Option<String>,
) -> String {
    format_line_target(start_line, end_line, start_col, end_col, pane.as_deref())
}

#[wasm_bindgen(js_name = boxAtJson)]
pub fn box_at_json(frames_json: &str, target: &str, t: f64) -> Result<String, JsValue> {
    let frames: Vec<BoundFrame> = from_json(frames_json)?;
    to_json(&box_at(&frames, target, t))
}

#[wasm_bindgen(js_name = targetBoxAtJson)]
pub fn target_box_at_json(take_json: &str, target_json: &str, t: f64) -> Result<String, JsValue> {
    let take: Take = from_json(take_json)?;
    let target: TargetValue = from_json(target_json)?;
    to_json(&target_box_at(&take, &target, t))
}

#[wasm_bindgen(js_name = codeLinesBoxJson)]
pub fn code_lines_box_json(
    surface_json: &str,
    start_line: u32,
    end_line: u32,
) -> Result<String, JsValue> {
    let surface: CodeSurface = from_json::<SurfaceOrSingle>(surface_json)?.into_surface();
    to_json(&code_lines_box(&surface, start_line, end_line))
}

#[wasm_bindgen(js_name = codeRangeBoxesJson)]
pub fn code_range_boxes_json(surface_json: &str, range_json: &str) -> Result<String, JsValue> {
    let surface: CodeSurface = from_json::<SurfaceOrSingle>(surface_json)?.into_surface();
    let range: LineRangeTarget = from_json(range_json)?;
    to_json(&code_range_boxes(&surface, &range))
}

#[wasm_bindgen(js_name = projectRectJson)]
pub fn project_rect_json(
    rect_json: &str,
    take_json: &str,
    view_json: &str,
) -> Result<String, JsValue> {
    let rect: NormalizedRect = from_json(rect_json)?;
    let take: Take = from_json(take_json)?;
    let view: ProjectionView = from_json(view_json)?;
    to_json(&project(rect, &take, view))
}
