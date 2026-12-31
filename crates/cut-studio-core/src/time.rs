use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::constants::{TICKS_PER_MS, serialize_speed_rate, ticks_per_compressed_ms};
use crate::cut::{Clip, Interval, SpanInterval};
use crate::error::{CoreError, Result};
use crate::evidence::{EvidenceEvent, PacingPolicy, Take, media_duration_ms, media_duration_ticks};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TrackKey {
    Captions,
    Spotlights,
    Punches,
    Compression,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TakeMarker {
    pub at: u64,
    pub name: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProtectedWindow {
    pub start_ms: u64,
    pub end_ms: u64,
    pub reason: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TrimLimits {
    pub min: u64,
    pub max: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MappedSourceTime {
    pub source_ms: f64,
    #[serde(serialize_with = "serialize_speed_rate")]
    pub rate: f64,
    pub accelerated: bool,
    pub chapter: Option<String>,
}

pub fn contains_interval<T: SpanInterval>(span: &T, t: f64) -> bool {
    (span.start_ms() as f64) <= t && t < (span.end_ms() as f64)
}

pub fn protected_windows(
    events: &[EvidenceEvent],
    take_duration_ms: Option<u64>,
) -> Vec<ProtectedWindow> {
    let mut windows = Vec::new();
    let mut open: Option<(u64, String)> = None;

    for event in events {
        match event {
            EvidenceEvent::ProtectStart { at, reason } => {
                if let Some((start_ms, prev_reason)) = open.take()
                    && *at > start_ms
                {
                    windows.push(ProtectedWindow {
                        start_ms,
                        end_ms: *at,
                        reason: prev_reason,
                    });
                }
                open = Some((*at, reason.clone()));
            }
            EvidenceEvent::ProtectEnd { at } => {
                if let Some((start_ms, prev_reason)) = open.take()
                    && *at > start_ms
                {
                    windows.push(ProtectedWindow {
                        start_ms,
                        end_ms: *at,
                        reason: prev_reason,
                    });
                }
            }
            _ => {}
        }
    }

    if let (Some((start_ms, reason)), Some(dur)) = (open, take_duration_ms)
        && dur > start_ms
    {
        windows.push(ProtectedWindow {
            start_ms,
            end_ms: dur,
            reason,
        });
    }

    windows
}

pub fn overridden_realtime_reasons(span: Interval, windows: &[ProtectedWindow]) -> Vec<String> {
    let mut reasons = Vec::new();
    let mut seen = HashSet::new();

    for window in windows {
        if span.start_ms < window.end_ms
            && window.start_ms < span.end_ms
            && seen.insert(window.reason.clone())
        {
            reasons.push(window.reason.clone());
        }
    }

    reasons
}

pub fn latency_windows(events: &[EvidenceEvent]) -> Vec<Interval> {
    let mut windows = Vec::new();
    let mut protected_span = false;
    let mut start_ms: Option<u64> = None;

    for event in events {
        if let EvidenceEvent::WaitEnd { at } = event
            && let Some(start) = start_ms
            && *at > start
        {
            windows.push(Interval {
                start_ms: start,
                end_ms: *at,
            });
        }

        // Any intervening event breaks evidence of uninterrupted waiting.
        start_ms = None;
        match event {
            EvidenceEvent::ProtectStart { .. } => protected_span = true,
            EvidenceEvent::ProtectEnd { .. } => protected_span = false,
            EvidenceEvent::WaitStart { at, .. } if !protected_span => start_ms = Some(*at),
            _ => {}
        }
    }

    windows
}

pub fn available_latency(windows: &[Interval], active: &[Interval]) -> Vec<Interval> {
    let mut gaps = Vec::new();
    for window in windows {
        let mut start_ms = window.start_ms;
        for span in active {
            if span.end_ms <= start_ms {
                continue;
            }
            if span.start_ms >= window.end_ms {
                break;
            }
            if start_ms < span.start_ms {
                gaps.push(Interval {
                    start_ms,
                    end_ms: span.start_ms,
                });
            }
            start_ms = span.end_ms;
        }
        if start_ms < window.end_ms {
            gaps.push(Interval {
                start_ms,
                end_ms: window.end_ms,
            });
        }
    }
    gaps
}

pub fn clip_source_duration_ticks(clip: &Clip, take: &Take) -> u64 {
    if take.media.is_still()
        && let Some(duration_ms) = clip.duration_ms
    {
        return duration_ms * TICKS_PER_MS;
    }
    media_duration_ticks(&take.media)
}

pub fn clip_source_exact_duration_ms(clip: &Clip, take: &Take) -> f64 {
    (clip_source_duration_ticks(clip, take) as f64) / (TICKS_PER_MS as f64)
}

pub fn clip_source_duration_ms(clip: &Clip, take: &Take) -> u64 {
    if take.media.is_still()
        && let Some(duration_ms) = clip.duration_ms
    {
        return duration_ms;
    }
    media_duration_ms(&take.media)
}

pub fn still_duration_floor_ms(clip: &Clip) -> u64 {
    let mut floor = 100u64;
    for s in &clip.captions {
        floor = floor.max(s.start_ms + 1);
    }
    for s in &clip.spotlights {
        floor = floor.max(s.start_ms + 1);
    }
    for s in &clip.punches {
        floor = floor.max(s.start_ms + 1);
    }
    for s in &clip.compression {
        floor = floor.max(s.start_ms + 1);
    }
    floor
}

pub fn resize_still_clip(clip: &mut Clip, duration_ms: u64) -> Result<()> {
    let floor = still_duration_floor_ms(clip);
    if duration_ms < floor {
        return Err(CoreError::Validation(format!(
            "Move or delete intervals starting at or after {:.1}s to shorten further",
            (duration_ms as f64) / 1000.0
        )));
    }

    clip.duration_ms = Some(duration_ms);
    for span in &mut clip.captions {
        if span.end_ms > duration_ms {
            span.end_ms = duration_ms;
        }
    }
    for span in &mut clip.spotlights {
        if span.end_ms > duration_ms {
            span.end_ms = duration_ms;
        }
    }
    for span in &mut clip.punches {
        if span.end_ms > duration_ms {
            span.end_ms = duration_ms;
        }
    }
    for span in &mut clip.compression {
        if span.end_ms > duration_ms {
            span.end_ms = duration_ms;
        }
    }

    Ok(())
}

pub fn editable_trim_limits(
    clip: &Clip,
    take: &Take,
    track: TrackKey,
    index: usize,
) -> Result<TrimLimits> {
    let intervals: Vec<Interval> = match track {
        TrackKey::Captions => clip
            .captions
            .iter()
            .map(SpanInterval::as_interval)
            .collect(),
        TrackKey::Spotlights => clip
            .spotlights
            .iter()
            .map(SpanInterval::as_interval)
            .collect(),
        TrackKey::Punches => clip.punches.iter().map(SpanInterval::as_interval).collect(),
        TrackKey::Compression => clip
            .compression
            .iter()
            .map(SpanInterval::as_interval)
            .collect(),
    };

    let item = intervals
        .get(index)
        .copied()
        .ok_or_else(|| CoreError::InvalidState("Missing selected interval".to_string()))?;

    let duration = clip_source_duration_ms(clip, take);
    let (mut min, mut max) = if track == TrackKey::Spotlights {
        (0, duration)
    } else {
        let prev_end = if index > 0 {
            intervals[index - 1].end_ms
        } else {
            0
        };
        let next_start = if index + 1 < intervals.len() {
            intervals[index + 1].start_ms
        } else {
            duration
        };
        (prev_end, next_start)
    };

    if track == TrackKey::Compression
        && take.policy.as_ref().and_then(|p| p.pacing) == Some(PacingPolicy::Strict)
    {
        let eligible = latency_windows(&take.events)
            .into_iter()
            .find(|w| w.start_ms <= item.start_ms && item.end_ms <= w.end_ms)
            .ok_or_else(|| CoreError::InvalidState("Missing latency window".to_string()))?;
        min = min.max(eligible.start_ms);
        max = max.min(eligible.end_ms);
    }

    Ok(TrimLimits { min, max })
}

pub fn interval_at_playhead<T: SpanInterval>(items: &[T], source_ms: f64) -> Option<(usize, &T)> {
    items
        .iter()
        .enumerate()
        .find(|(_, item)| contains_interval(*item, source_ms))
}

pub fn settled_opening_time(clip: &Clip) -> u64 {
    match &clip.chapter {
        Some(chapter) => 250.min(chapter.duration_ms / 2),
        None => 0,
    }
}

pub fn take_markers(take: &Take) -> Vec<TakeMarker> {
    take.events
        .iter()
        .filter_map(|event| match event {
            EvidenceEvent::Marker {
                at,
                name,
                label: Some(label),
            } => Some(TakeMarker {
                at: *at,
                name: name.clone(),
                label: label.clone(),
            }),
            _ => None,
        })
        .collect()
}

pub fn clip_output_ticks(clip: &Clip, take: &Take) -> u64 {
    let chapter_ticks = clip.chapter.as_ref().map_or(0, |c| c.duration_ms) * TICKS_PER_MS;
    let source_ticks = clip_source_duration_ticks(clip, take);
    let mut saved_ticks = 0u64;
    for span in &clip.compression {
        let dur_ms = span.end_ms - span.start_ms;
        let compressed_ticks_per_ms = ticks_per_compressed_ms(span.rate)
            .unwrap_or_else(|| ((TICKS_PER_MS as f64) / span.rate).round() as u64);
        saved_ticks += dur_ms * (TICKS_PER_MS - compressed_ticks_per_ms);
    }

    chapter_ticks + source_ticks - saved_ticks
}

pub(crate) fn snap_ticks(ticks: f64) -> f64 {
    let rounded = ticks.round();
    if (ticks - rounded).abs() <= 1e-7 {
        rounded
    } else {
        ticks
    }
}

pub fn source_to_output_ticks(clip: &Clip, source_ms: f64) -> f64 {
    let mut output_ticks =
        (clip.chapter.as_ref().map_or(0, |c| c.duration_ms) * TICKS_PER_MS) as f64;
    let mut previous = 0.0_f64;

    for span in &clip.compression {
        let start = span.start_ms as f64;
        let end_span = span.end_ms as f64;
        if source_ms < start {
            break;
        }
        let end = source_ms.min(end_span);
        let compressed_ticks = ticks_per_compressed_ms(span.rate)
            .map(|t| t as f64)
            .unwrap_or((TICKS_PER_MS as f64) / span.rate);
        output_ticks +=
            (start - previous) * (TICKS_PER_MS as f64) + (end - start) * compressed_ticks;
        previous = end;
    }

    output_ticks + (source_ms - previous) * (TICKS_PER_MS as f64)
}

pub fn source_to_output(clip: &Clip, source_ms: f64) -> f64 {
    source_to_output_ticks(clip, source_ms) / (TICKS_PER_MS as f64)
}

pub fn output_to_source_ticks(clip: &Clip, local_ticks: f64) -> MappedSourceTime {
    let local_ticks = snap_ticks(local_ticks);
    let chapter_ticks = (clip.chapter.as_ref().map_or(0, |c| c.duration_ms) * TICKS_PER_MS) as f64;
    let mut rem_ticks = local_ticks - chapter_ticks;
    if rem_ticks < 0.0 {
        return MappedSourceTime {
            source_ms: 0.0,
            rate: 1.0,
            accelerated: false,
            chapter: clip.chapter.as_ref().map(|c| c.title.clone()),
        };
    }

    let mut source_cursor_ms = 0.0_f64;
    for span in &clip.compression {
        let start = span.start_ms as f64;
        let end = span.end_ms as f64;
        let before_ticks = (start - source_cursor_ms) * (TICKS_PER_MS as f64);
        if rem_ticks < before_ticks {
            return MappedSourceTime {
                source_ms: source_cursor_ms + rem_ticks / (TICKS_PER_MS as f64),
                rate: 1.0,
                accelerated: false,
                chapter: None,
            };
        }
        rem_ticks -= before_ticks;
        let compressed_ticks = ticks_per_compressed_ms(span.rate)
            .map(|t| t as f64)
            .unwrap_or((TICKS_PER_MS as f64) / span.rate);
        let span_output_ticks = (end - start) * compressed_ticks;
        if rem_ticks < span_output_ticks {
            return MappedSourceTime {
                source_ms: start + rem_ticks / compressed_ticks,
                rate: span.rate,
                accelerated: true,
                chapter: None,
            };
        }
        rem_ticks -= span_output_ticks;
        source_cursor_ms = end;
    }

    MappedSourceTime {
        source_ms: source_cursor_ms + rem_ticks / (TICKS_PER_MS as f64),
        rate: 1.0,
        accelerated: false,
        chapter: None,
    }
}

pub fn output_to_source(clip: &Clip, local_ms: f64) -> MappedSourceTime {
    output_to_source_ticks(clip, local_ms * (TICKS_PER_MS as f64))
}
