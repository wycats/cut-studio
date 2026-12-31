//! Pure Cut Studio engine: Evidence v2 and Cut v1 schemas, exact 30 fps tick
//! composition, target and geometry projection, WebVTT formatting, and typed
//! `OverlayScene` layout backed by embedded variable Geist font metrics.

pub mod captions;
pub mod clips;
pub mod composition;
pub mod constants;
pub mod cut;
pub mod error;
pub mod evidence;
pub mod font_metrics;
pub mod geometry;
pub mod legacy_v1;
pub mod overlay;
pub mod targets;
pub mod time;

pub use captions::{format_webvtt, webvtt};
pub use clips::{initial_clip, scene_title};
pub use composition::{
    ActiveSpotlight, CaptionCue, ChapterItem, ChapterState, Composition, CompositionDiagnostic,
    EvaluationMode, MixedBuildDiagnostic, OutputSpec, PresentationEditable, PressRingState,
    RealtimeOverrideDiagnostic, ResolvedClip, ResolvedPresentation, SourcePosition,
    TimelineFrameState, chapter_outline, compose, evaluate_cut_at, layout, resolve_presentation,
    take_for, validate_cut,
};
pub use constants::{
    CANVAS_HEIGHT, CANVAS_WIDTH, COMPRESSION_RATE, COMPRESSION_RATES, FPS, TEXT_LIMIT_BOUNDARY,
    TEXT_LIMIT_CAPTION, TEXT_LIMIT_CHAPTER_SUBTITLE, TEXT_LIMIT_CHAPTER_TITLE, TICKS_PER_FRAME,
    TICKS_PER_MS, format_speed_rate, ticks_per_compressed_ms,
};
pub use cut::{
    AnchorSpan, CaptionSpan, ChapterCard, Clip, CompressionSpan, CutManifest, Interval,
    StudioProject,
};
pub use error::{CoreError, Result};
pub use evidence::{
    BoundFrame, BuildInfo, CodeLine, CodeMap, CodeSurface, CodeSymbol, DisclosurePolicy,
    EvidenceEvent, Media, MediaScale, MultiCodeMap, PacingPolicy, PaletteId, PresentationPolicy,
    ProducerInfo, Provenance, Rect, SingleCodeMap, StillFile, StillMedia, Take, TakeBadge,
    TakeBadgeTone, TakeManifestV2, TakeSummary, Takes, TargetValue, VideoMedia, badges_for_take,
    media_duration_ms, media_duration_ticks, media_exact_duration_ms, media_frame_count,
    merge_presentation_policy,
};
pub use font_metrics::{GEIST_WOFF2, GeistMetrics};
pub use geometry::{
    CanvasRect, NormalizedRect, PixelRect, ProjectionView, compute_geometry, ease_in_out_cubic,
    ease_out_cubic, envelope, project,
};
pub use legacy_v1::{
    LegacyTake, LegacyTakeBoundFrame, LegacyTakeCodeMap, LegacyTakeEvent, LegacyTakeProvenance,
    PREVIEW_LABEL, parse_take_files, summarize_take_manifest, translate_v1_take,
};
pub use overlay::{
    BoundaryPill, CaptionOverlay, LabelMetrics, LayoutRowMetrics, OpeningCard, OpeningMarker,
    OpeningRow, OverlayLayoutMetrics, OverlayScene, PaletteColors, PressRingOverlay, RadialWash,
    RoundedRect, SUBTITLE_LEADING, SpotlightOverlay, SvgProjectionOptions, TextAnchor, TextRun,
    build_overlay_scene, overlay_layout, palette_colors, project_overlay_svg, render_overlay,
};
pub use targets::{
    CodeCursor, CodePaneEntry, CodePaneHit, CodePosition, LineRangeTarget, ResolvedTarget, Target,
    add_target, box_at, code_lines_box, code_panes, code_range_boxes, code_surface_for,
    compact_targets, describe_target, format_line_target, format_target, hit_test_code_cursor,
    hit_test_code_panes, parse_line_target, parse_target, remove_target, resolve_target,
    target_box_at, target_boxes_at, target_list, union_rects,
};
pub use time::{
    MappedSourceTime, ProtectedWindow, TakeMarker, TrackKey, TrimLimits, available_latency,
    clip_output_ticks, clip_source_duration_ms, clip_source_duration_ticks,
    clip_source_exact_duration_ms, contains_interval, editable_trim_limits, interval_at_playhead,
    latency_windows, output_to_source, overridden_realtime_reasons, protected_windows,
    resize_still_clip, settled_opening_time, source_to_output, still_duration_floor_ms,
    take_markers,
};
