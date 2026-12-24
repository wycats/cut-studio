use cut_studio_core::{GEIST_WOFF2, Take, TakeSummary, parse_take_files, summarize_take_manifest};
use serde_json::Value;

use crate::error::{CliError, Result};

pub const STUDIO_INDEX_HTML: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/studio/index.html"));
pub const STUDIO_CSS: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/studio/studio.css"));
pub const STUDIO_JS: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/studio/studio.js"));
pub const STUDIO_WASM: &[u8] =
    include_bytes!(concat!(env!("OUT_DIR"), "/studio/cut_studio_wasm_bg.wasm"));

pub const SAMPLE_TAKE_PIN: &str = "studio@example";
pub const SAMPLE_TAKE_JSON: &str = include_str!("../../../sample/studio/example/take.json");
pub const SAMPLE_EVENTS_JSONL: &str = include_str!("../../../sample/studio/example/events.jsonl");
pub const SAMPLE_BOUNDS_JSONL: &str = include_str!("../../../sample/studio/example/bounds.jsonl");
pub const SAMPLE_CODE_JSON: &str = include_str!("../../../sample/studio/example/code.json");
pub const SAMPLE_CAPTURE_SVG: &[u8] = include_bytes!("../../../sample/studio/example/capture.svg");

const SAMPLE_FALLBACK_RECORDED_AT: &str = "2026-01-01T00:00:00.000Z";

/// Look up an embedded static Studio UI asset by HTTP request path.
pub fn studio_asset(path: &str) -> Option<(&'static str, &'static [u8])> {
    match path {
        "/" => Some(("text/html; charset=utf-8", STUDIO_INDEX_HTML)),
        "/studio.css" => Some(("text/css", STUDIO_CSS)),
        "/studio.js" => Some(("text/javascript", STUDIO_JS)),
        "/geist.woff2" => Some(("font/woff2", GEIST_WOFF2)),
        "/cut_studio_wasm_bg.wasm" | "/cut-studio-core.wasm" => {
            Some(("application/wasm", STUDIO_WASM))
        }
        _ => None,
    }
}

fn parse_jsonl(content: &str, label: &str) -> Result<Vec<Value>> {
    let mut rows = Vec::new();
    for (idx, line) in content.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let parsed: Value = serde_json::from_str(line)
            .map_err(|_| CliError::Message(format!("Invalid JSON: {label}:{}", idx + 1)))?;
        rows.push(parsed);
    }
    Ok(rows)
}

pub fn load_embedded_sample_take() -> Result<Take> {
    let manifest: Value = serde_json::from_str(SAMPLE_TAKE_JSON)?;
    let events = parse_jsonl(SAMPLE_EVENTS_JSONL, "studio@example/events.jsonl")?;
    let bounds = parse_jsonl(SAMPLE_BOUNDS_JSONL, "studio@example/bounds.jsonl")?;
    let code: Value = serde_json::from_str(SAMPLE_CODE_JSON)?;

    Ok(parse_take_files(
        manifest,
        events,
        bounds,
        Some(code),
        Some(SAMPLE_FALLBACK_RECORDED_AT),
    )?)
}

pub fn summarize_embedded_sample() -> Result<TakeSummary> {
    let manifest: Value = serde_json::from_str(SAMPLE_TAKE_JSON)?;
    Ok(summarize_take_manifest(
        manifest,
        SAMPLE_TAKE_PIN,
        "studio",
        SAMPLE_FALLBACK_RECORDED_AT,
    )?)
}
