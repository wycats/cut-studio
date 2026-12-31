use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::constants::{
    TEXT_LIMIT_BOUNDARY, TEXT_LIMIT_CAPTION, TEXT_LIMIT_CHAPTER_SUBTITLE, TEXT_LIMIT_CHAPTER_TITLE,
    serialize_speed_rate, ticks_per_compressed_ms,
};
use crate::error::{CoreError, Result};
use crate::evidence::{
    PaletteId, Take, TargetValue, normalize_single_line, validate_name, validate_pin,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Interval {
    pub start_ms: u64,
    pub end_ms: u64,
}

pub trait SpanInterval {
    fn start_ms(&self) -> u64;
    fn end_ms(&self) -> u64;
    fn set_end_ms(&mut self, end_ms: u64);
    fn as_interval(&self) -> Interval {
        Interval {
            start_ms: self.start_ms(),
            end_ms: self.end_ms(),
        }
    }
}

impl SpanInterval for Interval {
    fn start_ms(&self) -> u64 {
        self.start_ms
    }
    fn end_ms(&self) -> u64 {
        self.end_ms
    }
    fn set_end_ms(&mut self, end_ms: u64) {
        self.end_ms = end_ms;
    }
}

fn validate_ordered_track<T: SpanInterval>(spans: &[T]) -> Result<()> {
    let mut end = 0u64;
    for span in spans {
        if span.end_ms() == 0 || span.start_ms() < end || span.end_ms() <= span.start_ms() {
            return Err(CoreError::Validation(
                "Expected ordered, disjoint, positive intervals".to_string(),
            ));
        }
        end = span.end_ms();
    }
    Ok(())
}

fn validate_overlapping_track<T: SpanInterval>(spans: &[T]) -> Result<()> {
    let mut prev_start = 0u64;
    for span in spans {
        if span.end_ms() == 0 || span.start_ms() < prev_start || span.end_ms() <= span.start_ms() {
            return Err(CoreError::Validation(
                "Expected chronologically ordered, positive intervals".to_string(),
            ));
        }
        prev_start = span.start_ms();
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AnchorSpan {
    pub start_ms: u64,
    pub end_ms: u64,
    pub target: TargetValue,
}

impl SpanInterval for AnchorSpan {
    fn start_ms(&self) -> u64 {
        self.start_ms
    }
    fn end_ms(&self) -> u64 {
        self.end_ms
    }
    fn set_end_ms(&mut self, end_ms: u64) {
        self.end_ms = end_ms;
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptionSpan {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

impl SpanInterval for CaptionSpan {
    fn start_ms(&self) -> u64 {
        self.start_ms
    }
    fn end_ms(&self) -> u64 {
        self.end_ms
    }
    fn set_end_ms(&mut self, end_ms: u64) {
        self.end_ms = end_ms;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompressionSpan {
    pub start_ms: u64,
    pub end_ms: u64,
    #[serde(serialize_with = "serialize_speed_rate")]
    pub rate: f64,
}

impl SpanInterval for CompressionSpan {
    fn start_ms(&self) -> u64 {
        self.start_ms
    }
    fn end_ms(&self) -> u64 {
        self.end_ms
    }
    fn set_end_ms(&mut self, end_ms: u64) {
        self.end_ms = end_ms;
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChapterCard {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    pub duration_ms: u64,
}

impl ChapterCard {
    pub fn normalize(&mut self) -> Result<()> {
        self.title = normalize_single_line(&self.title, TEXT_LIMIT_CHAPTER_TITLE, "chapter.title")?;
        if let Some(ref subtitle) = self.subtitle {
            self.subtitle = Some(normalize_single_line(
                subtitle,
                TEXT_LIMIT_CHAPTER_SUBTITLE,
                "chapter.subtitle",
            )?);
        }
        if self.duration_ms < 34 {
            return Err(CoreError::Validation(
                "chapter.durationMs must be at least 34".to_string(),
            ));
        }
        Ok(())
    }
}

fn default_press_rings() -> bool {
    true
}

fn default_inset() -> f64 {
    0.88
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Clip {
    pub take: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chapter: Option<ChapterCard>,
    #[serde(default)]
    pub boundary: Option<String>,
    #[serde(default)]
    pub tint: PaletteId,
    #[serde(default)]
    pub spotlights: Vec<AnchorSpan>,
    #[serde(default)]
    pub punches: Vec<AnchorSpan>,
    #[serde(default)]
    pub captions: Vec<CaptionSpan>,
    #[serde(default)]
    pub compression: Vec<CompressionSpan>,
    #[serde(default = "default_press_rings")]
    pub press_rings: bool,
}

impl Clip {
    pub fn normalize(&mut self) -> Result<()> {
        validate_pin(&self.take)?;
        if let Some(duration_ms) = self.duration_ms
            && duration_ms == 0
        {
            return Err(CoreError::Validation(
                "clip.durationMs must be positive".to_string(),
            ));
        }
        if let Some(ref mut chapter) = self.chapter {
            chapter.normalize()?;
        }
        if let Some(ref boundary) = self.boundary {
            self.boundary = Some(normalize_single_line(
                boundary,
                TEXT_LIMIT_BOUNDARY,
                "clip.boundary",
            )?);
        }
        for span in &self.spotlights {
            span.target.validate()?;
        }
        validate_overlapping_track(&self.spotlights)?;

        for span in &self.punches {
            span.target.validate()?;
        }
        validate_ordered_track(&self.punches)?;

        for span in &mut self.captions {
            span.text = normalize_single_line(&span.text, TEXT_LIMIT_CAPTION, "caption.text")?;
        }
        validate_ordered_track(&self.captions)?;

        for span in &self.compression {
            if ticks_per_compressed_ms(span.rate).is_none() {
                return Err(CoreError::Validation(
                    "Compression rate must be one of 1.5, 2, 3, 4, 6, 8".to_string(),
                ));
            }
        }
        validate_ordered_track(&self.compression)?;

        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CutManifest {
    pub schema_version: u32,
    #[serde(default = "default_inset")]
    pub inset: f64,
    pub clips: Vec<Clip>,
}

impl CutManifest {
    pub fn normalize(&mut self) -> Result<()> {
        if self.schema_version != 1 {
            return Err(CoreError::Validation(
                "CutManifest schemaVersion must be 1".to_string(),
            ));
        }
        if !self.inset.is_finite() || !(0.82..=0.96).contains(&self.inset) {
            return Err(CoreError::Validation(
                "Cut inset must be between 0.82 and 0.96".to_string(),
            ));
        }
        if self.clips.is_empty() {
            return Err(CoreError::Validation(
                "Cut must contain at least one clip".to_string(),
            ));
        }
        for clip in &mut self.clips {
            clip.normalize()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StudioProject {
    pub name: String,
    pub cut: CutManifest,
    pub takes: BTreeMap<String, Take>,
}

impl StudioProject {
    pub fn normalize(&mut self) -> Result<()> {
        validate_name(&self.name)?;
        self.cut.normalize()?;
        for (pin, take) in &mut self.takes {
            validate_pin(pin)?;
            take.normalize()?;
        }
        Ok(())
    }
}
