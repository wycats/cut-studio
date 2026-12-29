pub const CANVAS_WIDTH: f64 = 1280.0;
pub const CANVAS_HEIGHT: f64 = 720.0;

pub const FPS: u32 = 30;
pub const COMPRESSION_RATE: f64 = 4.0;
pub const COMPRESSION_RATES: [f64; 6] = [1.5, 2.0, 3.0, 4.0, 6.0, 8.0];

/// Exact internal clock: 24 ticks/ms = 24,000 ticks/s = 800 ticks per 30 fps frame.
/// Every supported speed preset {1.5, 2, 3, 4, 6, 8} divides 24 cleanly into exact
/// integer ticks per compressed millisecond (16, 12, 8, 6, 4, 3).
pub const TICKS_PER_MS: u64 = 24;
pub const TICKS_PER_FRAME: u64 = (1000 * TICKS_PER_MS) / (FPS as u64); // 800

pub fn ticks_per_compressed_ms(rate: f64) -> Option<u64> {
    if !rate.is_finite() {
        return None;
    }

    if (rate - 1.5).abs() < 1e-9 {
        Some(16)
    } else if (rate - 2.0).abs() < 1e-9 {
        Some(12)
    } else if (rate - 3.0).abs() < 1e-9 {
        Some(8)
    } else if (rate - 4.0).abs() < 1e-9 {
        Some(6)
    } else if (rate - 6.0).abs() < 1e-9 {
        Some(4)
    } else if (rate - 8.0).abs() < 1e-9 {
        Some(3)
    } else {
        None
    }
}

pub fn format_speed_rate(rate: f64) -> String {
    if (rate - rate.round()).abs() < 1e-9 {
        format!("{}×", rate.round() as u64)
    } else {
        format!("{rate}×")
    }
}

pub fn serialize_speed_rate<S>(rate: &f64, serializer: S) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    if rate.is_finite() && (*rate - rate.round()).abs() < 1e-9 && *rate >= 0.0 {
        serializer.serialize_u64(rate.round() as u64)
    } else {
        serializer.serialize_f64(*rate)
    }
}

pub const TEXT_LIMIT_CAPTION: usize = 86;
pub const TEXT_LIMIT_CHAPTER_TITLE: usize = 60;
pub const TEXT_LIMIT_CHAPTER_SUBTITLE: usize = 120;
pub const TEXT_LIMIT_BOUNDARY: usize = 48;
