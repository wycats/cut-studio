use cut_studio_core::font_metrics::geist_ttf_bytes;
use cut_studio_core::{
    ChapterState, OverlayScene, RoundedRect, SUBTITLE_LEADING, TextAnchor, TextRun,
};
use parley::{
    FontContext, FontFamily, FontFeatures, FontWeight, LayoutContext, PositionedLayoutItem,
    StyleProperty,
};
use swash::scale::{Render, ScaleContext, Source};
use swash::zeno::{Format, Vector};
use swash::{CacheKey, FontRef};
use tiny_skia::{
    BlendMode, Color, FillRule, GradientStop, LineCap, LineJoin, Mask, Paint, Path, PathBuilder,
    Pixmap, PixmapPaint, Point, RadialGradient, SpreadMode, Stroke, Transform,
};

use crate::color::parse_hex_rgb;
use crate::error::{MediaError, Result};

/// Native `OverlayScene` rasterizer backed by `tiny-skia` + `parley` + `swash` with the
/// embedded variable Geist font face (zero Chromium, zero `fontconfig`).
pub struct OverlayRasterizer {
    font_cx: FontContext,
    layout_cx: LayoutContext<[u8; 4]>,
    scale_cx: ScaleContext,
    geist_cache_key: CacheKey,
}

impl Default for OverlayRasterizer {
    fn default() -> Self {
        Self::new()
    }
}

impl OverlayRasterizer {
    pub fn new() -> Self {
        let mut font_cx = FontContext::new();
        font_cx
            .collection
            .register_fonts(geist_ttf_bytes().to_vec().into(), None);

        Self {
            font_cx,
            layout_cx: LayoutContext::new(),
            scale_cx: ScaleContext::new(),
            geist_cache_key: CacheKey::new(),
        }
    }

