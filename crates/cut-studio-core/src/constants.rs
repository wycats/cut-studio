pub const CANVAS_WIDTH: f64 = 1280.0;
pub const CANVAS_HEIGHT: f64 = 720.0;

pub const FPS: u32 = 30;
pub const COMPRESSION_RATE: u32 = 4;

/// Exact internal clock: 12 ticks/ms = 12,000 ticks/s = 400 ticks per 30 fps frame = 3 ticks per 4x compressed ms.
pub const TICKS_PER_MS: u64 = 12;
pub const TICKS_PER_FRAME: u64 = (1000 * TICKS_PER_MS) / (FPS as u64); // 400

pub const TEXT_LIMIT_CAPTION: usize = 86;
pub const TEXT_LIMIT_CHAPTER_TITLE: usize = 60;
pub const TEXT_LIMIT_CHAPTER_SUBTITLE: usize = 120;
pub const TEXT_LIMIT_BOUNDARY: usize = 48;
