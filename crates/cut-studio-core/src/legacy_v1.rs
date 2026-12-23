use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::constants::FPS;
use crate::error::{CoreError, Result};
use crate::evidence::{
    BoundFrame, BuildInfo, CodeLine, CodeMap, CodeSymbol, DisclosurePolicy, EvidenceEvent, Media,
    MediaScale, PaletteId, PresentationPolicy, ProducerInfo, Provenance, Rect, SingleCodeMap,
    StillFile, StillMedia, Take, TakeManifestV2, TakeSummary, VideoMedia, badges_for_take,
    is_valid_sha256, media_duration_ms, normalize_identifier, validate_name, validate_pin,
    validate_positive_unit, validate_unit,
};
use crate::geometry::js_round;

pub const PREVIEW_LABEL: &str = "Internal preview · Not in Marketplace";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum LegacyBuildTarget {
    #[serde(rename = "marketplace")]
    Marketplace,
    #[serde(rename = "internal-preview")]
    InternalPreview,
}

impl LegacyBuildTarget {
    pub fn as_str(self) -> &'static str {
        match self {
            LegacyBuildTarget::Marketplace => "marketplace",
            LegacyBuildTarget::InternalPreview => "internal-preview",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LegacyTakeProvenance {
    pub schema_version: u32,
    pub build_target: LegacyBuildTarget,
    pub vsix_sha256: String,
    pub vscode_version: String,
    pub copilot_version: String,
    pub model_id: String,
    pub media: String,
    pub width: u32,
    pub height: u32,
    pub device_scale_factor: MediaScale,
    pub duration_ms: u64,
    pub fps: u32,
}

impl LegacyTakeProvenance {
    pub fn normalize(&mut self) -> Result<()> {
        if self.schema_version != 1 {
            return Err(CoreError::Validation(
                "Legacy take provenance schemaVersion must be 1".to_string(),
            ));
        }
        if !is_valid_sha256(&self.vsix_sha256) {
            return Err(CoreError::Validation(
                "Legacy vsixSha256 must be 64 lowercase hex characters".to_string(),
            ));
        }
        self.vscode_version = normalize_identifier(&self.vscode_version, "vscodeVersion")?;
        self.copilot_version = normalize_identifier(&self.copilot_version, "copilotVersion")?;
        self.model_id = normalize_identifier(&self.model_id, "modelId")?;
        if !matches!(
            self.media.as_str(),
            "capture.mp4" | "capture.png" | "capture.svg"
        ) {
            return Err(CoreError::Validation(format!(
                "Invalid legacy media file: {}",
                self.media
            )));
        }
        if !(2..=16384).contains(&self.width) || !(2..=16384).contains(&self.height) {
            return Err(CoreError::Validation(
                "Media dimensions must be in 2..=16384".to_string(),
            ));
        }
        if self.duration_ms == 0 {
            return Err(CoreError::Validation(
                "Legacy durationMs must be positive".to_string(),
            ));
        }
        if self.fps != FPS {
            return Err(CoreError::Validation(format!("Legacy fps must be {FPS}")));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LegacyEmptyMeta {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LegacyLatencyMeta {
    pub kind: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LegacyClickMeta {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LegacyTakeEvent {
    pub schema_version: u32,
    pub t_ms: u64,
    pub event: String,
    #[serde(default)]
    pub meta: Option<Value>,
}

impl LegacyTakeEvent {
    pub fn validate(&self) -> Result<()> {
        if self.schema_version != 1 {
            return Err(CoreError::Validation(
                "Legacy event schemaVersion must be 1".to_string(),
            ));
        }
        match self.event.as_str() {
            "prompt-submitted"
            | "approval-visible"
            | "approved"
            | "declined"
            | "verification-started"
            | "verified"
            | "latency-end"
            | "failure"
            | "retry"
            | "state-change" => {
                if let Some(meta) = &self.meta {
                    let obj = meta.as_object().ok_or_else(|| {
                        CoreError::Validation("Legacy event meta must be an object".to_string())
                    })?;
                    if !obj.is_empty() {
                        return Err(CoreError::Validation(
                            "Unexpected fields in legacy event meta".to_string(),
                        ));
                    }
                }
            }
            "latency-start" => {
                let meta: LegacyLatencyMeta = serde_json::from_value(
                    self.meta.clone().unwrap_or(Value::Null),
                )
                .map_err(|e| CoreError::Validation(format!("Invalid latency-start meta: {e}")))?;
                if meta.kind != "model" && meta.kind != "network" {
                    return Err(CoreError::Validation(
                        "Legacy latency-start kind must be model or network".to_string(),
                    ));
                }
            }
            "cdp-click" => {
                let meta: LegacyClickMeta = serde_json::from_value(
                    self.meta.clone().unwrap_or(Value::Null),
                )
                .map_err(|e| CoreError::Validation(format!("Invalid cdp-click meta: {e}")))?;
                validate_unit(meta.x, "cdp-click.x")?;
                validate_unit(meta.y, "cdp-click.y")?;
            }
            other => {
                return Err(CoreError::Validation(format!(
                    "Unknown legacy event: {other:?}"
                )));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LegacyTakeBoundFrame {
    pub schema_version: u32,
    pub t_ms: u64,
    pub boxes: BTreeMap<String, Rect>,
}

impl LegacyTakeBoundFrame {
    pub fn validate(&self) -> Result<()> {
        if self.schema_version != 1 {
            return Err(CoreError::Validation(
                "Legacy bound frame schemaVersion must be 1".to_string(),
            ));
        }
        for (name, rect) in &self.boxes {
            validate_name(name)?;
            rect.validate()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LegacyTakeCodeMap {
    pub schema_version: u32,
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

impl LegacyTakeCodeMap {
    pub fn normalize(&mut self) -> Result<()> {
        if self.schema_version != 1 {
            return Err(CoreError::Validation(
                "Legacy code map schemaVersion must be 1".to_string(),
            ));
        }
        self.file = self.file.trim().to_string();
        if self.file.is_empty() || self.file.chars().count() > 260 {
            return Err(CoreError::Validation(
                "Legacy code map file must be 1..=260 characters".to_string(),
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
                "Legacy code map must contain at least one line".to_string(),
            ));
        }
        for line in &self.lines {
            line.validate()?;
        }
        for sym in &mut self.symbols {
            sym.normalize()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LegacyTake {
    pub provenance: LegacyTakeProvenance,
    pub events: Vec<LegacyTakeEvent>,
    pub bounds: Vec<LegacyTakeBoundFrame>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<LegacyTakeCodeMap>,
}

impl LegacyTake {
    pub fn normalize(&mut self) -> Result<()> {
        self.provenance.normalize()?;
        for event in &self.events {
            event.validate()?;
        }
        for bound in &self.bounds {
            bound.validate()?;
        }
        if let Some(ref mut code) = self.code {
            code.normalize()?;
        }
        Ok(())
    }
}

fn translate_v1_events(rows: &[LegacyTakeEvent]) -> Vec<EvidenceEvent> {
    let mut events = Vec::new();
    for row in rows {
        match row.event.as_str() {
            "cdp-click" => {
                if let Some(meta) = row
                    .meta
                    .clone()
                    .and_then(|v| serde_json::from_value::<LegacyClickMeta>(v).ok())
                {
                    events.push(EvidenceEvent::Press {
                        at: row.t_ms,
                        x: meta.x,
                        y: meta.y,
                    });
                }
            }
            "latency-start" => {
                if let Some(meta) = row
                    .meta
                    .clone()
                    .and_then(|v| serde_json::from_value::<LegacyLatencyMeta>(v).ok())
                {
                    events.push(EvidenceEvent::WaitStart {
                        at: row.t_ms,
                        reason: meta.kind,
                    });
                }
            }
            "latency-end" => {
                events.push(EvidenceEvent::WaitEnd { at: row.t_ms });
            }
            "prompt-submitted" => {
                events.push(EvidenceEvent::Marker {
                    at: row.t_ms,
                    name: "prompt-submitted".to_string(),
                    label: Some("Prompt".to_string()),
                });
            }
            "approval-visible" => {
                events.push(EvidenceEvent::Marker {
                    at: row.t_ms,
                    name: "approval-visible".to_string(),
                    label: Some("Approval".to_string()),
                });
                events.push(EvidenceEvent::ProtectStart {
                    at: row.t_ms,
                    reason: "approval".to_string(),
                });
            }
            "approved" => {
                events.push(EvidenceEvent::Marker {
                    at: row.t_ms,
                    name: "approved".to_string(),
                    label: None,
                });
                events.push(EvidenceEvent::ProtectStart {
                    at: row.t_ms,
                    reason: "approval".to_string(),
                });
            }
            "verification-started" => {
                events.push(EvidenceEvent::Marker {
                    at: row.t_ms,
                    name: "verification-started".to_string(),
                    label: None,
                });
                events.push(EvidenceEvent::ProtectStart {
                    at: row.t_ms,
                    reason: "verification".to_string(),
                });
            }
            "verified" => {
                events.push(EvidenceEvent::ProtectEnd { at: row.t_ms });
                events.push(EvidenceEvent::Marker {
                    at: row.t_ms,
                    name: "verified".to_string(),
                    label: Some("Verified".to_string()),
                });
            }
            other => {
                events.push(EvidenceEvent::Marker {
                    at: row.t_ms,
                    name: other.to_string(),
                    label: None,
                });
            }
        }
    }
    events
}

fn is_placeholder_digest(hex: &str) -> bool {
    hex.len() == 64 && hex.bytes().all(|b| b == b'0')
}

pub fn translate_v1_take(mut v1: LegacyTake, recorded_at: Option<&str>) -> Result<Take> {
    v1.normalize()?;
    let p = &v1.provenance;
    let media = if p.media == "capture.mp4" {
        let frame_count =
            (js_round((p.duration_ms as f64) * (p.fps as f64) / 1000.0) as u64).max(1);
        Media::Video(VideoMedia {
            file: "capture.mp4".to_string(),
            width: p.width,
            height: p.height,
            scale: p.device_scale_factor,
            fps: p.fps,
            frame_count,
        })
    } else {
        Media::Still(StillMedia {
            file: if p.media == "capture.png" {
                StillFile::Png
            } else {
                StillFile::Svg
            },
            width: p.width,
            height: p.height,
            scale: p.device_scale_factor,
            duration_ms: p.duration_ms,
        })
    };

    let mut metadata = BTreeMap::new();
    metadata.insert(
        "vscode-vercel".to_string(),
        json!({
            "buildTarget": p.build_target.as_str(),
            "vscodeVersion": p.vscode_version,
            "copilotVersion": p.copilot_version,
            "modelId": p.model_id,
        }),
    );

    let provenance = Provenance {
        recorded_at: recorded_at.map(str::to_string),
        producer: Some(ProducerInfo {
            name: "vscode-vercel".to_string(),
            version: None,
        }),
        build: if !is_placeholder_digest(&p.vsix_sha256) {
            Some(BuildInfo {
                scope: p.build_target.as_str().to_string(),
                fingerprint: p.vsix_sha256.clone(),
            })
        } else {
            None
        },
        metadata: Some(metadata),
    };

    let policy = if p.build_target == LegacyBuildTarget::InternalPreview {
        Some(PresentationPolicy {
            disclosure: Some(DisclosurePolicy {
                text: PREVIEW_LABEL.to_string(),
                tint: Some(PaletteId::Preview),
            }),
            pacing: None,
        })
    } else {
        None
    };

    let code = v1.code.map(|c| {
        CodeMap::Single(SingleCodeMap {
            mode: "static".to_string(),
            file: c.file,
            x: c.x,
            width: c.width,
            text_x: c.text_x,
            char_width: c.char_width,
            lines: c.lines,
            symbols: c.symbols,
        })
    });

    let mut take = Take {
        schema_version: 2,
        media,
        provenance,
        policy,
        events: translate_v1_events(&v1.events),
        bounds: v1
            .bounds
            .into_iter()
            .map(|b| BoundFrame {
                t_ms: b.t_ms,
                boxes: b.boxes,
            })
            .collect(),
        code,
    };
    take.normalize()?;
    Ok(take)
}

pub fn parse_take_files(
    manifest: Value,
    events: Vec<Value>,
    bounds: Vec<Value>,
    code: Option<Value>,
    recorded_at: Option<&str>,
) -> Result<Take> {
    let version = manifest.get("schemaVersion").and_then(Value::as_u64);
    if version == Some(2) {
        let mut parsed_manifest: TakeManifestV2 = serde_json::from_value(manifest)
            .map_err(|e| CoreError::Validation(format!("Invalid TakeManifestV2: {e}")))?;
        parsed_manifest.normalize()?;

        let mut parsed_events = Vec::with_capacity(events.len());
        for row in events {
            let mut ev: EvidenceEvent = serde_json::from_value(row)
                .map_err(|e| CoreError::Validation(format!("Invalid EvidenceEvent: {e}")))?;
            ev.normalize()?;
            parsed_events.push(ev);
        }

        let mut parsed_bounds = Vec::with_capacity(bounds.len());
        for row in bounds {
            let bf: BoundFrame = serde_json::from_value(row)
                .map_err(|e| CoreError::Validation(format!("Invalid BoundFrame: {e}")))?;
            bf.validate()?;
            parsed_bounds.push(bf);
        }

        let parsed_code = match code {
            Some(c) => {
                let mut cm: CodeMap = serde_json::from_value(c)
                    .map_err(|e| CoreError::Validation(format!("Invalid CodeMap: {e}")))?;
                cm.normalize()?;
                Some(cm)
            }
            None => None,
        };

        let mut take = Take {
            schema_version: parsed_manifest.schema_version,
            media: parsed_manifest.media,
            provenance: parsed_manifest.provenance,
            policy: parsed_manifest.policy,
            events: parsed_events,
            bounds: parsed_bounds,
            code: parsed_code,
        };
        take.normalize()?;
        return Ok(take);
    }

    let provenance: LegacyTakeProvenance = serde_json::from_value(manifest)
        .map_err(|e| CoreError::Validation(format!("Invalid LegacyTakeProvenance: {e}")))?;
    let legacy_events: Vec<LegacyTakeEvent> = events
        .into_iter()
        .map(|row| {
            serde_json::from_value(row)
                .map_err(|e| CoreError::Validation(format!("Invalid LegacyTakeEvent: {e}")))
        })
        .collect::<Result<_>>()?;
    let legacy_bounds: Vec<LegacyTakeBoundFrame> = bounds
        .into_iter()
        .map(|row| {
            serde_json::from_value(row)
                .map_err(|e| CoreError::Validation(format!("Invalid LegacyTakeBoundFrame: {e}")))
        })
        .collect::<Result<_>>()?;
    let legacy_code = match code {
        Some(c) => Some(
            serde_json::from_value::<LegacyTakeCodeMap>(c)
                .map_err(|e| CoreError::Validation(format!("Invalid LegacyTakeCodeMap: {e}")))?,
        ),
        None => None,
    };

    translate_v1_take(
        LegacyTake {
            provenance,
            events: legacy_events,
            bounds: legacy_bounds,
            code: legacy_code,
        },
        recorded_at,
    )
}

pub fn summarize_take_manifest(
    raw_manifest: Value,
    pin: &str,
    scene: &str,
    fallback_recorded_at: &str,
) -> Result<TakeSummary> {
    validate_pin(pin)?;
    validate_name(scene)?;

    let version = raw_manifest.get("schemaVersion").and_then(Value::as_u64);
    if version == Some(2) {
        let mut manifest: TakeManifestV2 = serde_json::from_value(raw_manifest)
            .map_err(|e| CoreError::Validation(format!("Invalid TakeManifestV2: {e}")))?;
        manifest.normalize()?;
        let badges = badges_for_take(manifest.policy.as_ref());
        return Ok(TakeSummary {
            pin: pin.to_string(),
            scene: scene.to_string(),
            media: manifest.media.file_str().to_string(),
            duration_ms: media_duration_ms(&manifest.media),
            recorded_at: manifest
                .provenance
                .recorded_at
                .unwrap_or_else(|| fallback_recorded_at.to_string()),
            disclosure: manifest.policy.and_then(|p| p.disclosure),
            badges,
            build: manifest.provenance.build,
        });
    }

    let mut p: LegacyTakeProvenance = serde_json::from_value(raw_manifest)
        .map_err(|e| CoreError::Validation(format!("Invalid LegacyTakeProvenance: {e}")))?;
    p.normalize()?;

    let disclosure = if p.build_target == LegacyBuildTarget::InternalPreview {
        Some(DisclosurePolicy {
            text: PREVIEW_LABEL.to_string(),
            tint: Some(PaletteId::Preview),
        })
    } else {
        None
    };
    let policy = disclosure.as_ref().map(|d| PresentationPolicy {
        disclosure: Some(d.clone()),
        pacing: None,
    });
    let badges = badges_for_take(policy.as_ref());
    let build = if !is_placeholder_digest(&p.vsix_sha256) {
        Some(BuildInfo {
            scope: p.build_target.as_str().to_string(),
            fingerprint: p.vsix_sha256,
        })
    } else {
        None
    };

    Ok(TakeSummary {
        pin: pin.to_string(),
        scene: scene.to_string(),
        media: p.media,
        duration_ms: p.duration_ms,
        recorded_at: fallback_recorded_at.to_string(),
        disclosure,
        badges,
        build,
    })
}
