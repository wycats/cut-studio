use std::sync::OnceLock;

use skrifa::instance::{LocationRef, Size};
use skrifa::prelude::MetadataProvider;
use skrifa::{FontRef, Tag};

/// Embedded `@fontsource-variable/geist` (`geist-latin-wght-normal.woff2`, 29.4 KB, OFL-1.1).
pub const GEIST_WOFF2: &[u8] = include_bytes!("../assets/geist-latin-wght-normal.woff2");

static GEIST_TTF: OnceLock<Vec<u8>> = OnceLock::new();

pub fn geist_ttf_bytes() -> &'static [u8] {
    GEIST_TTF.get_or_init(|| {
        wuff::decompress_woff2(GEIST_WOFF2)
            .expect("embedded Geist variable WOFF2 must decompress cleanly")
    })
}

/// Real variable-weight Geist font metric evaluator backed by `skrifa` (`HVAR` + `hmtx`).
/// Works identically natively and on `wasm32-unknown-unknown` with zero system fontconfig.
pub struct GeistMetrics;

impl GeistMetrics {
    /// Measure text advance width in `em` units at a given CSS variable `wght` (100..=900)
    /// and optional letter-spacing in `em` (e.g., `-0.025`).
    pub fn measure_em(text: &str, weight: f32, tracking_em: f32) -> f64 {
        if text.is_empty() {
            return 0.0;
        }

        let font = FontRef::new(geist_ttf_bytes()).expect("embedded Geist TTF must parse");
        let wght_tag = Tag::new(b"wght");
        let location = font.axes().location([(wght_tag, weight)]);
        let loc_ref = LocationRef::new(location.coords());

        let charmap = font.charmap();
        let glyph_metrics = font.glyph_metrics(Size::unscaled(), loc_ref);
        let upem = font.metrics(Size::unscaled(), loc_ref).units_per_em as f64;

        let mut total_em = 0.0_f64;
        let mut char_count = 0usize;

        for ch in text.chars() {
            char_count += 1;
            let advance_units = charmap
                .map(ch)
                .and_then(|gid| glyph_metrics.advance_width(gid))
                .map(f64::from)
                // Fallback for non-Latin glyphs outside the embedded Latin subset (e.g., CJK/emoji).
                .unwrap_or(upem * 0.65);
            total_em += advance_units / upem;
        }

        if char_count > 1 && tracking_em != 0.0 {
            total_em += (tracking_em as f64) * ((char_count - 1) as f64);
        }

        total_em.max(0.0)
    }

    /// Measure text width in logical pixels at a specific `font_size` (px), variable `weight`,
    /// and optional `tracking_em`.
    pub fn measure_px(text: &str, font_size: f64, weight: f32, tracking_em: f32) -> f64 {
        Self::measure_em(text, weight, tracking_em) * font_size
    }

    /// Cross-platform rasterizer headroom (4%) applied when shrinking text to fit a container,
    /// leaving tolerance for FreeType/DirectWrite glyph hinting and `<textarea>` caret width.
    pub const FIT_HEADROOM: f64 = 0.96;

    /// Compute the largest font size `<= max_size` that fits an already-measured `width_em`
    /// within `max_width` px, preserving `FIT_HEADROOM` when shrinking is required.
    pub fn fit_font_size_em(width_em: f64, max_size: f64, max_width: f64) -> f64 {
        let clamped_em = width_em.max(1.0);
        max_size.min((max_width * Self::FIT_HEADROOM) / clamped_em)
    }

    /// Compute the largest font size `<= max_size` that fits `text` within `max_width` px.
    pub fn fit_font_size(
        text: &str,
        max_size: f64,
        max_width: f64,
        weight: f32,
        tracking_em: f32,
    ) -> f64 {
        let width_em = Self::measure_em(text, weight, tracking_em);
        Self::fit_font_size_em(width_em, max_size, max_width)
    }
}