    /// Rasterize a typed `OverlayScene` into a premultiplied RGBA `tiny_skia::Pixmap` at
    /// `scale` (`1` for `1280x720`, `2` for `2560x1440`).
    pub fn rasterize(&mut self, scene: &OverlayScene, scale: u32) -> Result<Pixmap> {
        let s = scale.max(1);
        let sf = s as f32;
        let width = (scene.width.round() as u32) * s;
        let height = (scene.height.round() as u32) * s;

        let mut pixmap =
            Pixmap::new(width, height).ok_or_else(|| MediaError::InvalidDimensions {
                width,
                height,
                reason: "failed to allocate overlay pixmap".to_string(),
            })?;

        let paper_rgb = parse_hex_rgb(&scene.palette.paper)?;
        let ink_rgb = parse_hex_rgb(&scene.palette.ink)?;
        let chip_rgb = parse_hex_rgb(&scene.palette.chip)?;
        let accent_rgb = parse_hex_rgb(&scene.palette.accent)?;

        let root_tx = Transform::from_scale(sf, sf);

        // 1. Paper backdrop with optional even-odd rounded viewport cutout.
        {
            let mut pb = PathBuilder::new();
            push_rect(&mut pb, 0.0, 0.0, scene.width as f32, scene.height as f32);
            if let Some(cutout) = scene.frame_cutout {
                push_rounded_rect(&mut pb, cutout);
            }
            if let Some(path) = pb.finish() {
                let mut paint = solid_paint(paper_rgb, 1.0);
                paint.anti_alias = true;
                pixmap.fill_path(&path, &paint, FillRule::EvenOdd, root_tx, None);
            }
        }

        // 2. Elliptical radial accent wash on opening card frames.
        if let Some(wash) = scene.radial_wash {
            let alpha = (wash.strength * wash.opacity).clamp(0.0, 1.0) as f32;
            if alpha > 0.0 {
                let mut pb = PathBuilder::new();
                pb.push_circle(0.0, 0.0, 1.0);
                if let Some(unit_circle) = pb.finish() {
                    let stops = vec![
                        GradientStop::new(0.0, color_from_rgb(accent_rgb, alpha)),
                        GradientStop::new(1.0, color_from_rgb(accent_rgb, 0.0)),
                    ];
                    if let Some(shader) = RadialGradient::new(
                        Point::from_xy(0.0, 0.0),
                        0.0,
                        Point::from_xy(0.0, 0.0),
                        1.0,
                        stops,
                        SpreadMode::Pad,
                        Transform::identity(),
                    ) {
                        let mut paint = Paint {
                            shader,
                            anti_alias: true,
                            ..Paint::default()
                        };
                        paint.anti_alias = true;
                        let wash_tx = root_tx
                            .pre_translate(wash.cx as f32, wash.cy as f32)
                            .pre_scale(wash.rx as f32, wash.ry as f32);
                        pixmap.fill_path(&unit_circle, &paint, FillRule::Winding, wash_tx, None);
                    }
                }
            }
        }

        // 3. Boundary disclosure pill.
        if let Some(pill) = &scene.boundary_pill {
            if let Some(path) = rounded_rect_path(pill.rect) {
                let paint = solid_paint(chip_rgb, 1.0);
                pixmap.fill_path(&path, &paint, FillRule::Winding, root_tx, None);
            }
            self.draw_text_run(&mut pixmap, &pill.label, ink_rgb, 1.0, sf);
        }

        // 4. Opening chapter card OR non-chapter playback overlays.
        if let Some(card) = &scene.opening_card {
            let card_op = card.opacity.clamp(0.0, 1.0) as f32;
            match &card.rows {
                None => {
                    if let Some(rule) = card.accent_rule
                        && let Some(path) = rounded_rect_path(rule)
                    {
                        let paint = solid_paint(accent_rgb, card_op);
                        pixmap.fill_path(&path, &paint, FillRule::Winding, root_tx, None);
                    }
                    self.draw_text_run(&mut pixmap, &card.chapter, ink_rgb, card_op, sf);
                    if let Some(sub) = &card.subtitle {
                        self.draw_text_run(&mut pixmap, sub, ink_rgb, 0.74 * card_op, sf);
                    }
                }
                Some(rows) => {
                    for row in rows {
                        // Vertical connector between chapter markers.
                        if let Some((start_y, end_y)) = row.connector_y {
                            let mut pb = PathBuilder::new();
                            pb.move_to(182.0, start_y as f32);
                            pb.line_to(182.0, end_y as f32);
                            if let Some(path) = pb.finish() {
                                let paint = solid_paint(ink_rgb, 0.14 * card_op);
                                let stroke = Stroke {
                                    width: 1.0,
                                    ..Stroke::default()
                                };
                                pixmap.stroke_path(&path, &paint, &stroke, root_tx, None);
                            }
                        }

                        let is_current = row.state == ChapterState::Current;
                        if is_current && let Some(path) = rounded_rect_path(card.highlight) {
                            let fill = solid_paint(ink_rgb, 0.04 * card_op);
                            pixmap.fill_path(&path, &fill, FillRule::Winding, root_tx, None);
                            let border = solid_paint(ink_rgb, 0.10 * card_op);
                            let stroke = Stroke {
                                width: 1.0,
                                ..Stroke::default()
                            };
                            pixmap.stroke_path(&path, &border, &stroke, root_tx, None);
                        }

                        // Chapter progress marker (done checkmark, current halo+badge, upcoming ring).
                        self.draw_opening_marker(
                            &mut pixmap,
                            &row.marker,
                            accent_rgb,
                            paper_rgb,
                            ink_rgb,
                            card_op,
                            sf,
                        );

                        // Row title.
                        let title_alpha = match row.state {
                            ChapterState::Current => card_op,
                            ChapterState::Done => 0.48 * card_op,
                            ChapterState::Upcoming => 0.68 * card_op,
                        };
                        self.draw_text_run(&mut pixmap, &row.title, ink_rgb, title_alpha, sf);

                        if is_current && let Some(sub) = &card.subtitle {
                            self.draw_text_run(&mut pixmap, sub, ink_rgb, 0.74 * card_op, sf);
                        }
                    }
                }
            }
        } else {
            // Unconditional speed badge on accelerated frames.
            if let Some(badge) = &scene.speed_badge {
                self.draw_text_run(&mut pixmap, badge, accent_rgb, 1.0, sf);
            }

            // Bottom caption.
            if let Some(cap) = &scene.caption {
                let op = cap.opacity.clamp(0.0, 1.0) as f32;
                self.draw_text_run(&mut pixmap, &cap.label, ink_rgb, op, sf);
            }

            // Spotlight dim mask + focus borders + press ring, clipped to viewport cutout.
            if let Some(vp) = scene.frame_cutout
                && (scene.spotlight.is_some() || scene.press_ring.is_some())
            {
                let mut clip_mask =
                    Mask::new(width, height).ok_or_else(|| MediaError::InvalidDimensions {
                        width,
                        height,
                        reason: "failed to allocate clip mask".to_string(),
                    })?;
                if let Some(clip_path) = rounded_rect_path(vp) {
                    clip_mask.fill_path(&clip_path, FillRule::Winding, true, root_tx);
                }

                if let Some(spot) = &scene.spotlight {
                    let veil_op = spot.opacity.clamp(0.0, 1.0) as f32;
                    if veil_op > 0.0
                        && let Some(mut veil) = Pixmap::new(width, height)
                    {
                        let mut vp_pb = PathBuilder::new();
                        push_rect(
                            &mut vp_pb,
                            spot.viewport.x as f32,
                            spot.viewport.y as f32,
                            spot.viewport.width as f32,
                            spot.viewport.height as f32,
                        );
                        if let Some(vp_path) = vp_pb.finish() {
                            let dim_paint = solid_paint([0, 0, 0], 0.35 * veil_op);
                            veil.fill_path(&vp_path, &dim_paint, FillRule::Winding, root_tx, None);
                        }

                        // Punch each active focus out of the shared dim veil using DestinationOut
                        // so overlapping focuses form a clean union and staggered fades lift smoothly.
                        for (index, focus) in spot.focuses.iter().enumerate() {
                            let focus_op = spot
                                .focus_opacities
                                .get(index)
                                .copied()
                                .unwrap_or(spot.opacity)
                                .clamp(0.0, 1.0) as f32;
                            let cutout_op = (focus_op / veil_op).clamp(0.0, 1.0);
                            if cutout_op > 0.0
                                && let Some(focus_path) = rounded_rect_path(*focus)
                            {
                                let mut cut_paint = solid_paint([0, 0, 0], cutout_op);
                                cut_paint.blend_mode = BlendMode::DestinationOut;
                                veil.fill_path(
                                    &focus_path,
                                    &cut_paint,
                                    FillRule::Winding,
                                    root_tx,
                                    None,
                                );
                            }
                        }

                        pixmap.draw_pixmap(
                            0,
                            0,
                            veil.as_ref(),
                            &PixmapPaint::default(),
                            Transform::identity(),
                            Some(&clip_mask),
                        );
                    }

                    let outline_stroke = Stroke {
                        width: 1.5,
                        ..Stroke::default()
                    };
                    for (index, focus) in spot.focuses.iter().enumerate() {
                        let focus_op = spot
                            .focus_opacities
                            .get(index)
                            .copied()
                            .unwrap_or(spot.opacity)
                            .clamp(0.0, 1.0) as f32;
                        if focus_op > 0.0
                            && let Some(focus_path) = rounded_rect_path(*focus)
                        {
                            let outline_paint = solid_paint(accent_rgb, 0.75 * focus_op);
                            pixmap.stroke_path(
                                &focus_path,
                                &outline_paint,
                                &outline_stroke,
                                root_tx,
                                Some(&clip_mask),
                            );
                        }
                    }
                }

                if let Some(ring) = scene.press_ring {
                    let ring_op = ring.opacity.clamp(0.0, 1.0) as f32;
                    let dot_op = ring.dot_opacity.clamp(0.0, 1.0) as f32;

                    if ring.radius > 0.0
                        && ring_op > 0.0
                        && let Some(circle) =
                            circle_path(ring.x as f32, ring.y as f32, ring.radius as f32)
                    {
                        let paint = solid_paint(accent_rgb, ring_op);
                        let stroke = Stroke {
                            width: 2.0,
                            ..Stroke::default()
                        };
                        pixmap.stroke_path(&circle, &paint, &stroke, root_tx, Some(&clip_mask));
                    }

                    if dot_op > 0.0
                        && let Some(dot) = circle_path(ring.x as f32, ring.y as f32, 4.0)
                    {
                        let paint = solid_paint(accent_rgb, dot_op);
                        pixmap.fill_path(
                            &dot,
                            &paint,
                            FillRule::Winding,
                            root_tx,
                            Some(&clip_mask),
                        );
                    }
                }
            }

            // Crisp 1px viewport border.
            if let Some(border) = scene.viewport_border
                && let Some(path) = rounded_rect_path(border)
            {
                let paint = solid_paint(ink_rgb, 0.18);
                let stroke = Stroke {
                    width: 1.0,
                    ..Stroke::default()
                };
                pixmap.stroke_path(&path, &paint, &stroke, root_tx, None);
            }
        }

        Ok(pixmap)
    }

