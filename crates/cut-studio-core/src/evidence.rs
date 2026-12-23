use std::collections::BTreeMap;

use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::constants::{FPS, TEXT_LIMIT_BOUNDARY, TICKS_PER_FRAME, TICKS_PER_MS};
use crate::error::{CoreError, Result};

pub fn is_valid_name(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes.len() > 80 {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
}

pub fn validate_name(s: &str) -> Result<()> {
    if is_valid_name(s) {
        Ok(())
    } else {
        Err(CoreError::Validation(format!("Invalid name: {s:?}")))
    }
}

pub fn is_valid_pin(s: &str) -> bool {
    let Some((scene, id)) = s.split_once('@') else {
        return false;
    };
    !id.contains('@') && is_valid_name(scene) && is_valid_name(id)
}

pub fn validate_pin(s: &str) -> Result<()> {
    if is_valid_pin(s) {
        Ok(())
    } else {
        Err(CoreError::Validation(format!("Invalid pin: {s:?}")))
    }
}

fn is_digits_range(s: &str, min_len: usize, max_len: usize) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() < min_len || bytes.len() > max_len {
        return false;
    }
    if !(b'1'..=b'9').contains(&bytes[0]) {
        return false;
    }
    bytes[1..].iter().all(|b| b.is_ascii_digit())
}

fn is_valid_line_col_part(s: &str) -> bool {
    if let Some((line, col)) = s.split_once(':') {
        !col.contains(':') && is_digits_range(line, 1, 6) && is_digits_range(col, 1, 5)
    } else {
        is_digits_range(s, 1, 6)
    }
}

pub fn is_valid_target(s: &str) -> bool {
    if is_valid_name(s) {
        return true;
    }

    let rest = if let Some(after) = s.strip_prefix("lines:") {
        after
    } else if let Some((pane, after)) = s.split_once(":lines:") {
        if !is_valid_name(pane) {
            return false;
        }
        after
    } else {
        return false;
    };

    if let Some((start, end)) = rest.split_once('-') {
        !end.contains('-') && is_valid_line_col_part(start) && is_valid_line_col_part(end)
    } else {
        is_valid_line_col_part(rest)
    }
}

pub fn validate_target(s: &str) -> Result<()> {
    if is_valid_target(s) {
        Ok(())
    } else {
        Err(CoreError::Validation(format!("Invalid target: {s:?}")))
    }
}

pub fn normalize_single_line(s: &str, max_chars: usize, field: &str) -> Result<String> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Err(CoreError::Validation(format!("{field} must not be empty")));
    }
    let count = trimmed.chars().count();
    if count > max_chars {
        return Err(CoreError::Validation(format!(
            "{field} exceeds maximum length of {max_chars} characters"
        )));
    }
    if trimmed.chars().any(|c| c == '\r' || c == '\n' || c == '\0') {
        return Err(CoreError::Validation(format!(
            "{field} must be a single line"
        )));
    }
    Ok(trimmed.to_string())
}

pub fn normalize_identifier(s: &str, field: &str) -> Result<String> {
    let trimmed = s.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 160 {
        return Err(CoreError::Validation(format!(
            "{field} must be 1..=160 characters"
        )));
    }
    Ok(trimmed.to_string())
}

pub fn is_valid_sha256(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Validates RFC 3339 / ISO-8601 UTC datetime strings accepted by `z.iso.datetime()`.
pub fn is_valid_iso_datetime(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() < 20 {
        return false;
    }
    let is_d = |i: usize| b[i].is_ascii_digit();
    if !(is_d(0)
        && is_d(1)
        && is_d(2)
        && is_d(3)
        && b[4] == b'-'
        && is_d(5)
        && is_d(6)
        && b[7] == b'-'
        && is_d(8)
        && is_d(9)
        && (b[10] == b'T' || b[10] == b't')
        && is_d(11)
        && is_d(12)
        && b[13] == b':'
        && is_d(14)
        && is_d(15)
        && b[16] == b':'
        && is_d(17)
        && is_d(18))
    {
        return false;
    }

    let month: u32 = s[5..7].parse().unwrap_or(0);
    let day: u32 = s[8..10].parse().unwrap_or(0);
    let hour: u32 = s[11..13].parse().unwrap_or(99);
    let minute: u32 = s[14..16].parse().unwrap_or(99);
    let second: u32 = s[17..19].parse().unwrap_or(99);
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return false;
    }

    let mut idx = 19;
    if idx < b.len() && b[idx] == b'.' {
        idx += 1;
        let frac_start = idx;
        while idx < b.len() && b[idx].is_ascii_digit() {
            idx += 1;
        }
        if idx == frac_start {
            return false;
        }
    }

    if idx == b.len() - 1 && (b[idx] == b'Z' || b[idx] == b'z') {
        return true;
    }

    false
}

