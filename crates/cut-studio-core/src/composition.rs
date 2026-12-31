use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::constants::{
    CANVAS_HEIGHT, CANVAS_WIDTH, FPS, TICKS_PER_FRAME, TICKS_PER_MS, format_speed_rate,
    serialize_speed_rate,
};
use crate::cut::{Clip, CutManifest, Interval, SpanInterval};
use crate::error::{CoreError, Result};
use crate::evidence::{EvidenceEvent, MediaScale, PacingPolicy, PaletteId, Rect, Take, Takes};
use crate::geometry::{
    CanvasRect, PixelRect, compute_geometry, ease_in_out_cubic, ease_out_cubic, envelope, js_round,
    project,
};
use crate::targets::{resolve_target, union_rects};
use crate::time::{
    ProtectedWindow, clip_output_ticks, clip_source_duration_ms, clip_source_exact_duration_ms,
    contains_interval, latency_windows, output_to_source_ticks, overridden_realtime_reasons,
    protected_windows, snap_ticks, source_to_output, source_to_output_ticks,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChapterState {
    Done,
    Current,
    Upcoming,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChapterItem {
    pub clip_index: usize,
    pub title: String,
    pub state: ChapterState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OutputSpec {
    pub logical_width: u32,
    pub logical_height: u32,
    pub width: u32,
    pub height: u32,
    pub device_scale_factor: MediaScale,
    pub fps: u32,
    pub frame_count: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PresentationEditable {
    pub boundary: bool,
    pub tint: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResolvedPresentation {
    pub boundary: Option<String>,
    pub tint: PaletteId,
    pub editable: PresentationEditable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MixedBuildDiagnostic {
    pub scope: String,
    pub message: String,
    pub clip_indices: Vec<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RealtimeOverrideDiagnostic {
    pub clip_index: usize,
    pub take: String,
    pub span: Interval,
    pub reasons: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "code")]
pub enum CompositionDiagnostic {
    #[serde(rename = "mixed-build")]
    MixedBuild(MixedBuildDiagnostic),
    #[serde(rename = "realtime-override")]
    RealtimeOverride(RealtimeOverrideDiagnostic),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptionCue {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourcePosition {
    pub clip_index: usize,
    pub take: String,
    pub source_ms: f64,
    pub local_ms: f64,
    pub in_chapter: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolvedClip {
    pub clip: Clip,
    pub clip_index: usize,
    pub take: Take,
    pub offset: f64,
    pub end: f64,
    pub offset_ticks: u64,
    pub end_ticks: u64,
    pub duration_ms: f64,
    pub latency_windows: Vec<Interval>,
    pub protected_windows: Vec<ProtectedWindow>,
    pub pacing: PacingPolicy,
    pub presentation: ResolvedPresentation,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PressRingState {
    pub x: f64,
    pub y: f64,
    pub progress: f64,
    pub radius: f64,
    pub opacity: f64,
    pub dot_opacity: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActiveSpotlight {
    pub rects: Vec<CanvasRect>,
    pub opacity: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineFrameState {
    pub clip_index: usize,
    pub take: String,
    pub source_ms: f64,
    pub output_ms: f64,
    #[serde(serialize_with = "serialize_speed_rate")]
    pub rate: f64,
    pub accelerated: bool,
    pub inset: f64,
    pub tint: PaletteId,
    pub boundary: Option<String>,
    pub chapter: Option<String>,
    pub chapter_subtitle: Option<String>,
    pub toc: Option<Vec<ChapterItem>>,
    pub chapter_opacity: f64,
    pub caption: Option<String>,
    pub caption_opacity: f64,
    pub caption_offset_y: f64,
    pub viewport: CanvasRect,
    pub crop: PixelRect,
    pub spotlight: Option<CanvasRect>,
    pub spotlight_rects: Option<Vec<CanvasRect>>,
    pub spotlight_opacity: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_spotlights: Option<Vec<ActiveSpotlight>>,
    pub ring: Option<PressRingState>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutSummary {
    pub clips: Vec<ResolvedClip>,
    pub duration_ms: f64,
    pub duration_ticks: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Composition {
    pub cut: CutManifest,
    pub takes: Takes,
    pub duration_ms: f64,
    pub duration_ticks: u64,
    pub output: OutputSpec,
    pub clips: Vec<ResolvedClip>,
    pub diagnostics: Vec<CompositionDiagnostic>,
}

pub fn take_for<'a>(takes: &'a Takes, pin: &str) -> Result<&'a Take> {
    takes
        .get(pin)
        .ok_or_else(|| CoreError::MissingTake(pin.to_string()))
}

pub fn resolve_presentation(clip: &Clip, take: &Take) -> ResolvedPresentation {
    if let Some(disclosure) = take.policy.as_ref().and_then(|p| p.disclosure.as_ref()) {
        return ResolvedPresentation {
            boundary: Some(disclosure.text.clone()),
            tint: disclosure.tint.unwrap_or(clip.tint),
            editable: PresentationEditable {
                boundary: false,
                tint: disclosure.tint.is_none(),
            },
        };
    }

    ResolvedPresentation {
        boundary: clip.boundary.clone(),
        tint: clip.tint,
        editable: PresentationEditable {
            boundary: true,
            tint: true,
        },
    }
}

pub fn chapter_outline(cut: &CutManifest, current: usize, title: &str) -> Option<Vec<ChapterItem>> {
    let mut items = Vec::new();
    for (index, clip) in cut.clips.iter().enumerate() {
        if index == current {
            items.push(ChapterItem {
                clip_index: index,
                title: title.to_string(),
                state: ChapterState::Current,
            });
        } else if let Some(chapter) = &clip.chapter {
            items.push(ChapterItem {
                clip_index: index,
                title: chapter.title.clone(),
                state: if index < current {
                    ChapterState::Done
                } else {
                    ChapterState::Upcoming
                },
            });
        }
    }

    if items.len() >= 2 { Some(items) } else { None }
}

fn build_diagnostics(clips: &[ResolvedClip]) -> Vec<CompositionDiagnostic> {
    // Preserve first-seen scope order matching JS Map iteration order.
    let mut scope_order: Vec<String> = Vec::new();
    let mut groups: BTreeMap<String, (BTreeSet<String>, Vec<usize>)> = BTreeMap::new();

    for entry in clips {
        let Some(build) = entry.take.provenance.build.as_ref() else {
            continue;
        };
        let group = groups.entry(build.scope.clone()).or_insert_with(|| {
            scope_order.push(build.scope.clone());
            (BTreeSet::new(), Vec::new())
        });
        group.0.insert(build.fingerprint.clone());
        group.1.push(entry.clip_index);
    }

    let mut diagnostics = Vec::new();
    for scope in scope_order {
        if let Some((fingerprints, clip_indices)) = groups.remove(&scope)
            && fingerprints.len() > 1
        {
            diagnostics.push(CompositionDiagnostic::MixedBuild(MixedBuildDiagnostic {
                message: format!("This cut mixes multiple builds within \"{scope}\""),
                scope,
                clip_indices,
            }));
        }
    }

    for entry in clips {
        for span in &entry.clip.compression {
            let interval = span.as_interval();
            let reasons = overridden_realtime_reasons(interval, &entry.protected_windows);
            if reasons.is_empty() {
                continue;
            }
            let reason_list = reasons
                .iter()
                .map(|r| format!("\"{r}\""))
                .collect::<Vec<_>>()
                .join(", ");
            let start = format!("{:.2}", (span.start_ms as f64) / 1000.0);
            let end = format!("{:.2}", (span.end_ms as f64) / 1000.0);
            diagnostics.push(CompositionDiagnostic::RealtimeOverride(
                RealtimeOverrideDiagnostic {
                    clip_index: entry.clip_index,
                    take: entry.clip.take.clone(),
                    span: interval,
                    reasons,
                    message: format!(
                        "{} speed ({start}s–{end}s) overrides realtime beat {reason_list} in {}",
                        format_speed_rate(span.rate),
                        entry.clip.take
                    ),
                },
            ));
        }
    }

    diagnostics
}

fn resolve_clips(
    cut: &CutManifest,
    takes: &Takes,
) -> Result<(Vec<ResolvedClip>, u64, f64, MediaScale)> {
    let mut duration_ticks = 0u64;
    let mut device_scale_factor = MediaScale::One;
    let mut clips = Vec::with_capacity(cut.clips.len());

    for (clip_index, clip) in cut.clips.iter().enumerate() {
        let take = take_for(takes, &clip.take)?;
        if clip_index == 0 {
            device_scale_factor = take.media.scale();
        }

        let offset_ticks = duration_ticks;
        let clip_ticks = clip_output_ticks(clip, take);
        duration_ticks += clip_ticks;

        clips.push(ResolvedClip {
            clip: clip.clone(),
            clip_index,
            take: take.clone(),
            offset: (offset_ticks as f64) / (TICKS_PER_MS as f64),
            end: (duration_ticks as f64) / (TICKS_PER_MS as f64),
            offset_ticks,
            end_ticks: duration_ticks,
            duration_ms: (clip_ticks as f64) / (TICKS_PER_MS as f64),
            latency_windows: latency_windows(&take.events),
            protected_windows: protected_windows(
                &take.events,
                Some(clip_source_duration_ms(clip, take)),
            ),
            pacing: take
                .policy
                .as_ref()
                .and_then(|p| p.pacing)
                .unwrap_or(PacingPolicy::Advisory),
            presentation: resolve_presentation(clip, take),
        });
    }

    let duration_ms = (duration_ticks as f64) / (TICKS_PER_MS as f64);
    Ok((clips, duration_ticks, duration_ms, device_scale_factor))
}

pub fn validate_cut(cut: &CutManifest, takes: &Takes) -> Result<()> {
    let mut scales = BTreeSet::new();

    for clip in &cut.clips {
        let take = take_for(takes, &clip.take)?;
        if clip.duration_ms.is_some() && !take.media.is_still() {
            return Err(CoreError::Validation(
                "Clip durationMs override is only allowed for still takes".to_string(),
            ));
        }

        let max_ms = clip_source_exact_duration_ms(clip, take).ceil() as u64;
        scales.insert(take.media.scale().as_u32());

        let presentation = resolve_presentation(clip, take);
        if (!presentation.editable.boundary && clip.boundary != presentation.boundary)
            || (!presentation.editable.tint && clip.tint != presentation.tint)
        {
            return Err(CoreError::Policy(
                "Take policy requires its mandatory disclosure and tint".to_string(),
            ));
        }

        let exceeds = clip.captions.iter().any(|s| s.end_ms > max_ms)
            || clip.punches.iter().any(|s| s.end_ms > max_ms)
            || clip.spotlights.iter().any(|s| s.end_ms > max_ms)
            || clip.compression.iter().any(|s| s.end_ms > max_ms);
        if exceeds {
            return Err(CoreError::Validation(
                "Interval exceeds take duration".to_string(),
            ));
        }

        if take.policy.as_ref().and_then(|p| p.pacing) == Some(PacingPolicy::Strict) {
            let windows = latency_windows(&take.events);
            for span in &clip.compression {
                if !windows
                    .iter()
                    .any(|w| span.start_ms >= w.start_ms && span.end_ms <= w.end_ms)
                {
                    return Err(CoreError::Policy(
                        "Compress only uninterrupted eligible latency".to_string(),
                    ));
                }
            }
        }

        for span in clip.punches.iter().chain(clip.spotlights.iter()) {
            if resolve_target(take, &span.target, span.start_ms as f64).is_none() {
                return Err(CoreError::MissingTargetAtStart(span.target.display_label()));
            }
        }
    }

    if scales.len() > 1 {
        return Err(CoreError::Validation(
            "Use a single device scale per cut".to_string(),
        ));
    }

    Ok(())
}

/// Controls whether interval transitions (fade-in/out opacity and punch-in zoom
/// easing) are evaluated along their motion envelopes or settled at full strength
/// across each active `[startMs, endMs)` interval.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EvaluationMode {
    /// Playback and export evaluation: apply ease-in/ease-out envelopes.
    Playback,
    /// Paused editing preview: render every interval active at `t` settled at `1.0`.
    Settled,
}

fn evaluate_resolved_ticks(
    cut: &CutManifest,
    clips: &[ResolvedClip],
    duration_ticks: u64,
    output_ticks: f64,
    mode: EvaluationMode,
) -> Result<TimelineFrameState> {
    let max_ticks = duration_ticks as f64;
    if !output_ticks.is_finite()
        || output_ticks < 0.0
        || output_ticks > max_ticks + 1e-6 * (TICKS_PER_MS as f64)
    {
        return Err(CoreError::TimeOutsideCut);
    }

    let clamped_ticks = snap_ticks(output_ticks).min(max_ticks);
    let clamped_time = clamped_ticks / (TICKS_PER_MS as f64);
    let active = clips
        .iter()
        .find(|entry| clamped_ticks < (entry.end_ticks as f64))
        .or_else(|| clips.last())
        .ok_or_else(|| CoreError::InvalidState("Empty cut".to_string()))?;

    let clip = &active.clip;
    let take = &active.take;
    let local_ticks = clamped_ticks - (active.offset_ticks as f64);
    let local_ms = local_ticks / (TICKS_PER_MS as f64);
    let time = output_to_source_ticks(clip, local_ticks);
    let source_ms = time.source_ms;
    let in_chapter = time.chapter.is_some();

    let motion = |start_ms: u64,
                  end_ms: u64,
                  enter_ms: f64,
                  exit_ms: f64,
                  enter_ease: fn(f64) -> f64,
                  exit_ease: fn(f64) -> f64|
     -> f64 {
        if mode == EvaluationMode::Settled {
            return 1.0;
        }
        let start_ticks = source_to_output_ticks(clip, start_ms as f64);
        let end_ticks = source_to_output_ticks(clip, end_ms as f64);
        envelope(
            (local_ticks - start_ticks) / (TICKS_PER_MS as f64),
            (end_ticks - start_ticks) / (TICKS_PER_MS as f64),
            enter_ms,
            exit_ms,
            enter_ease,
            exit_ease,
        )
    };

    let punch = if in_chapter {
        None
    } else {
        clip.punches
            .iter()
            .find(|s| contains_interval(*s, source_ms))
    };
    let focus = punch.and_then(|p| {
        resolve_target(take, &p.target, p.start_ms as f64).map(|resolved| resolved.bounds)
    });
    let zoom = punch.map_or(0.0, |p| {
        motion(
            p.start_ms,
            p.end_ms,
            420.0,
            360.0,
            ease_in_out_cubic,
            ease_in_out_cubic,
        )
    });
    let view = compute_geometry(take, cut.inset, focus, zoom);

    let resolved_spotlights: Vec<(ActiveSpotlight, CanvasRect)> = if in_chapter {
        Vec::new()
    } else {
        clip.spotlights
            .iter()
            .filter(|s| contains_interval(*s, source_ms))
            .filter_map(|s| {
                let resolved = resolve_target(take, &s.target, source_ms)?;
                let rects: Vec<CanvasRect> = resolved
                    .regions
                    .iter()
                    .map(|b| project(*b, take, view))
                    .collect();
                if rects.is_empty() {
                    return None;
                }
                let bounds = project(resolved.bounds, take, view);
                let opacity = motion(
                    s.start_ms,
                    s.end_ms,
                    180.0,
                    160.0,
                    ease_out_cubic,
                    ease_out_cubic,
                );
                Some((ActiveSpotlight { rects, opacity }, bounds))
            })
            .collect()
    };
    let caption = if in_chapter {
        None
    } else {
        clip.captions
            .iter()
            .find(|s| contains_interval(*s, source_ms))
    };
    let caption_opacity = caption.map_or(0.0, |c| {
        motion(
            c.start_ms,
            c.end_ms,
            160.0,
            140.0,
            ease_out_cubic,
            ease_out_cubic,
        )
    });

    let press = take.events.iter().rev().find_map(|event| match event {
        EvidenceEvent::Press { at, x, y } if (*at as f64) <= source_ms => Some((*at, *x, *y)),
        _ => None,
    });
    let mut ring = None;
    if clip.press_rings
        && !in_chapter
        && let Some((at, px, py)) = press
    {
        let progress = (local_ms - source_to_output(clip, at as f64)) / 360.0;
        if (0.0..1.0).contains(&progress) {
            let pt = project(
                Rect {
                    x: px,
                    y: py,
                    width: 0.0,
                    height: 0.0,
                },
                take,
                view,
            );
            ring = Some(PressRingState {
                x: pt.x,
                y: pt.y,
                progress,
                radius: 9.0 + 20.0 * ease_out_cubic(progress),
                opacity: 1.0 - progress,
                dot_opacity: 0.75 * (1.0 - progress).powi(3),
            });
        }
    }

    let chapter_opacity = match (&time.chapter, &clip.chapter) {
        (Some(_), Some(_)) if mode == EvaluationMode::Settled => 1.0,
        (Some(_), Some(chapter_card)) => envelope(
            local_ms,
            chapter_card.duration_ms as f64,
            200.0,
            180.0,
            ease_out_cubic,
            ease_out_cubic,
        ),
        _ => 0.0,
    };
    let toc = time
        .chapter
        .as_deref()
        .and_then(|title| chapter_outline(cut, active.clip_index, title));
    let chapter_subtitle = if in_chapter {
        clip.chapter.as_ref().and_then(|c| c.subtitle.clone())
    } else {
        None
    };

    let spotlight_opacity = resolved_spotlights
        .iter()
        .map(|(item, _)| item.opacity)
        .fold(0.0_f64, f64::max);
    let spotlight = if resolved_spotlights.is_empty() {
        None
    } else if resolved_spotlights.len() == 1 {
        Some(resolved_spotlights[0].1)
    } else {
        let all_bounds: Vec<CanvasRect> = resolved_spotlights.iter().map(|(_, b)| *b).collect();
        union_rects(&all_bounds)
    };
    let spotlight_rects = if resolved_spotlights.is_empty() {
        None
    } else {
        Some(
            resolved_spotlights
                .iter()
                .flat_map(|(item, _)| item.rects.iter().copied())
                .collect(),
        )
    };
    let active_spotlights = if resolved_spotlights.is_empty() {
        None
    } else {
        Some(
            resolved_spotlights
                .into_iter()
                .map(|(item, _)| item)
                .collect(),
        )
    };

    Ok(TimelineFrameState {
        clip_index: active.clip_index,
        take: clip.take.clone(),
        source_ms,
        output_ms: clamped_time,
        rate: time.rate,
        accelerated: time.accelerated,
        inset: cut.inset,
        tint: active.presentation.tint,
        boundary: active.presentation.boundary.clone(),
        chapter: time.chapter,
        chapter_subtitle,
        toc,
        chapter_opacity,
        caption: caption.map(|c| c.text.clone()),
        caption_opacity,
        caption_offset_y: 4.0 * (1.0 - caption_opacity),
        viewport: view.viewport,
        crop: view.crop,
        spotlight,
        spotlight_rects,
        spotlight_opacity,
        active_spotlights,
        ring,
    })
}

impl Composition {
    pub fn frame_at(&self, output_time_ms: f64) -> Result<TimelineFrameState> {
        evaluate_resolved_ticks(
            &self.cut,
            &self.clips,
            self.duration_ticks,
            output_time_ms * (TICKS_PER_MS as f64),
            EvaluationMode::Playback,
        )
    }

    pub fn frame_at_settled(&self, output_time_ms: f64) -> Result<TimelineFrameState> {
        evaluate_resolved_ticks(
            &self.cut,
            &self.clips,
            self.duration_ticks,
            output_time_ms * (TICKS_PER_MS as f64),
            EvaluationMode::Settled,
        )
    }

    pub fn frame_at_index(&self, index: u64) -> Result<TimelineFrameState> {
        evaluate_resolved_ticks(
            &self.cut,
            &self.clips,
            self.duration_ticks,
            (index * TICKS_PER_FRAME) as f64,
            EvaluationMode::Playback,
        )
    }

    pub fn output_at(&self, clip_index: usize, source_ms: f64) -> Result<f64> {
        let entry = self.clips.get(clip_index).ok_or_else(|| {
            CoreError::InvalidState(format!("Missing clip at index {clip_index}"))
        })?;
        Ok(
            ((entry.offset_ticks as f64) + source_to_output_ticks(&entry.clip, source_ms))
                / (TICKS_PER_MS as f64),
        )
    }

    pub fn source_at(&self, output_time_ms: f64) -> Result<SourcePosition> {
        let max_ticks = self.duration_ticks as f64;
        let output_ticks = output_time_ms * (TICKS_PER_MS as f64);
        if !output_ticks.is_finite()
            || output_ticks < 0.0
            || output_ticks > max_ticks + 1e-6 * (TICKS_PER_MS as f64)
        {
            return Err(CoreError::TimeOutsideCut);
        }

        let clamped_ticks = snap_ticks(output_ticks).min(max_ticks);
        let active = self
            .clips
            .iter()
            .find(|entry| clamped_ticks < (entry.end_ticks as f64))
            .or_else(|| self.clips.last())
            .ok_or_else(|| CoreError::InvalidState("Empty cut".to_string()))?;
        let local_ticks = clamped_ticks - (active.offset_ticks as f64);
        let local_ms = local_ticks / (TICKS_PER_MS as f64);
        let mapped = output_to_source_ticks(&active.clip, local_ticks);

        Ok(SourcePosition {
            clip_index: active.clip_index,
            take: active.clip.take.clone(),
            source_ms: mapped.source_ms,
            local_ms,
            in_chapter: mapped.chapter.is_some(),
        })
    }

    pub fn captions(&self) -> Vec<CaptionCue> {
        let mut cues = Vec::new();
        for entry in &self.clips {
            for cap in &entry.clip.captions {
                let start =
                    js_round(entry.offset + source_to_output(&entry.clip, cap.start_ms as f64))
                        as u64;
                let raw_end =
                    js_round(entry.offset + source_to_output(&entry.clip, cap.end_ms as f64))
                        as u64;
                let end = raw_end.max(start + 1);
                cues.push(CaptionCue {
                    start_ms: start,
                    end_ms: end,
                    text: cap.text.clone(),
                });
            }
        }
        cues
    }
}

pub fn compose(cut: &CutManifest, takes: &Takes) -> Result<Composition> {
    validate_cut(cut, takes)?;
    let (clips, duration_ticks, duration_ms, device_scale_factor) = resolve_clips(cut, takes)?;
    let diagnostics = build_diagnostics(&clips);
    let frame_count = duration_ticks.div_ceil(TICKS_PER_FRAME);
    let d = device_scale_factor.as_u32();
    let output = OutputSpec {
        logical_width: CANVAS_WIDTH as u32,
        logical_height: CANVAS_HEIGHT as u32,
        width: (CANVAS_WIDTH as u32) * d,
        height: (CANVAS_HEIGHT as u32) * d,
        device_scale_factor,
        fps: FPS,
        frame_count,
    };

    Ok(Composition {
        cut: cut.clone(),
        takes: takes.clone(),
        duration_ms,
        duration_ticks,
        output,
        clips,
        diagnostics,
    })
}

pub fn layout(cut: &CutManifest, takes: &Takes) -> Result<LayoutSummary> {
    let (clips, duration_ticks, duration_ms, _) = resolve_clips(cut, takes)?;
    Ok(LayoutSummary {
        clips,
        duration_ms,
        duration_ticks,
    })
}

pub fn evaluate_cut_at(
    cut: &CutManifest,
    takes: &Takes,
    output_time_ms: f64,
) -> Result<TimelineFrameState> {
    let (clips, duration_ticks, _, _) = resolve_clips(cut, takes)?;
    evaluate_resolved_ticks(
        cut,
        &clips,
        duration_ticks,
        output_time_ms * (TICKS_PER_MS as f64),
        EvaluationMode::Playback,
    )
}
