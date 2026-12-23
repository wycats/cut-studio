use crate::composition::{CaptionCue, Composition};

fn format_clock(ms: u64) -> String {
    let hours = ms / 3_600_000;
    let minutes = (ms / 60_000) % 60;
    let seconds = (ms / 1_000) % 60;
    let millis = ms % 1_000;
    format!("{hours:02}:{minutes:02}:{seconds:02}.{millis:03}")
}

fn escape_vtt(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

pub fn format_webvtt(cues: &[CaptionCue]) -> String {
    let mut out = String::from("WEBVTT\n\n");
    for cue in cues {
        out.push_str(&format_clock(cue.start_ms));
        out.push_str(" --> ");
        out.push_str(&format_clock(cue.end_ms));
        out.push('\n');
        out.push_str(&escape_vtt(&cue.text));
        out.push_str("\n\n");
    }
    out
}

pub fn webvtt(composition: &Composition) -> String {
    format_webvtt(&composition.captions())
}