    #[allow(clippy::too_many_arguments)]
    fn draw_opening_marker(
        &mut self,
        pixmap: &mut Pixmap,
        marker: &cut_studio_core::OpeningMarker,
        accent_rgb: [u8; 3],
        paper_rgb: [u8; 3],
        ink_rgb: [u8; 3],
        card_op: f32,
        sf: f32,
    ) {
        let tx = Transform::from_scale(sf, sf)
            .pre_translate(marker.x as f32, marker.y as f32)
            .pre_scale(marker.scale as f32, marker.scale as f32);
        let r = marker.radius as f32;

        match marker.state {
            ChapterState::Done => {
                if let Some(c) = circle_path(0.0, 0.0, r) {
                    let paint = solid_paint(accent_rgb, 0.82 * card_op);
                    pixmap.fill_path(&c, &paint, FillRule::Winding, tx, None);
                }
                let mut pb = PathBuilder::new();
                pb.move_to(-7.0, 0.0);
                pb.line_to(-2.0, 5.0);
                pb.line_to(7.0, -5.0);
                if let Some(check) = pb.finish() {
                    let paint = solid_paint(paper_rgb, card_op);
                    let stroke = Stroke {
                        width: 2.6,
                        line_cap: LineCap::Round,
                        line_join: LineJoin::Round,
                        ..Stroke::default()
                    };
                    pixmap.stroke_path(&check, &paint, &stroke, tx, None);
                }
            }
            ChapterState::Current => {
                if let Some(halo) = circle_path(0.0, 0.0, 26.0) {
                    let paint = solid_paint(accent_rgb, 0.08 * card_op);
                    pixmap.fill_path(&halo, &paint, FillRule::Winding, tx, None);
                }
                if let Some(c) = circle_path(0.0, 0.0, r) {
                    let fill = solid_paint(accent_rgb, 0.13 * card_op);
                    pixmap.fill_path(&c, &fill, FillRule::Winding, tx, None);
                    let border = solid_paint(accent_rgb, card_op);
                    let stroke = Stroke {
                        width: 1.5,
                        ..Stroke::default()
                    };
                    pixmap.stroke_path(&c, &border, &stroke, tx, None);
                }
                let num_run = TextRun {
                    text: marker.number.clone(),
                    second_line: None,
                    x: marker.x,
                    y: marker.y,
                    size: 17.0 * marker.scale,
                    width: 40.0 * marker.scale,
                    anchor: TextAnchor::Middle,
                    weight: 600,
                    tracking: None,
                    tabular_nums: true,
                };
                self.draw_text_run(pixmap, &num_run, accent_rgb, card_op, sf);
            }
            ChapterState::Upcoming => {
                if let Some(c) = circle_path(0.0, 0.0, r) {
                    let border = solid_paint(ink_rgb, 0.22 * card_op);
                    let stroke = Stroke {
                        width: 1.0,
                        ..Stroke::default()
                    };
                    pixmap.stroke_path(&c, &border, &stroke, tx, None);
                }
                let num_run = TextRun {
                    text: marker.number.clone(),
                    second_line: None,
                    x: marker.x,
                    y: marker.y,
                    size: 17.0 * marker.scale,
                    width: 40.0 * marker.scale,
                    anchor: TextAnchor::Middle,
                    weight: 600,
                    tracking: None,
                    tabular_nums: true,
                };
                self.draw_text_run(pixmap, &num_run, ink_rgb, 0.58 * card_op, sf);
            }
        }
    }

