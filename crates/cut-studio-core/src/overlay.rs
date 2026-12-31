use serde::{Deserialize, Serialize};
use unicode_segmentation::UnicodeSegmentation;

use crate::composition::{ChapterState, TimelineFrameState};
use crate::constants::{CANVAS_HEIGHT, CANVAS_WIDTH, format_speed_rate};
use crate::evidence::{PaletteId, Rect};
use crate::font_metrics::GeistMetrics;

pub const SUBTITLE_LEADING: f64 = 1.32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PaletteColors {
    pub paper: &'static str,
    pub ink: &'static str,
    pub chip: &'static str,
    pub accent: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OwnedPaletteColors {
    pub paper: String,
    pub ink: String,
    pub chip: String,
    pub accent: String,
}

pub fn palette_colors(id: PaletteId) -> PaletteColors {
    match id {
        PaletteId::Dark => PaletteColors {
            paper: "#101114",
            ink: "#fafafa",
            chip: "#303238",
            accent: "#9cd6ff",
        },
        PaletteId::Light => PaletteColors {
            paper: "#f1f2f4",
            ink: "#151619",
            chip: "#dfe2e7",
            accent: "#0059bc",
        },
        PaletteId::Preview => PaletteColors {
            paper: "#1b142a",
            ink: "#faf5ff",
            chip: "#493365",
            accent: "#e1c2ff",
        },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoundedRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub radius: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RadialWash {
    pub cx: f64,
    pub cy: f64,
    pub rx: f64,
    pub ry: f64,
    pub strength: f64,
    pub opacity: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TextAnchor {
    Start,
    Middle,
    End,
}

impl TextAnchor {
    pub fn as_svg_str(self) -> &'static str {
        match self {
            TextAnchor::Start => "start",
            TextAnchor::Middle => "middle",
            TextAnchor::End => "end",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextRun {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub second_line: Option<String>,
    pub x: f64,
    pub y: f64,
    pub size: f64,
    pub width: f64,
    pub anchor: TextAnchor,
    pub weight: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tracking: Option<String>,
    #[serde(default)]
    pub tabular_nums: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BoundaryPill {
    pub rect: RoundedRect,
    pub label: TextRun,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CaptionOverlay {
    pub label: TextRun,
    pub opacity: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpeningMarker {
    pub x: f64,
    pub y: f64,
    pub scale: f64,
    pub radius: f64,
    pub state: ChapterState,
    pub number: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpeningRow {
    pub clip_index: usize,
    pub state: ChapterState,
    pub title: TextRun,
    pub marker: OpeningMarker,
    pub hit_rect: Rect,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connector_y: Option<(f64, f64)>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpeningCard {
    pub opacity: f64,
    pub scale: f64,
    pub chapter: TextRun,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<TextRun>,
    pub highlight: RoundedRect,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<Vec<OpeningRow>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent_rule: Option<RoundedRect>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SpotlightOverlay {
    pub viewport: Rect,
    pub focuses: Vec<RoundedRect>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub focus_opacities: Vec<f64>,
    pub opacity: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PressRingOverlay {
    pub x: f64,
    pub y: f64,
    pub radius: f64,
    pub opacity: f64,
    pub dot_opacity: f64,
}

/// Exact text-field coordinates for Studio UI's inline `<textarea id="stage-text">` and
/// `+ Add caption` / `+ Add subtitle` buttons. Always populated even when `caption` or
/// `subtitle` is absent on the current frame.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LabelMetrics {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub size: f64,
    pub width: f64,
    pub anchor: TextAnchor,
    pub weight: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tracking: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LayoutRowMetrics {
    pub clip_index: usize,
    pub state: ChapterState,
    pub title: LabelMetrics,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OverlayLayoutMetrics {
    pub gutter: f64,
    pub size: f64,
    pub width: f64,
    pub boundary: LabelMetrics,
    pub chapter: LabelMetrics,
    pub subtitle: LabelMetrics,
    pub second: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<Vec<LayoutRowMetrics>>,
    pub scale: f64,
    pub highlight: Rect,
    pub caption: LabelMetrics,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OverlayScene {
    pub width: f64,
    pub height: f64,
    pub tint: PaletteId,
    pub palette: OwnedPaletteColors,
    pub gutter: f64,
    pub frame_cutout: Option<RoundedRect>,
    pub radial_wash: Option<RadialWash>,
    pub boundary_pill: Option<BoundaryPill>,
    pub speed_badge: Option<TextRun>,
    pub caption: Option<CaptionOverlay>,
    pub opening_card: Option<OpeningCard>,
    pub spotlight: Option<SpotlightOverlay>,
    pub press_ring: Option<PressRingOverlay>,
    pub viewport_border: Option<RoundedRect>,
    pub layout_metrics: OverlayLayoutMetrics,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SvgProjectionOptions {
    pub wash_id: String,
    pub clip_id: String,
}

impl Default for SvgProjectionOptions {
    fn default() -> Self {
        Self {
            wash_id: "opening-wash".to_string(),
            clip_id: "product".to_string(),
        }
    }
}

impl SvgProjectionOptions {
    pub fn with_prefix(prefix: &str) -> Self {
        Self {
            wash_id: format!("{prefix}-wash"),
            clip_id: format!("{prefix}-product"),
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn fit_label(
    text: &str,
    x: f64,
    y: f64,
    max_size: f64,
    max_width: f64,
    anchor: TextAnchor,
    weight: u16,
    tracking: Option<&str>,
) -> LabelMetrics {
    let tracking_em = if tracking.is_some() { -0.025 } else { 0.0 };
    let size = GeistMetrics::fit_font_size(text, max_size, max_width, weight as f32, tracking_em);
    LabelMetrics {
        text: text.to_string(),
        x,
        y,
        size,
        width: max_width,
        anchor,
        weight,
        tracking: tracking.map(str::to_string),
    }
}

impl LabelMetrics {
    fn to_text_run(&self, second_line: Option<String>) -> TextRun {
        TextRun {
            text: self.text.clone(),
            second_line: second_line.filter(|s| !s.is_empty()),
            x: self.x,
            y: self.y,
            size: self.size,
            width: self.width,
            anchor: self.anchor,
            weight: self.weight,
            tracking: self.tracking.clone(),
            tabular_nums: false,
        }
    }
}

fn subtitle_lines(text: &str, max_width: f64) -> (String, String) {
    if GeistMetrics::measure_px(text, 24.0, 430.0, 0.0) <= max_width * GeistMetrics::FIT_HEADROOM {
        return (text.to_string(), String::new());
    }

    let middle = text.len() / 2;
    let mut best_space: Option<(usize, usize)> = None;
    for (idx, ch) in text.char_indices() {
        if ch == ' ' {
            let dist = idx.abs_diff(middle);
            match best_space {
                None => best_space = Some((idx, dist)),
                Some((_, best_dist)) if dist < best_dist => best_space = Some((idx, dist)),
                _ => {}
            }
        }
    }

    if let Some((split, _)) = best_space {
        return (text[..=split].to_string(), text[split + 1..].to_string());
    }

    // Grapheme-safe split for long unspaced strings.
    let mut split_idx = text.len();
    for (idx, _) in text.grapheme_indices(true) {
        if idx >= middle {
            split_idx = idx;
            break;
        }
    }
    if split_idx == 0 {
        split_idx = text.len();
    }
    (text[..split_idx].to_string(), text[split_idx..].to_string())
}

fn marker_radius(state: ChapterState) -> f64 {
    match state {
        ChapterState::Done => 17.0,
        ChapterState::Current => 21.0,
        ChapterState::Upcoming => 19.0,
    }
}

pub fn overlay_layout(frame: &TimelineFrameState) -> OverlayLayoutMetrics {
    build_overlay_scene(frame).layout_metrics
}

pub fn build_overlay_scene(frame: &TimelineFrameState) -> OverlayScene {
    let pal = palette_colors(frame.tint);
    let palette = OwnedPaletteColors {
        paper: pal.paper.to_string(),
        ink: pal.ink.to_string(),
        chip: pal.chip.to_string(),
        accent: pal.accent.to_string(),
    };

    let gutter = 48.0_f64.min(frame.viewport.y);
    let size = 18.0_f64.min(gutter * 0.58);
    let mid = gutter / 2.0;

    let boundary_text = frame.boundary.as_deref().unwrap_or("");
    let measured_boundary_px = GeistMetrics::measure_px(boundary_text, size, 550.0, 0.0);
    let boundary_width = 960.0_f64.min(measured_boundary_px + size * 2.0);
    let boundary_metrics = fit_label(
        boundary_text,
        24.0 + boundary_width / 2.0,
        mid,
        size,
        (boundary_width - size).max(1.0),
        TextAnchor::Middle,
        550,
        None,
    );

    let center_x = CANVAS_WIDTH / 2.0;
    let center_y = CANVAS_HEIGHT / 2.0;
    let has_toc = frame.toc.is_some();
    let opening_width = if has_toc { 920.0 } else { 1080.0 };
    let (first_sub, second_sub) = subtitle_lines(
        frame.chapter_subtitle.as_deref().unwrap_or(""),
        opening_width,
    );
    let extra = if !second_sub.is_empty() {
        80.0
    } else if !first_sub.is_empty() {
        48.0
    } else {
        0.0
    };
    let pitch = 88.0;
    let toc_len = frame.toc.as_ref().map_or(0, Vec::len);
    let total_height = (toc_len as f64) * pitch + extra;
    let scale = if has_toc && total_height > 0.0 {
        1.0_f64.min(560.0 / total_height)
    } else {
        1.0
    };
    let tracking = Some("-0.025em");

    let mut opening_rows: Option<Vec<OpeningRow>> = None;
    let mut layout_rows: Option<Vec<LayoutRowMetrics>> = None;
    let mut current_title_metrics: Option<LabelMetrics> = None;

    if let Some(toc) = &frame.toc {
        let mut raw_titles: Vec<(usize, ChapterState, LabelMetrics)> =
            Vec::with_capacity(toc.len());
        for (index, item) in toc.iter().enumerate() {
            let is_current = item.state == ChapterState::Current;
            let text = if is_current {
                frame.chapter.as_deref().unwrap_or(&item.title)
            } else {
                &item.title
            };
            let offset = (index as f64 + 0.5) * pitch - total_height / 2.0
                + if item.state == ChapterState::Upcoming {
                    extra
                } else {
                    0.0
                };
            let max_title_size = (if is_current { 46.0 } else { 38.0 }) * scale;
            let weight = if is_current { 630 } else { 450 };
            let title_label = fit_label(
                text,
                232.0,
                center_y + 8.0 + offset * scale,
                max_title_size,
                opening_width,
                TextAnchor::Start,
                weight,
                tracking,
            );
            if is_current {
                current_title_metrics = Some(title_label.clone());
            }
            raw_titles.push((item.clip_index, item.state, title_label));
        }

        let mut rows = Vec::with_capacity(raw_titles.len());
        for (index, (clip_index, state, title_label)) in raw_titles.iter().enumerate() {
            let connector_y = raw_titles
                .get(index + 1)
                .map(|(_, next_state, next_title)| {
                    let start = title_label.y + marker_radius(*state) * scale;
                    let end = next_title.y - marker_radius(*next_state) * scale;
                    (start, end)
                });
            let hit_rect = Rect {
                x: 128.0,
                y: title_label.y - 28.0 * scale,
                width: 1056.0,
                height: 56.0 * scale,
            };
            rows.push(OpeningRow {
                clip_index: *clip_index,
                state: *state,
                title: title_label.to_text_run(None),
                marker: OpeningMarker {
                    x: 182.0,
                    y: title_label.y,
                    scale,
                    radius: marker_radius(*state),
                    state: *state,
                    number: format!("{:02}", index + 1),
                },
                hit_rect,
                connector_y,
            });
        }
        layout_rows = Some(
            raw_titles
                .iter()
                .map(|(clip_index, state, title)| LayoutRowMetrics {
                    clip_index: *clip_index,
                    state: *state,
                    title: title.clone(),
                })
                .collect(),
        );
        opening_rows = Some(rows);
    }

    let chapter_metrics = current_title_metrics.unwrap_or_else(|| {
        fit_label(
            frame.chapter.as_deref().unwrap_or(""),
            center_x,
            center_y,
            54.0,
            1140.0,
            TextAnchor::Middle,
            550,
            tracking,
        )
    });

    let first_em = GeistMetrics::measure_em(&first_sub, 430.0, 0.0);
    let second_em = GeistMetrics::measure_em(&second_sub, 430.0, 0.0);
    let subtitle_size =
        GeistMetrics::fit_font_size_em(first_em.max(second_em), 24.0 * scale, opening_width);
    let subtitle_metrics = LabelMetrics {
        text: first_sub.clone(),
        x: chapter_metrics.x,
        y: chapter_metrics.y + if has_toc { 49.0 * scale } else { 60.0 },
        size: subtitle_size,
        width: opening_width,
        anchor: chapter_metrics.anchor,
        weight: 430,
        tracking: None,
    };

    let highlight_rect = Rect {
        x: 128.0,
        y: chapter_metrics.y - 36.0 * scale,
        width: 1056.0,
        height: (72.0 + extra) * scale,
    };

    let caption_metrics = fit_label(
        frame.caption.as_deref().unwrap_or(""),
        CANVAS_WIDTH / 2.0,
        CANVAS_HEIGHT - mid + frame.caption_offset_y,
        size * 1.1,
        1190.0,
        TextAnchor::Middle,
        550,
        None,
    );

    let layout_metrics = OverlayLayoutMetrics {
        gutter,
        size,
        width: boundary_width,
        boundary: boundary_metrics.clone(),
        chapter: chapter_metrics.clone(),
        subtitle: subtitle_metrics.clone(),
        second: second_sub.clone(),
        rows: layout_rows,
        scale,
        highlight: highlight_rect,
        caption: caption_metrics.clone(),
    };

    let is_chapter = frame.chapter.is_some();

    let frame_cutout = if is_chapter {
        None
    } else {
        Some(RoundedRect {
            x: frame.viewport.x,
            y: frame.viewport.y,
            width: frame.viewport.width,
            height: frame.viewport.height,
            radius: 10.0,
        })
    };

    let radial_wash = if is_chapter {
        Some(RadialWash {
            cx: if opening_rows.is_some() {
                476.0
            } else {
                CANVAS_WIDTH / 2.0
            },
            cy: highlight_rect.y + highlight_rect.height / 2.0,
            rx: 720.0,
            ry: 340.0,
            strength: if frame.tint == PaletteId::Light {
                0.05
            } else {
                0.07
            },
            opacity: frame.chapter_opacity,
        })
    } else {
        None
    };

    let boundary_pill = frame.boundary.as_ref().map(|_| BoundaryPill {
        rect: RoundedRect {
            x: 24.0,
            y: gutter * 0.09,
            width: boundary_width,
            height: gutter * 0.82,
            radius: mid,
        },
        label: boundary_metrics.to_text_run(None),
    });

    // Unconditional output honesty: every accelerated non-chapter frame emits the rate badge.
    let speed_badge = if !is_chapter && frame.rate > 1.0 {
        let badge_text = format_speed_rate(frame.rate);
        let m = fit_label(
            &badge_text,
            CANVAS_WIDTH - 50.0,
            mid,
            size,
            70.0,
            TextAnchor::Middle,
            550,
            None,
        );
        Some(m.to_text_run(None))
    } else {
        None
    };

    let caption = if !is_chapter && frame.caption.is_some() {
        Some(CaptionOverlay {
            label: caption_metrics.to_text_run(None),
            opacity: frame.caption_opacity,
        })
    } else {
        None
    };

    let opening_card = if is_chapter {
        let subtitle = frame
            .chapter_subtitle
            .as_ref()
            .map(|_| subtitle_metrics.to_text_run(Some(second_sub)));
        let accent_rule = if opening_rows.is_none() {
            Some(RoundedRect {
                x: CANVAS_WIDTH / 2.0 - 40.0,
                y: 291.0,
                width: 80.0,
                height: 4.0,
                radius: 2.0,
            })
        } else {
            None
        };
        Some(OpeningCard {
            opacity: frame.chapter_opacity,
            scale,
            chapter: chapter_metrics.to_text_run(None),
            subtitle,
            highlight: RoundedRect {
                x: highlight_rect.x,
                y: highlight_rect.y,
                width: highlight_rect.width,
                height: highlight_rect.height,
                radius: 14.0,
            },
            rows: opening_rows,
            accent_rule,
        })
    } else {
        None
    };

    let spotlight = if !is_chapter {
        let groups: Vec<(Vec<Rect>, f64)> = match &frame.active_spotlights {
            Some(items) if !items.is_empty() => items
                .iter()
                .filter(|item| !item.rects.is_empty())
                .map(|item| (item.rects.clone(), item.opacity))
                .collect(),
            _ => {
                let fallback: Vec<Rect> = match (&frame.spotlight_rects, frame.spotlight) {
                    (Some(rects), _) if !rects.is_empty() => rects.clone(),
                    (_, Some(single)) => vec![single],
                    _ => Vec::new(),
                };
                if fallback.is_empty() {
                    Vec::new()
                } else {
                    vec![(fallback, frame.spotlight_opacity)]
                }
            }
        };

        if groups.is_empty() {
            None
        } else {
            let margin = 6.0;
            let min_x = frame.viewport.x + margin;
            let min_y = frame.viewport.y + margin;
            let max_x = frame.viewport.x + frame.viewport.width - margin;
            let max_y = frame.viewport.y + frame.viewport.height - margin;

            let mut focuses = Vec::new();
            let mut focus_opacities = Vec::new();
            let mut max_opacity = 0.0_f64;

            for (regions, item_opacity) in groups {
                let multi_box = regions.len() > 1;
                let pad_x = if multi_box { 3.0 } else { 4.0 };
                let pad_y = if multi_box { 1.0 } else { 4.0 };
                let radius = if multi_box { 4.0 } else { 8.0 };

                let mut added_any = false;
                for r in regions {
                    let left = min_x.max(r.x - pad_x);
                    let top = min_y.max(r.y - pad_y);
                    let right = max_x.min(r.x + r.width + pad_x);
                    let bottom = max_y.min(r.y + r.height + pad_y);
                    let w = (right - left).max(0.0);
                    let h = (bottom - top).max(0.0);
                    if w > 0.0 && h > 0.0 {
                        focuses.push(RoundedRect {
                            x: left,
                            y: top,
                            width: w,
                            height: h,
                            radius,
                        });
                        focus_opacities.push(item_opacity);
                        added_any = true;
                    }
                }
                if added_any {
                    max_opacity = max_opacity.max(item_opacity);
                }
            }

            if focuses.is_empty() {
                None
            } else {
                Some(SpotlightOverlay {
                    viewport: frame.viewport,
                    focuses,
                    focus_opacities,
                    opacity: max_opacity.max(frame.spotlight_opacity),
                })
            }
        }
    } else {
        None
    };

    let press_ring = if !is_chapter {
        frame.ring.map(|r| PressRingOverlay {
            x: r.x,
            y: r.y,
            radius: r.radius,
            opacity: r.opacity,
            dot_opacity: r.dot_opacity,
        })
    } else {
        None
    };

    let viewport_border = frame_cutout;

    OverlayScene {
        width: CANVAS_WIDTH,
        height: CANVAS_HEIGHT,
        tint: frame.tint,
        palette,
        gutter,
        frame_cutout,
        radial_wash,
        boundary_pill,
        speed_badge,
        caption,
        opening_card,
        spotlight,
        press_ring,
        viewport_border,
        layout_metrics,
    }
}

fn escape_xml(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn rounded_rect_path(x: f64, y: f64, width: f64, height: f64, radius: f64) -> String {
    if radius == 0.0 {
        return format!("M{x} {y}h{width}v{height}h-{width}Z");
    }
    let r = radius.min(width / 2.0).min(height / 2.0);
    let w = width - 2.0 * r;
    let h = height - 2.0 * r;
    let arc = format!("a{r} {r} 0 0 1");
    format!(
        "M{} {y}h{w}{arc} {r} {r}v{h}{arc} {} {r}h{} {arc} {} {}v{} {arc} {r} {}Z",
        x + r,
        -r,
        -w,
        -r,
        -r,
        -h,
        -r
    )
    // Remove extra space before arc for compact SVG path equivalence
    .replace(" a", "a")
}

fn svg_text(run: &TextRun) -> String {
    let spacing = match &run.tracking {
        Some(t) => format!(" letter-spacing=\"{t}\""),
        None => String::new(),
    };
    let style = if run.tabular_nums {
        " style=\"font-variant-numeric:tabular-nums\""
    } else {
        ""
    };
    let second = match &run.second_line {
        Some(cont) if !cont.is_empty() => format!(
            "<tspan x=\"{}\" dy=\"{SUBTITLE_LEADING}em\">{}</tspan>",
            run.x,
            escape_xml(cont)
        ),
        _ => String::new(),
    };
    format!(
        "<text x=\"{}\" y=\"{}\" font-size=\"{}\" font-weight=\"{}\"{spacing}{style} text-anchor=\"{}\" dominant-baseline=\"central\">{}{second}</text>",
        run.x,
        run.y,
        run.size,
        run.weight,
        run.anchor.as_svg_str(),
        escape_xml(&run.text),
    )
}

fn svg_marker(marker: &OpeningMarker, palette: &OwnedPaletteColors) -> String {
    let r = marker.radius;
    match marker.state {
        ChapterState::Done => format!(
            "<circle r=\"{r}\" fill=\"{}\" opacity=\".82\"/>\
             <path d=\"M-7 0l5 5L7 -5\" fill=\"none\" stroke=\"{}\" stroke-width=\"2.6\" stroke-linecap=\"round\" stroke-linejoin=\"round\"/>",
            palette.accent, palette.paper
        ),
        ChapterState::Current => format!(
            "<circle r=\"26\" fill=\"{}\" opacity=\".08\"/>\
             <circle r=\"{r}\" fill=\"{}\" fill-opacity=\".13\" stroke=\"{}\" stroke-width=\"1.5\"/>\
             <text fill=\"{}\" text-anchor=\"middle\" dominant-baseline=\"central\" font-size=\"17\" font-weight=\"600\" style=\"font-variant-numeric:tabular-nums\">{}</text>",
            palette.accent, palette.accent, palette.accent, palette.accent, marker.number
        ),
        ChapterState::Upcoming => format!(
            "<circle r=\"{r}\" fill=\"none\" stroke=\"{}\" stroke-opacity=\".22\"/>\
             <text opacity=\".58\" text-anchor=\"middle\" dominant-baseline=\"central\" font-size=\"17\" font-weight=\"600\" style=\"font-variant-numeric:tabular-nums\">{}</text>",
            palette.ink, marker.number
        ),
    }
}

/// Project a typed `OverlayScene` into interactive browser DOM SVG preserving all
/// Studio UI `[data-field]`, `[data-state]`, `[data-clip-index]`, `<tspan>`, and
/// `<path fill="black">` contracts, with scoped `<defs>` IDs for multi-instance rendering.
pub fn project_overlay_svg(scene: &OverlayScene, options: &SvgProjectionOptions) -> String {
    let pal = &scene.palette;
    let page = rounded_rect_path(0.0, 0.0, scene.width, scene.height, 0.0);
    let cutout = match scene.frame_cutout {
        Some(c) => rounded_rect_path(c.x, c.y, c.width, c.height, c.radius),
        None => String::new(),
    };

    let mut out = format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {} {}\" width=\"100%\" height=\"100%\" font-family=\"Geist, sans-serif\" font-weight=\"550\" fill=\"{}\">\
         <path fill=\"{}\" fill-rule=\"evenodd\" d=\"{page}{cutout}\"/>",
        scene.width, scene.height, pal.ink, pal.paper
    );

    if let Some(wash) = scene.radial_wash {
        let strength = if (wash.strength - 0.05).abs() < 1e-6 {
            ".05"
        } else {
            ".07"
        };
        out.push_str(&format!(
            "<defs><radialGradient id=\"{}\">\
             <stop stop-color=\"{}\" stop-opacity=\"{strength}\"/>\
             <stop offset=\"1\" stop-color=\"{}\" stop-opacity=\"0\"/>\
             </radialGradient></defs>\
             <ellipse cx=\"{}\" cy=\"{}\" rx=\"{}\" ry=\"{}\" fill=\"url(#{})\" opacity=\"{}\"/>",
            options.wash_id,
            pal.accent,
            pal.accent,
            wash.cx,
            wash.cy,
            wash.rx,
            wash.ry,
            options.wash_id,
            wash.opacity
        ));
    }

    if let Some(pill) = &scene.boundary_pill {
        out.push_str(&format!(
            "<g data-field=\"boundary\">\
             <rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\" rx=\"{}\" fill=\"{}\"/>\
             {}</g>",
            pill.rect.x,
            pill.rect.y,
            pill.rect.width,
            pill.rect.height,
            pill.rect.radius,
            pal.chip,
            svg_text(&pill.label)
        ));
    }

    if let Some(card) = &scene.opening_card {
        let detail = match &card.subtitle {
            Some(sub) => format!(
                "<g data-field=\"subtitle\" fill-opacity=\".74\" opacity=\"{}\">{}</g>",
                card.opacity,
                svg_text(sub)
            ),
            None => String::new(),
        };

        match &card.rows {
            None => {
                let rule = card.accent_rule.expect("centered card has accent rule");
                out.push_str(&format!(
                    "<g data-field=\"chapter\" opacity=\"{}\">\
                     <rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\" rx=\"{}\" fill=\"{}\"/>\
                     {}</g>{detail}",
                    card.opacity,
                    rule.x,
                    rule.y,
                    rule.width,
                    rule.height,
                    rule.radius,
                    pal.accent,
                    svg_text(&card.chapter)
                ));
            }
            Some(rows) => {
                for row in rows {
                    if let Some((start_y, end_y)) = row.connector_y {
                        out.push_str(&format!(
                            "<path d=\"M182 {start_y}V{end_y}\" stroke=\"{}\" stroke-opacity=\".14\" opacity=\"{}\"/>",
                            pal.ink, card.opacity
                        ));
                    }

                    let is_current = row.state == ChapterState::Current;
                    if is_current {
                        out.push_str(&format!(
                            "<g data-state=\"current\">\
                             <rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\" rx=\"{}\" fill-opacity=\".04\" stroke=\"{}\" stroke-opacity=\".1\" opacity=\"{}\"/>",
                            card.highlight.x,
                            card.highlight.y,
                            card.highlight.width,
                            card.highlight.height,
                            card.highlight.radius,
                            pal.ink,
                            card.opacity
                        ));
                    } else {
                        let state_str = match row.state {
                            ChapterState::Done => "done",
                            ChapterState::Upcoming => "upcoming",
                            ChapterState::Current => "current",
                        };
                        out.push_str(&format!(
                            "<g data-state=\"{state_str}\" data-clip-index=\"{}\">\
                             <rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\" fill=\"transparent\"/>",
                            row.clip_index,
                            row.hit_rect.x,
                            row.hit_rect.y,
                            row.hit_rect.width,
                            row.hit_rect.height
                        ));
                    }

                    let title_attr = if is_current {
                        "data-field=\"chapter\"".to_string()
                    } else {
                        let op = if row.state == ChapterState::Done {
                            "0.48"
                        } else {
                            "0.68"
                        };
                        format!("fill-opacity=\"{op}\"")
                    };

                    out.push_str(&format!(
                        "<g transform=\"translate({} {}) scale({})\" opacity=\"{}\">{}</g>\
                         <g {title_attr} opacity=\"{}\">{}</g>{}</g>",
                        row.marker.x,
                        row.marker.y,
                        row.marker.scale,
                        card.opacity,
                        svg_marker(&row.marker, pal),
                        card.opacity,
                        svg_text(&row.title),
                        if is_current { detail.as_str() } else { "" }
                    ));
                }
            }
        }
    } else {
        if let Some(badge) = &scene.speed_badge {
            out.push_str(&format!(
                "<g fill=\"{}\">{}</g>",
                pal.accent,
                svg_text(badge)
            ));
        }

        if let Some(cap) = &scene.caption {
            out.push_str(&format!(
                "<g data-field=\"caption\" opacity=\"{}\">{}</g>",
                cap.opacity,
                svg_text(&cap.label)
            ));
        }

        if let Some(vp) = scene.frame_cutout {
            out.push_str(&format!(
                "<clipPath id=\"{}\"><rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\" rx=\"{}\"/></clipPath>\
                 <g clip-path=\"url(#{})\">",
                options.clip_id, vp.x, vp.y, vp.width, vp.height, vp.radius, options.clip_id
            ));

            if let Some(spot) = &scene.spotlight {
                let veil_op = spot.opacity.clamp(0.0, 1.0);
                let mask_id = format!("{}-spot-mask", options.clip_id);
                let mut cutouts = String::new();
                let mut outlines = String::new();
                for (index, f) in spot.focuses.iter().enumerate() {
                    let focus_op = spot
                        .focus_opacities
                        .get(index)
                        .copied()
                        .unwrap_or(veil_op)
                        .clamp(0.0, 1.0);
                    let cutout_op = if veil_op > 0.0 {
                        (focus_op / veil_op).clamp(0.0, 1.0)
                    } else {
                        0.0
                    };
                    cutouts.push_str(&format!(
                        "<rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\" rx=\"{}\" fill=\"black\" fill-opacity=\"{cutout_op}\"/>",
                        f.x, f.y, f.width, f.height, f.radius
                    ));
                    outlines.push_str(&format!(
                        "<rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\" rx=\"{}\" fill=\"none\" stroke=\"{}\" stroke-width=\"1.5\" stroke-opacity=\"{}\"/>",
                        f.x,
                        f.y,
                        f.width,
                        f.height,
                        f.radius,
                        pal.accent,
                        0.75 * focus_op
                    ));
                }
                out.push_str(&format!(
                    "<defs><mask id=\"{mask_id}\" maskUnits=\"userSpaceOnUse\" x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\">\
                     <rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\" fill=\"white\"/>\
                     {cutouts}</mask></defs>\
                     <g>\
                     <rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\" fill=\"black\" fill-opacity=\"{}\" mask=\"url(#{mask_id})\"/>\
                     {outlines}</g>",
                    spot.viewport.x,
                    spot.viewport.y,
                    spot.viewport.width,
                    spot.viewport.height,
                    spot.viewport.x,
                    spot.viewport.y,
                    spot.viewport.width,
                    spot.viewport.height,
                    spot.viewport.x,
                    spot.viewport.y,
                    spot.viewport.width,
                    spot.viewport.height,
                    0.35 * veil_op
                ));
            }

            if let Some(ring) = scene.press_ring {
                out.push_str(&format!(
                    "<circle cx=\"{}\" cy=\"{}\" r=\"{}\" stroke=\"{}\" stroke-width=\"2\" fill=\"none\" opacity=\"{}\"/>\
                     <circle cx=\"{}\" cy=\"{}\" r=\"4\" fill=\"{}\" opacity=\"{}\"/>",
                    ring.x,
                    ring.y,
                    ring.radius,
                    pal.accent,
                    ring.opacity,
                    ring.x,
                    ring.y,
                    pal.accent,
                    ring.dot_opacity
                ));
            }

            out.push_str("</g>");
        }

        if let Some(border) = scene.viewport_border {
            out.push_str(&format!(
                "<rect x=\"{}\" y=\"{}\" width=\"{}\" height=\"{}\" rx=\"{}\" fill=\"none\" stroke=\"{}\" stroke-width=\"1\" stroke-opacity=\".18\"/>",
                border.x, border.y, border.width, border.height, border.radius, pal.ink
            ));
        }
    }

    out.push_str("</svg>");
    out
}

pub fn render_overlay(frame: &TimelineFrameState, options: &SvgProjectionOptions) -> String {
    let scene = build_overlay_scene(frame);
    project_overlay_svg(&scene, options)
}