pub fn validate_unit(v: f64, field: &str) -> Result<()> {
    if v.is_finite() && (0.0..=1.0).contains(&v) {
        Ok(())
    } else {
        Err(CoreError::Validation(format!(
            "{field} must be between 0 and 1"
        )))
    }
}

pub fn validate_positive_unit(v: f64, field: &str) -> Result<()> {
    if v.is_finite() && v > 0.0 && v <= 1.0 {
        Ok(())
    } else {
        Err(CoreError::Validation(format!("{field} must be in (0, 1]")))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum PaletteId {
    Light,
    #[default]
    Dark,
    Preview,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub fn validate(&self) -> Result<()> {
        validate_unit(self.x, "rect.x")?;
        validate_unit(self.y, "rect.y")?;
        validate_positive_unit(self.width, "rect.width")?;
        validate_positive_unit(self.height, "rect.height")?;
        if self.x + self.width > 1.0 || self.y + self.height > 1.0 {
            return Err(CoreError::Validation("Box exceeds capture".to_string()));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TargetValue {
    Single(String),
    Multiple(Vec<String>),
}

impl TargetValue {
    pub fn validate(&self) -> Result<()> {
        match self {
            TargetValue::Single(s) => validate_target(s),
            TargetValue::Multiple(items) => {
                if items.is_empty() || items.len() > 16 {
                    return Err(CoreError::Validation(
                        "Target list must contain 1..=16 targets".to_string(),
                    ));
                }
                for item in items {
                    validate_target(item)?;
                }
                Ok(())
            }
        }
    }

    pub fn display_label(&self) -> String {
        match self {
            TargetValue::Single(s) => s.clone(),
            TargetValue::Multiple(items) => items.join(", "),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MediaScale {
    One = 1,
    Two = 2,
}

impl MediaScale {
    pub fn as_u32(self) -> u32 {
        match self {
            MediaScale::One => 1,
            MediaScale::Two => 2,
        }
    }

    pub fn as_f64(self) -> f64 {
        self.as_u32() as f64
    }
}

impl Serialize for MediaScale {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_u32(self.as_u32())
    }
}

impl<'de> Deserialize<'de> for MediaScale {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        let value = u32::deserialize(deserializer)?;
        match value {
            1 => Ok(MediaScale::One),
            2 => Ok(MediaScale::Two),
            other => Err(serde::de::Error::custom(format!(
                "Invalid media scale: {other} (expected 1 or 2)"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum StillFile {
    #[serde(rename = "capture.png")]
    Png,
    #[serde(rename = "capture.svg")]
    Svg,
}

impl StillFile {
    pub fn as_str(self) -> &'static str {
        match self {
            StillFile::Png => "capture.png",
            StillFile::Svg => "capture.svg",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VideoMedia {
    pub file: String,
    pub width: u32,
    pub height: u32,
    pub scale: MediaScale,
    pub fps: u32,
    pub frame_count: u64,
}

impl VideoMedia {
    pub fn validate(&self) -> Result<()> {
        if self.file != "capture.mp4" {
            return Err(CoreError::Validation(
                "Video media file must be capture.mp4".to_string(),
            ));
        }
        if !(2..=16384).contains(&self.width) || !(2..=16384).contains(&self.height) {
            return Err(CoreError::Validation(
                "Media dimensions must be in 2..=16384".to_string(),
            ));
        }
        if self.fps != FPS {
            return Err(CoreError::Validation(format!("Video fps must be {FPS}")));
        }
        if self.frame_count == 0 {
            return Err(CoreError::Validation(
                "Video frameCount must be positive".to_string(),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StillMedia {
    pub file: StillFile,
    pub width: u32,
    pub height: u32,
    pub scale: MediaScale,
    pub duration_ms: u64,
}

impl StillMedia {
    pub fn validate(&self) -> Result<()> {
        if !(2..=16384).contains(&self.width) || !(2..=16384).contains(&self.height) {
            return Err(CoreError::Validation(
                "Media dimensions must be in 2..=16384".to_string(),
            ));
        }
        if self.duration_ms == 0 {
            return Err(CoreError::Validation(
                "Still durationMs must be positive".to_string(),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Media {
    Video(VideoMedia),
    Still(StillMedia),
}

impl Media {
    pub fn validate(&self) -> Result<()> {
        match self {
            Media::Video(v) => v.validate(),
            Media::Still(s) => s.validate(),
        }
    }

    pub fn width(&self) -> u32 {
        match self {
            Media::Video(v) => v.width,
            Media::Still(s) => s.width,
        }
    }

    pub fn height(&self) -> u32 {
        match self {
            Media::Video(v) => v.height,
            Media::Still(s) => s.height,
        }
    }

    pub fn scale(&self) -> MediaScale {
        match self {
            Media::Video(v) => v.scale,
            Media::Still(s) => s.scale,
        }
    }

    pub fn is_video(&self) -> bool {
        matches!(self, Media::Video(_))
    }

    pub fn is_still(&self) -> bool {
        matches!(self, Media::Still(_))
    }

    pub fn file_str(&self) -> &'static str {
        match self {
            Media::Video(_) => "capture.mp4",
            Media::Still(s) => s.file.as_str(),
        }
    }
}

pub fn media_duration_ticks(media: &Media) -> u64 {
    match media {
        Media::Video(v) => v.frame_count * TICKS_PER_FRAME,
        Media::Still(s) => s.duration_ms * TICKS_PER_MS,
    }
}

pub fn media_exact_duration_ms(media: &Media) -> f64 {
    (media_duration_ticks(media) as f64) / (TICKS_PER_MS as f64)
}

pub fn media_duration_ms(media: &Media) -> u64 {
    match media {
        Media::Video(v) => (v.frame_count * 1000) / (v.fps as u64),
        Media::Still(s) => s.duration_ms,
    }
}

pub fn media_frame_count(media: &Media) -> u64 {
    match media {
        Media::Video(v) => v.frame_count,
        Media::Still(s) => (s.duration_ms * (FPS as u64)).div_ceil(1000),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProducerInfo {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

impl ProducerInfo {
    pub fn normalize(&mut self) -> Result<()> {
        self.name = normalize_identifier(&self.name, "producer.name")?;
        if let Some(ref version) = self.version {
            self.version = Some(normalize_identifier(version, "producer.version")?);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BuildInfo {
    pub scope: String,
    pub fingerprint: String,
}

impl BuildInfo {
    pub fn normalize(&mut self) -> Result<()> {
        self.scope = normalize_identifier(&self.scope, "build.scope")?;
        self.fingerprint = normalize_identifier(&self.fingerprint, "build.fingerprint")?;
        Ok(())
    }
}

fn validate_json_value(v: &serde_json::Value) -> Result<()> {
    match v {
        serde_json::Value::String(s) => {
            if s.chars().count() > 512 {
                return Err(CoreError::Validation(
                    "Metadata string exceeds 512 characters".to_string(),
                ));
            }
            Ok(())
        }
        serde_json::Value::Number(n) => {
            if n.as_f64().is_some_and(|f| f.is_finite()) {
                Ok(())
            } else {
                Err(CoreError::Validation(
                    "Metadata number must be finite".to_string(),
                ))
            }
        }
        serde_json::Value::Bool(_) | serde_json::Value::Null => Ok(()),
        serde_json::Value::Array(arr) => {
            if arr.len() > 64 {
                return Err(CoreError::Validation(
                    "Metadata array exceeds 64 items".to_string(),
                ));
            }
            for item in arr {
                validate_json_value(item)?;
            }
            Ok(())
        }
        serde_json::Value::Object(map) => {
            for (k, val) in map {
                if k.chars().count() > 80 {
                    return Err(CoreError::Validation(
                        "Metadata key exceeds 80 characters".to_string(),
                    ));
                }
                validate_json_value(val)?;
            }
            Ok(())
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Provenance {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recorded_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub producer: Option<ProducerInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build: Option<BuildInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<BTreeMap<String, serde_json::Value>>,
}

impl Provenance {
    pub fn normalize(&mut self) -> Result<()> {
        if let Some(ref ts) = self.recorded_at
            && !is_valid_iso_datetime(ts)
        {
            return Err(CoreError::Validation(format!(
                "Invalid ISO datetime: {ts:?}"
            )));
        }
        if let Some(ref mut producer) = self.producer {
            producer.normalize()?;
        }
        if let Some(ref mut build) = self.build {
            build.normalize()?;
        }
        if let Some(ref metadata) = self.metadata {
            if metadata.len() > 32 {
                return Err(CoreError::Validation("Too many metadata keys".to_string()));
            }
            for (k, v) in metadata {
                if k.chars().count() > 80 {
                    return Err(CoreError::Validation(
                        "Metadata key exceeds 80 characters".to_string(),
                    ));
                }
                validate_json_value(v)?;
            }
            let encoded = serde_json::to_string(metadata)
                .map_err(|e| CoreError::Validation(e.to_string()))?;
            if encoded.len() > 16_384 {
                return Err(CoreError::Validation(
                    "Metadata exceeds 16 KiB limit".to_string(),
                ));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DisclosurePolicy {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tint: Option<PaletteId>,
}

impl DisclosurePolicy {
    pub fn normalize(&mut self) -> Result<()> {
        self.text =
            normalize_single_line(&self.text, TEXT_LIMIT_BOUNDARY, "policy.disclosure.text")?;
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum PacingPolicy {
    #[default]
    Advisory,
    Strict,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PresentationPolicy {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disclosure: Option<DisclosurePolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pacing: Option<PacingPolicy>,
}

impl PresentationPolicy {
    pub fn normalize(&mut self) -> Result<()> {
        if let Some(ref mut d) = self.disclosure {
            d.normalize()?;
        }
        Ok(())
    }
}

pub fn merge_presentation_policy(
    profile_policy: Option<&PresentationPolicy>,
    scene_policy: Option<&PresentationPolicy>,
    scene_id: Option<&str>,
    profile: Option<&str>,
) -> Result<Option<PresentationPolicy>> {
    let Some(pp) = profile_policy else {
        return Ok(scene_policy.cloned());
    };
    let Some(sp) = scene_policy else {
        return Ok(Some(pp.clone()));
    };

    let scene_label = match scene_id {
        Some(id) => format!("Scene \"{id}\""),
        None => "Scene".to_string(),
    };
    let profile_label = match profile {
        Some(p) => format!("stage profile \"{p}\""),
        None => "its stage profile".to_string(),
    };

    if pp.disclosure.is_some() && sp.disclosure.is_some() {
        return Err(CoreError::Policy(format!(
            "{scene_label} cannot declare policy.disclosure because {profile_label} already defines a mandatory policy."
        )));
    }
    if pp.pacing.is_some() && sp.pacing.is_some() {
        return Err(CoreError::Policy(format!(
            "{scene_label} cannot declare policy.pacing because {profile_label} already defines a mandatory policy."
        )));
    }

    Ok(Some(PresentationPolicy {
        disclosure: pp.disclosure.clone().or_else(|| sp.disclosure.clone()),
        pacing: pp.pacing.or(sp.pacing),
    }))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", deny_unknown_fields)]
pub enum EvidenceEvent {
    #[serde(rename = "marker")]
    Marker {
        at: u64,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
    },
    #[serde(rename = "press")]
    Press { at: u64, x: f64, y: f64 },
    #[serde(rename = "wait-start")]
    WaitStart { at: u64, reason: String },
    #[serde(rename = "wait-end")]
    WaitEnd { at: u64 },
    #[serde(rename = "protect-start")]
    ProtectStart { at: u64, reason: String },
    #[serde(rename = "protect-end")]
    ProtectEnd { at: u64 },
}

impl EvidenceEvent {
    pub fn at(&self) -> u64 {
        match self {
            EvidenceEvent::Marker { at, .. }
            | EvidenceEvent::Press { at, .. }
            | EvidenceEvent::WaitStart { at, .. }
            | EvidenceEvent::WaitEnd { at }
            | EvidenceEvent::ProtectStart { at, .. }
            | EvidenceEvent::ProtectEnd { at } => *at,
        }
    }

    pub fn normalize(&mut self) -> Result<()> {
        match self {
            EvidenceEvent::Marker { name, label, .. } => {
                *name = normalize_identifier(name, "event.name")?;
                if let Some(lbl) = label {
                    *lbl = normalize_single_line(lbl, TEXT_LIMIT_BOUNDARY, "event.label")?;
                }
            }
            EvidenceEvent::Press { x, y, .. } => {
                validate_unit(*x, "press.x")?;
                validate_unit(*y, "press.y")?;
            }
            EvidenceEvent::WaitStart { reason, .. } => {
                *reason = normalize_identifier(reason, "wait-start.reason")?;
            }
            EvidenceEvent::ProtectStart { reason, .. } => {
                *reason = normalize_identifier(reason, "protect-start.reason")?;
            }
            EvidenceEvent::WaitEnd { .. } | EvidenceEvent::ProtectEnd { .. } => {}
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BoundFrame {
    pub t_ms: u64,
    pub boxes: BTreeMap<String, Rect>,
}

impl BoundFrame {
    pub fn validate(&self) -> Result<()> {
        for (name, rect) in &self.boxes {
            validate_name(name)?;
            rect.validate()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CodeLine {
    pub line: u32,
    pub y: f64,
    pub height: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

impl CodeLine {
    pub fn validate(&self) -> Result<()> {
        if self.line == 0 {
            return Err(CoreError::Validation(
                "Code line number must be positive".to_string(),
            ));
        }
        validate_unit(self.y, "codeLine.y")?;
        validate_positive_unit(self.height, "codeLine.height")?;
        if self.y + self.height > 1.0 {
            return Err(CoreError::Validation(
                "Code line exceeds capture".to_string(),
            ));
        }
        if let Some(ref text) = self.text
            && text.chars().count() > 400
        {
            return Err(CoreError::Validation(
                "Code line text exceeds 400 characters".to_string(),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeSymbol {
    pub name: String,
    pub kind: String,
    pub start_line: u32,
    pub end_line: u32,
}

impl CodeSymbol {
    pub fn normalize(&mut self) -> Result<()> {
        self.name = self.name.trim().to_string();
        if self.name.is_empty() || self.name.chars().count() > 80 {
            return Err(CoreError::Validation(
                "Code symbol name must be 1..=80 characters".to_string(),
            ));
        }
        self.kind = self.kind.trim().to_string();
        if self.kind.is_empty() || self.kind.chars().count() > 40 {
            return Err(CoreError::Validation(
                "Code symbol kind must be 1..=40 characters".to_string(),
            ));
        }
        if self.start_line == 0 || self.end_line == 0 {
            return Err(CoreError::Validation(
                "Code symbol lines must be positive".to_string(),
            ));
        }
        if self.end_line < self.start_line {
            return Err(CoreError::Validation(
                "Code symbol endLine precedes startLine".to_string(),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeSurface {
    pub file: String,
    pub x: f64,
    pub width: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub char_width: Option<f64>,
    pub lines: Vec<CodeLine>,
    #[serde(default)]
    pub symbols: Vec<CodeSymbol>,
}

impl CodeSurface {
    pub fn normalize(&mut self) -> Result<()> {
        self.file = self.file.trim().to_string();
        if self.file.is_empty() || self.file.chars().count() > 260 {
            return Err(CoreError::Validation(
                "Code surface file must be 1..=260 characters".to_string(),
            ));
        }
        validate_unit(self.x, "code.x")?;
        validate_positive_unit(self.width, "code.width")?;
        if self.x + self.width > 1.0 {
            return Err(CoreError::Validation(
                "Code map exceeds capture".to_string(),
            ));
        }
        if let Some(tx) = self.text_x {
            validate_unit(tx, "code.textX")?;
        }
        if let Some(cw) = self.char_width {
            validate_positive_unit(cw, "code.charWidth")?;
        }
        if self.lines.is_empty() {
            return Err(CoreError::Validation(
                "Code map must contain at least one line".to_string(),
            ));
        }
        for line in &self.lines {
            line.validate()?;
        }
        for symbol in &mut self.symbols {
            symbol.normalize()?;
        }
        Ok(())
    }
}

fn default_static_mode() -> String {
    "static".to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SingleCodeMap {
    #[serde(default = "default_static_mode")]
    pub mode: String,
    pub file: String,
    pub x: f64,
    pub width: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub char_width: Option<f64>,
    pub lines: Vec<CodeLine>,
    #[serde(default)]
    pub symbols: Vec<CodeSymbol>,
}

impl SingleCodeMap {
    pub fn as_surface(&self) -> CodeSurface {
        CodeSurface {
            file: self.file.clone(),
            x: self.x,
            width: self.width,
            text_x: self.text_x,
            char_width: self.char_width,
            lines: self.lines.clone(),
            symbols: self.symbols.clone(),
        }
    }

    pub fn normalize(&mut self) -> Result<()> {
        if self.mode != "static" {
            return Err(CoreError::Validation(
                "SingleCodeMap mode must be \"static\"".to_string(),
            ));
        }
        let mut surface = self.as_surface();
        surface.normalize()?;
        self.file = surface.file;
        self.symbols = surface.symbols;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MultiCodeMap {
    pub mode: String,
    pub panes: BTreeMap<String, CodeSurface>,
}

impl MultiCodeMap {
    pub fn normalize(&mut self) -> Result<()> {
        if self.mode != "multi" {
            return Err(CoreError::Validation(
                "MultiCodeMap mode must be \"multi\"".to_string(),
            ));
        }
        if self.panes.is_empty() {
            return Err(CoreError::Validation(
                "Expected at least one code pane".to_string(),
            ));
        }
        for (id, surface) in &mut self.panes {
            validate_name(id)?;
            surface.normalize()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CodeMap {
    Multi(MultiCodeMap),
    Single(SingleCodeMap),
}

impl CodeMap {
    pub fn normalize(&mut self) -> Result<()> {
        match self {
            CodeMap::Multi(m) => m.normalize(),
            CodeMap::Single(s) => s.normalize(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TakeManifestV2 {
    pub schema_version: u32,
    pub media: Media,
    pub provenance: Provenance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<PresentationPolicy>,
}

impl TakeManifestV2 {
    pub fn normalize(&mut self) -> Result<()> {
        if self.schema_version != 2 {
            return Err(CoreError::Validation(
                "TakeManifestV2 schemaVersion must be 2".to_string(),
            ));
        }
        self.media.validate()?;
        self.provenance.normalize()?;
        if let Some(ref mut p) = self.policy {
            p.normalize()?;
        }
        Ok(())
    }
}

fn chronological(times: impl Iterator<Item = u64>, end: u64, strict: bool) -> bool {
    let mut previous: Option<u64> = None;
    for t in times {
        if t > end {
            return false;
        }
        if let Some(prev) = previous
            && (t < prev || (strict && t == prev))
        {
            return false;
        }
        previous = Some(t);
    }
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Take {
    pub schema_version: u32,
    pub media: Media,
    pub provenance: Provenance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<PresentationPolicy>,
    pub events: Vec<EvidenceEvent>,
    pub bounds: Vec<BoundFrame>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<CodeMap>,
}

impl Take {
    pub fn normalize(&mut self) -> Result<()> {
        if self.schema_version != 2 {
            return Err(CoreError::Validation(
                "Take schemaVersion must be 2".to_string(),
            ));
        }
        self.media.validate()?;
        self.provenance.normalize()?;
        if let Some(ref mut p) = self.policy {
            p.normalize()?;
        }
        for event in &mut self.events {
            event.normalize()?;
        }
        for frame in &self.bounds {
            frame.validate()?;
        }
        if let Some(ref mut code) = self.code {
            code.normalize()?;
        }

        let end = media_exact_duration_ms(&self.media).ceil() as u64;
        if !chronological(self.events.iter().map(|e| e.at()), end, false)
            || !chronological(self.bounds.iter().map(|b| b.t_ms), end, true)
        {
            return Err(CoreError::Validation("Invalid take timestamps".to_string()));
        }

        Ok(())
    }
}

pub type Takes = BTreeMap<String, Take>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TakeBadgeTone {
    Neutral,
    Accent,
    Warning,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TakeBadge {
    pub id: String,
    pub label: String,
    pub tone: TakeBadgeTone,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TakeSummary {
    pub pin: String,
    pub scene: String,
    pub media: String,
    pub duration_ms: u64,
    pub recorded_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disclosure: Option<DisclosurePolicy>,
    #[serde(default)]
    pub badges: Vec<TakeBadge>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build: Option<BuildInfo>,
}

pub fn badges_for_take(policy: Option<&PresentationPolicy>) -> Vec<TakeBadge> {
    let Some(disclosure) = policy.and_then(|p| p.disclosure.as_ref()) else {
        return Vec::new();
    };
    vec![TakeBadge {
        id: "disclosure".to_string(),
        label: disclosure.text.clone(),
        tone: if disclosure.tint == Some(PaletteId::Preview) {
            TakeBadgeTone::Accent
        } else {
            TakeBadgeTone::Neutral
        },
    }]
}