    fn draw_text_run(
        &mut self,
        pixmap: &mut Pixmap,
        run: &TextRun,
        rgb: [u8; 3],
        opacity: f32,
        scale: f32,
    ) {
        if opacity <= 0.0 || run.size <= 0.0 {
            return;
        }

        let tracking_em = parse_tracking_em(run.tracking.as_deref());

        if !run.text.is_empty() {
            self.draw_single_line(
                pixmap,
                &run.text,
                (run.x as f32) * scale,
                (run.y as f32) * scale,
                (run.size as f32) * scale,
                f32::from(run.weight),
                tracking_em,
                run.anchor,
                run.tabular_nums,
                rgb,
                opacity,
            );
        }

        if let Some(second) = &run.second_line
            && !second.is_empty()
        {
            let second_y = run.y + run.size * SUBTITLE_LEADING;
            self.draw_single_line(
                pixmap,
                second,
                (run.x as f32) * scale,
                (second_y as f32) * scale,
                (run.size as f32) * scale,
                f32::from(run.weight),
                tracking_em,
                run.anchor,
                run.tabular_nums,
                rgb,
                opacity,
            );
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn draw_single_line(
        &mut self,
        pixmap: &mut Pixmap,
        text: &str,
        x_px: f32,
        center_y_px: f32,
        font_size_px: f32,
        weight: f32,
        tracking_em: f32,
        anchor: TextAnchor,
        tabular_nums: bool,
        rgb: [u8; 3],
        opacity: f32,
    ) {
        let mut builder = self
            .layout_cx
            .ranged_builder(&mut self.font_cx, text, 1.0, false);
        builder.push_default(StyleProperty::FontFamily(FontFamily::named("Geist")));
        builder.push_default(StyleProperty::FontSize(font_size_px));
        builder.push_default(StyleProperty::FontWeight(FontWeight::new(weight)));
        if tracking_em != 0.0 {
            builder.push_default(StyleProperty::LetterSpacing(tracking_em * font_size_px));
        }
        if tabular_nums {
            builder.push_default(StyleProperty::FontFeatures(FontFeatures::Source(
                std::borrow::Cow::Borrowed("tnum"),
            )));
        }

        let mut layout = builder.build(text);
        layout.break_all_lines(None);

        let line_width = layout.width();
        let origin_x = match anchor {
            TextAnchor::Start => x_px,
            TextAnchor::Middle => x_px - line_width * 0.5,
            TextAnchor::End => x_px - line_width,
        };

        let geist_data = geist_ttf_bytes();
        let swash_font = FontRef {
            data: geist_data,
            offset: 0,
            key: self.geist_cache_key,
        };

        for line in layout.lines() {
            for item in line.items() {
                let PositionedLayoutItem::GlyphRun(glyph_run) = item else {
                    continue;
                };

                let run = glyph_run.run();
                let metrics = run.font_metrics();
                // SVG `dominant-baseline="central"` centers the em-box optically on `center_y_px`.
                let baseline_y = center_y_px + (metrics.ascent - metrics.descent) * 0.5;

                let mut scaler = self
                    .scale_cx
                    .builder(swash_font)
                    .size(run.font_size())
                    .hint(false)
                    .variations(&[("wght", weight)])
                    .build();

                let mut run_x = origin_x + glyph_run.offset();
                for glyph in glyph_run.glyphs() {
                    let gx = run_x + glyph.x;
                    let gy = baseline_y + glyph.y;
                    run_x += glyph.advance;

                    let sub_x = gx - gx.floor();
                    let sub_y = gy - gy.floor();
                    let Some(image) = Render::new(&[Source::Outline])
                        .format(Format::Alpha)
                        .offset(Vector::new(sub_x, sub_y))
                        .render(&mut scaler, glyph.id as u16)
                    else {
                        continue;
                    };

                    let dst_x = gx.floor() as i32 + image.placement.left;
                    let dst_y = gy.floor() as i32 - image.placement.top;
                    blend_alpha_mask(
                        pixmap,
                        &image.data,
                        image.placement.width,
                        image.placement.height,
                        dst_x,
                        dst_y,
                        rgb,
                        opacity,
                    );
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn blend_alpha_mask(
    pixmap: &mut Pixmap,
    mask: &[u8],
    mask_w: u32,
    mask_h: u32,
    dst_x: i32,
    dst_y: i32,
    rgb: [u8; 3],
    opacity: f32,
) {
    let canvas_w = pixmap.width() as i32;
    let canvas_h = pixmap.height() as i32;
    let pixels = pixmap.data_mut();
    let op = opacity.clamp(0.0, 1.0);

    for row in 0..mask_h as i32 {
        let py = dst_y + row;
        if py < 0 || py >= canvas_h {
            continue;
        }
        let mask_row = (row as usize) * (mask_w as usize);
        let dst_row = (py as usize) * (canvas_w as usize) * 4;

        for col in 0..mask_w as i32 {
            let px = dst_x + col;
            if px < 0 || px >= canvas_w {
                continue;
            }
            let cov = mask[mask_row + (col as usize)];
            if cov == 0 {
                continue;
            }

            let sa = (f32::from(cov) / 255.0) * op;
            if sa <= 0.0 {
                continue;
            }

            let sr = f32::from(rgb[0]) * sa;
            let sg = f32::from(rgb[1]) * sa;
            let sb = f32::from(rgb[2]) * sa;
            let inv_a = 1.0 - sa;

            let idx = dst_row + (px as usize) * 4;
            let dr = f32::from(pixels[idx]);
            let dg = f32::from(pixels[idx + 1]);
            let db = f32::from(pixels[idx + 2]);
            let da = f32::from(pixels[idx + 3]);

            pixels[idx] = (sr + dr * inv_a).round().clamp(0.0, 255.0) as u8;
            pixels[idx + 1] = (sg + dg * inv_a).round().clamp(0.0, 255.0) as u8;
            pixels[idx + 2] = (sb + db * inv_a).round().clamp(0.0, 255.0) as u8;
            pixels[idx + 3] = (sa * 255.0 + da * inv_a).round().clamp(0.0, 255.0) as u8;
        }
    }
}

fn parse_tracking_em(tracking: Option<&str>) -> f32 {
    let Some(raw) = tracking else {
        return 0.0;
    };
    raw.trim()
        .strip_suffix("em")
        .unwrap_or(raw.trim())
        .parse::<f32>()
        .unwrap_or(0.0)
}

fn color_from_rgb(rgb: [u8; 3], alpha: f32) -> Color {
    Color::from_rgba8(
        rgb[0],
        rgb[1],
        rgb[2],
        (alpha.clamp(0.0, 1.0) * 255.0).round() as u8,
    )
}

fn solid_paint(rgb: [u8; 3], alpha: f32) -> Paint<'static> {
    let mut paint = Paint {
        anti_alias: true,
        ..Paint::default()
    };
    paint.set_color(color_from_rgb(rgb, alpha));
    paint
}

fn push_rect(pb: &mut PathBuilder, x: f32, y: f32, w: f32, h: f32) {
    pb.move_to(x, y);
    pb.line_to(x + w, y);
    pb.line_to(x + w, y + h);
    pb.line_to(x, y + h);
    pb.close();
}

fn push_rounded_rect(pb: &mut PathBuilder, rect: RoundedRect) {
    let x = rect.x as f32;
    let y = rect.y as f32;
    let w = rect.width as f32;
    let h = rect.height as f32;
    if w <= 0.0 || h <= 0.0 {
        return;
    }
    let r = (rect.radius as f32).clamp(0.0, (w * 0.5).min(h * 0.5));
    if r == 0.0 {
        push_rect(pb, x, y, w, h);
        return;
    }

    // Standard cubic Bezier approximation for quarter-circle arcs: k = 4 * (sqrt(2) - 1) / 3.
    const KAPPA: f32 = 0.552_284_8;
    let k = r * KAPPA;

    pb.move_to(x + r, y);
    pb.line_to(x + w - r, y);
    pb.cubic_to(x + w - r + k, y, x + w, y + r - k, x + w, y + r);
    pb.line_to(x + w, y + h - r);
    pb.cubic_to(x + w, y + h - r + k, x + w - r + k, y + h, x + w - r, y + h);
    pb.line_to(x + r, y + h);
    pb.cubic_to(x + r - k, y + h, x, y + h - r + k, x, y + h - r);
    pb.line_to(x, y + r);
    pb.cubic_to(x, y + r - k, x + r - k, y, x + r, y);
    pb.close();
}

fn rounded_rect_path(rect: RoundedRect) -> Option<Path> {
    let mut pb = PathBuilder::new();
    push_rounded_rect(&mut pb, rect);
    pb.finish()
}

fn circle_path(cx: f32, cy: f32, r: f32) -> Option<Path> {
    if r <= 0.0 {
        return None;
    }
    let mut pb = PathBuilder::new();
    pb.push_circle(cx, cy, r);
    pb.finish()
}
