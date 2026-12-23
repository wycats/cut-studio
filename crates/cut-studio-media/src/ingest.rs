use std::path::Path;

use cut_studio_core::{FPS, MediaScale, VideoMedia};

use crate::codec::{EncodeMode, EncoderBackend, EncoderConfig, H264Encoder, create_encoder};
use crate::color::{Colorimetry, RgbaImage, pad_even_rgba, round_up_even};
use crate::error::{MediaError, Result};
use crate::mp4::FastStartMp4Writer;
use crate::raster::decode_png_rgba;

/// Configuration for a live 30 fps CFR ingest session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IngestConfig {
    pub expected_width: u32,
    pub expected_height: u32,
    pub device_scale_factor: MediaScale,
    pub backend: EncoderBackend,
}

impl IngestConfig {
    pub fn new(expected_width: u32, expected_height: u32, device_scale_factor: MediaScale) -> Self {
        Self {
            expected_width,
            expected_height,
            device_scale_factor,
            backend: EncoderBackend::Auto,
        }
    }

    pub fn with_backend(mut self, backend: EncoderBackend) -> Self {
        self.backend = backend;
        self
    }
}

/// Summary returned when `IngestSession::finish` writes the fast-start BT.709 MP4.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IngestResult {
    pub media: VideoMedia,
    pub bytes_written: usize,
    pub encoder_backend: &'static str,
}

/// Constant-frame-rate (30 fps) PNG-to-H.264 ingest resampler matching `src/capture/sequence.ts`.
///
/// Holds each captured PNG up to (but not including) the next presentation timestamp,
/// quantizing against a single cumulative origin so frame timing never drifts, padding odd
/// dimensions to even before `yuv420p` H.264 encoding, and emitting a fast-start BT.709 MP4.
pub struct IngestSession {
    config: IngestConfig,
    encoded_width: u32,
    encoded_height: u32,
    encoder: Box<dyn H264Encoder>,
    muxer: FastStartMp4Writer,
    origin_ms: Option<f64>,
    previous_ms: f64,
    frame_count: u64,
    current_frame: Option<RgbaImage>,
}

impl IngestSession {
    pub fn new(config: IngestConfig) -> Result<Self> {
        if config.expected_width == 0 || config.expected_height == 0 {
            return Err(MediaError::InvalidDimensions {
                width: config.expected_width,
                height: config.expected_height,
                reason: "ingest dimensions must be non-zero".to_string(),
            });
        }

        let encoded_width = round_up_even(config.expected_width);
        let encoded_height = round_up_even(config.expected_height);

        let enc_cfg = EncoderConfig::new(encoded_width, encoded_height, FPS)
            .with_mode(EncodeMode::RealtimeIngest)
            .with_backend(config.backend);
        let encoder = create_encoder(enc_cfg)?;
        let muxer = FastStartMp4Writer::new(encoded_width, encoded_height, FPS, Colorimetry::Bt709);

        Ok(Self {
            config,
            encoded_width,
            encoded_height,
            encoder,
            muxer,
            origin_ms: None,
            previous_ms: -1.0,
            frame_count: 0,
            current_frame: None,
        })
    }

    pub fn frame_count(&self) -> u64 {
        self.frame_count
    }

    pub fn encoded_dimensions(&self) -> (u32, u32) {
        (self.encoded_width, self.encoded_height)
    }

    /// Push a captured PNG frame with its compositor wall-clock timestamp in milliseconds.
    pub fn push_png_frame(&mut self, png_bytes: &[u8], timestamp_ms: f64) -> Result<()> {
        let (actual_w, actual_h) = read_png_ihdr_dimensions(png_bytes);
        if actual_w != self.config.expected_width || actual_h != self.config.expected_height {
            let scale_hint = if actual_w > 0
                && actual_w * 2 == self.config.expected_width
                && actual_h * 2 == self.config.expected_height
            {
                "; ensure Chromium is launched with --force-device-scale-factor matching deviceScaleFactor"
            } else {
                ""
            };
            return Err(MediaError::Ingest(format!(
                "Capture resolution differs from native viewport (got {actual_w}x{actual_h}, expected {}x{}{scale_hint})",
                self.config.expected_width, self.config.expected_height
            )));
        }

        // CDP compositor wall-clock timestamps can jitter backwards slightly (NTP/vsync step),
        // but a backward jump exceeding 500 ms indicates a broken clock.
        if self.previous_ms >= 0.0 && timestamp_ms + 500.0 < self.previous_ms {
            return Err(MediaError::Ingest(
                "Compositor clock moved backwards".to_string(),
            ));
        }

        let monotonic = if self.previous_ms >= 0.0 {
            timestamp_ms.max(self.previous_ms)
        } else {
            timestamp_ms
        };
        let origin = *self.origin_ms.get_or_insert(monotonic);
        self.previous_ms = monotonic;

        self.flush_until(monotonic - origin)?;

        let decoded = decode_png_rgba(png_bytes)?;
        let padded = pad_even_rgba(&decoded)?;
        self.current_frame = Some(padded);
        Ok(())
    }

    /// Flush the currently held frame up to `end_ms` (relative to the first frame's origin)
    /// and write the finalized fast-start BT.709 MP4 to `output_path`.
    pub fn finish(mut self, end_ms: f64, output_path: impl AsRef<Path>) -> Result<IngestResult> {
        if self.current_frame.is_none() {
            return Err(MediaError::Ingest("Missing screencast frame".to_string()));
        }

        self.flush_until(end_ms)?;
        if self.frame_count == 0 {
            // Ensure at least one frame is written if finish(0.0) was called after a single frame.
            self.emit_current_frame()?;
        }

        let tail = self.encoder.finish()?;
        self.muxer.push_packets(tail);

        let backend_name = self.encoder.backend_name();
        let bytes_written = self.muxer.write_to_path(output_path)?;

        let media = VideoMedia {
            file: "capture.mp4".to_string(),
            width: self.encoded_width,
            height: self.encoded_height,
            scale: self.config.device_scale_factor,
            fps: FPS,
            frame_count: self.frame_count,
        };

        Ok(IngestResult {
            media,
            bytes_written,
            encoder_backend: backend_name,
        })
    }

    fn flush_until(&mut self, end_ms: f64) -> Result<()> {
        let target_frames = ((end_ms.max(0.0) * f64::from(FPS)) / 1000.0).ceil() as u64;
        while self.frame_count < target_frames {
            self.emit_current_frame()?;
        }
        Ok(())
    }

    fn emit_current_frame(&mut self) -> Result<()> {
        let frame = self
            .current_frame
            .as_ref()
            .ok_or_else(|| MediaError::Ingest("Missing screencast frame".to_string()))?;
        let packets = self.encoder.encode_rgba(&frame.data, self.frame_count)?;
        self.muxer.push_packets(packets);
        self.frame_count += 1;
        Ok(())
    }
}

fn read_png_ihdr_dimensions(bytes: &[u8]) -> (u32, u32) {
    const PNG_SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    if bytes.len() < 24 || bytes[0..8] != PNG_SIG {
        return (0, 0);
    }
    let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    (w, h)
}
