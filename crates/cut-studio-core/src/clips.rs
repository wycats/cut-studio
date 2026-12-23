use crate::constants::COMPRESSION_RATE;
use crate::cut::{AnchorSpan, CaptionSpan, ChapterCard, Clip, CompressionSpan};
use crate::error::Result;
use crate::evidence::{PaletteId, Take, TargetValue};
use crate::time::latency_windows;

pub fn scene_title(pin: &str) -> String {
    let scene = pin.split('@').next().unwrap_or(pin);
    let mut spaced = String::with_capacity(scene.len());
    let mut prev_sep = false;
    for ch in scene.chars() {
        if ch == '-' || ch == '_' {
            if !prev_sep {
                spaced.push(' ');
                prev_sep = true;
            }
        } else {
            spaced.push(ch);
            prev_sep = false;
        }
    }

    let mut titled = String::with_capacity(spaced.len());
    let mut prev_is_word = false;
    for ch in spaced.chars() {
        let is_word = ch.is_ascii_alphanumeric() || ch == '_';
        if is_word && !prev_is_word {
            for upper in ch.to_uppercase() {
                titled.push(upper);
            }
        } else {
            titled.push(ch);
        }
        prev_is_word = is_word;
    }

    titled
        .chars()
        .take(60)
        .collect::<String>()
        .trim()
        .to_string()
}

pub fn initial_clip(pin: &str, take: &Take, title: Option<&str>) -> Result<Clip> {
    let disclosure = take.policy.as_ref().and_then(|p| p.disclosure.as_ref());
    let sample = pin == "studio@example";
    let default_compression: Vec<CompressionSpan> = latency_windows(&take.events)
        .into_iter()
        .map(|w| CompressionSpan {
            start_ms: w.start_ms,
            end_ms: w.end_ms,
            rate: COMPRESSION_RATE,
        })
        .collect();

    let mut clip = Clip {
        take: pin.to_string(),
        duration_ms: None,
        chapter: title.map(|t| ChapterCard {
            title: t.to_string(),
            subtitle: None,
            duration_ms: 1400,
        }),
        boundary: disclosure
            .map(|d| d.text.clone())
            .or_else(|| sample.then(|| "Synthetic example".to_string())),
        tint: disclosure.and_then(|d| d.tint).unwrap_or(PaletteId::Dark),
        spotlights: if sample {
            vec![AnchorSpan {
                start_ms: 3000,
                end_ms: 4700,
                target: TargetValue::Single("review".to_string()),
            }]
        } else {
            Vec::new()
        },
        punches: Vec::new(),
        captions: if sample {
            vec![CaptionSpan {
                start_ms: 0,
                end_ms: 2500,
                text: "Choose a tracked region to highlight it.".to_string(),
            }]
        } else {
            Vec::new()
        },
        compression: default_compression,
        press_rings: true,
    };

    clip.normalize()?;
    Ok(clip)
}
