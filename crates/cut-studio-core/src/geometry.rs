use serde::{Deserialize, Serialize};

use crate::constants::{CANVAS_HEIGHT, CANVAS_WIDTH};
use crate::evidence::{Rect, Take};

/// Normalized 0..1 coordinates relative to the captured surface.
pub type NormalizedRect = Rect;

/// Native capture pixel coordinates (even-aligned for video crops).
pub type PixelRect = Rect;

/// Logical presentation canvas coordinates (1280x720).
pub type CanvasRect = Rect;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectionView {
    pub crop: PixelRect,
    pub viewport: CanvasRect,
}

#[inline]
pub fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

pub fn ease_out_cubic(t: f64) -> f64 {
    1.0 - (1.0 - t).powi(3)
}

pub fn ease_in_out_cubic(t: f64) -> f64 {
    if t < 0.5 {
        4.0 * t.powi(3)
    } else {
        1.0 - 4.0 * (1.0 - t).powi(3)
    }
}

pub fn envelope(
    elapsed: f64,
    duration: f64,
    enter_ms: f64,
    exit_ms: f64,
    enter_ease: fn(f64) -> f64,
    exit_ease: fn(f64) -> f64,
) -> f64 {
    if elapsed <= 0.0 || elapsed >= duration {
        return 0.0;
    }

    let enter = enter_ms.min(duration / 2.0);
    let exit = exit_ms.min(duration / 2.0);
    if elapsed < enter {
        return enter_ease(elapsed / enter);
    }
    if elapsed > duration - exit {
        return 1.0 - exit_ease((elapsed - duration + exit) / exit);
    }

    1.0
}

fn even(n: f64) -> f64 {
    2.0_f64.max((n / 2.0).floor() * 2.0)
}

fn mix_even(from: f64, to: f64, zoom: f64) -> f64 {
    2.0 * js_round((from + (to - from) * zoom) / 2.0)
}

pub fn compute_geometry(
    take: &Take,
    inset: f64,
    focus: Option<NormalizedRect>,
    zoom: f64,
) -> ProjectionView {
    let width = take.media.width() as f64;
    let height = take.media.height() as f64;
    let d = take.media.scale().as_f64();

    let fit = 1.0_f64
        .min((CANVAS_WIDTH * d * inset) / width)
        .min((CANVAS_HEIGHT * d * inset) / height);
    let w = even(width * fit);
    let h = even(height * fit);
    let viewport = CanvasRect {
        x: (CANVAS_WIDTH - w / d) / 2.0,
        y: (CANVAS_HEIGHT - h / d) / 2.0,
        width: w / d,
        height: h / d,
    };

    let full = PixelRect {
        x: 0.0,
        y: 0.0,
        width: even(width),
        height: even(height),
    };
    let Some(focus) = focus else {
        return ProjectionView {
            viewport,
            crop: full,
        };
    };
    if zoom == 0.0 {
        return ProjectionView {
            viewport,
            crop: full,
        };
    }

    // Pin the crop at attachment time: subsequent scrolling must not pan editor text.
    let ratio = 1.0_f64.min(fit.max(1.0 / 1.35).max(focus.width).max(focus.height));

    let axis = |size: f64, center: f64| -> (f64, f64) {
        let source = even(size);
        let target = even(size * ratio);
        let origin = 0.0_f64.max((source - target).min(center * size - target / 2.0));
        let length = mix_even(source, target, zoom);
        let start = (source - length).min(mix_even(0.0, origin, zoom));
        (start, length)
    };

    let (hx, hw) = axis(width, focus.x + focus.width / 2.0);
    let (vy, vh) = axis(height, focus.y + focus.height / 2.0);
    let crop = PixelRect {
        x: hx,
        y: vy,
        width: hw,
        height: vh,
    };

    ProjectionView { viewport, crop }
}

pub fn project(box_rect: NormalizedRect, take: &Take, view: ProjectionView) -> CanvasRect {
    let width = take.media.width() as f64;
    let height = take.media.height() as f64;
    let sx = view.viewport.width / view.crop.width;
    let sy = view.viewport.height / view.crop.height;

    CanvasRect {
        x: view.viewport.x + (box_rect.x * width - view.crop.x) * sx,
        y: view.viewport.y + (box_rect.y * height - view.crop.y) * sy,
        width: box_rect.width * width * sx,
        height: box_rect.height * height * sy,
    }
}
