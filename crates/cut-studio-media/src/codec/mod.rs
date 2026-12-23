pub mod openh264_codec;

#[cfg(target_os = "macos")]
pub mod videotoolbox;

#[cfg(target_os = "windows")]
pub mod media_foundation;

use crate::color::{Colorimetry, RgbaImage};
use crate::error::{MediaError, Result};

/// Encoding target profile: real-time ingest from live capture vs offline high-quality export.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum EncodeMode {
    RealtimeIngest,
    #[default]
    OfflineExport,
}

/// Selectable H.264 encoder backend.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum EncoderBackend {
    /// Platform hardware encoder (`VideoToolbox` on macOS, `MediaFoundation` on Windows),
    /// with automatic fallback to `OpenH264` where hardware acceleration is unavailable.
    #[default]
    Auto,
    /// Apple VideoToolbox hardware H.264 encoder (macOS only).
    VideoToolbox,
    /// Windows Media Foundation H.264 MFT encoder (Windows only).
    MediaFoundation,
    /// Portable in-process Cisco OpenH264 software encoder (all platforms).
    OpenH264,
}

/// Configuration for H.264 encoding.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EncoderConfig {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub colorimetry: Colorimetry,
    pub mode: EncodeMode,
    pub backend: EncoderBackend,
    /// Target average bitrate in bits per second (`None` chooses a resolution- and mode-aware default).
    pub bitrate_bps: Option<u32>,
}

impl EncoderConfig {
    pub fn new(width: u32, height: u32, fps: u32) -> Self {
        Self {
            width,
            height,
            fps,
            colorimetry: Colorimetry::Bt709,
            mode: EncodeMode::OfflineExport,
            backend: EncoderBackend::Auto,
            bitrate_bps: None,
        }
    }

    pub fn with_mode(mut self, mode: EncodeMode) -> Self {
        self.mode = mode;
        self
    }

    pub fn with_backend(mut self, backend: EncoderBackend) -> Self {
        self.backend = backend;
        self
    }

    pub fn effective_bitrate_bps(&self) -> u32 {
        if let Some(bps) = self.bitrate_bps {
            return bps;
        }
        let pixels = u64::from(self.width) * u64::from(self.height);
        // High-bitrate screen-content defaults so 2560x1440 dark-UI text stays crisp (>38 dB PSNR).
        let base = if pixels >= 2560 * 1440 {
            16_000_000
        } else if pixels >= 1920 * 1080 {
            12_000_000
        } else if pixels >= 1280 * 720 {
            8_000_000
        } else {
            4_000_000
        };
        match self.mode {
            EncodeMode::OfflineExport => base,
            EncodeMode::RealtimeIngest => (base * 3) / 4,
        }
    }
}

/// One encoded H.264 access unit in Annex-B byte-stream format (ready for `muxide`).
#[derive(Debug, Clone)]
pub struct EncodedPacket {
    pub annex_b: Vec<u8>,
    pub frame_index: u64,
    pub is_keyframe: bool,
}

/// One decoded RGBA video frame tagged with its presentation timestamp in track timescale units.
#[derive(Debug, Clone)]
pub struct DecodedFrame {
    pub rgba: RgbaImage,
    pub pts: i64,
}

/// Trait implemented by all built-in H.264 encoder backends.
pub trait H264Encoder {
    fn backend_name(&self) -> &'static str;
    fn encode_rgba(&mut self, rgba: &[u8], frame_index: u64) -> Result<Vec<EncodedPacket>>;
    fn finish(&mut self) -> Result<Vec<EncodedPacket>>;
}

/// Trait implemented by built-in H.264 decoder backends.
pub trait H264Decoder {
    fn backend_name(&self) -> &'static str;
    /// Whether this decoder already reorders B-frames internally and emits decoded pictures
    /// strictly in presentation (display) order (`true` for OpenH264, `false` for VideoToolbox
    /// callbacks which tag each frame with its exact `composition_timestamp`).
    fn emits_in_display_order(&self) -> bool {
        false
    }
    /// Decode one MP4 AVCC sample (length-prefixed NAL units) with the given composition timestamp.
    fn decode_avcc_sample(&mut self, sample: &[u8], pts: i64) -> Result<Vec<DecodedFrame>>;
    /// Flush any buffered/reordered frames (e.g. from B-frame streams).
    fn flush(&mut self) -> Result<Vec<DecodedFrame>>;
}

/// Parsed ISO/IEC 14496-15 `avcC` decoder configuration record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AvccConfig {
    pub nal_length_size: usize,
    pub sps: Vec<Vec<u8>>,
    pub pps: Vec<Vec<u8>>,
}

impl AvccConfig {
    /// Parse an `avcC` payload (the body of the `avcC` box as returned by `re_mp4::Track::raw_codec_config`).
    pub fn parse(bytes: &[u8]) -> Result<Self> {
        if bytes.len() < 7 {
            return Err(MediaError::Mp4Demux(format!(
                "avcC box too short ({} bytes)",
                bytes.len()
            )));
        }
        if bytes[0] != 1 {
            return Err(MediaError::Mp4Demux(format!(
                "unsupported avcC configurationVersion {}",
                bytes[0]
            )));
        }
        let nal_length_size = usize::from((bytes[4] & 0x03) + 1);
        let num_sps = usize::from(bytes[5] & 0x1f);

        let mut offset = 6usize;
        let mut sps = Vec::with_capacity(num_sps);
        for _ in 0..num_sps {
            if offset + 2 > bytes.len() {
                return Err(MediaError::Mp4Demux(
                    "truncated SPS length in avcC".to_string(),
                ));
            }
            let len = usize::from(u16::from_be_bytes([bytes[offset], bytes[offset + 1]]));
            offset += 2;
            if offset + len > bytes.len() {
                return Err(MediaError::Mp4Demux(
                    "truncated SPS payload in avcC".to_string(),
                ));
            }
            sps.push(bytes[offset..offset + len].to_vec());
            offset += len;
        }

        if offset >= bytes.len() {
            return Err(MediaError::Mp4Demux(
                "missing PPS count in avcC".to_string(),
            ));
        }
        let num_pps = usize::from(bytes[offset]);
        offset += 1;

        let mut pps = Vec::with_capacity(num_pps);
        for _ in 0..num_pps {
            if offset + 2 > bytes.len() {
                return Err(MediaError::Mp4Demux(
                    "truncated PPS length in avcC".to_string(),
                ));
            }
            let len = usize::from(u16::from_be_bytes([bytes[offset], bytes[offset + 1]]));
            offset += 2;
            if offset + len > bytes.len() {
                return Err(MediaError::Mp4Demux(
                    "truncated PPS payload in avcC".to_string(),
                ));
            }
            pps.push(bytes[offset..offset + len].to_vec());
            offset += len;
        }

        if sps.is_empty() || pps.is_empty() {
            return Err(MediaError::Mp4Demux(
                "avcC missing SPS or PPS parameter sets".to_string(),
            ));
        }

        Ok(Self {
            nal_length_size,
            sps,
            pps,
        })
    }

    /// Encode SPS and PPS as an Annex-B byte-stream prefix (`00 00 00 01`).
    pub fn parameter_sets_annex_b(&self) -> Vec<u8> {
        let mut out = Vec::new();
        for nal in &self.sps {
            out.extend_from_slice(&[0, 0, 0, 1]);
            out.extend_from_slice(nal);
        }
        for nal in &self.pps {
            out.extend_from_slice(&[0, 0, 0, 1]);
            out.extend_from_slice(nal);
        }
        out
    }
}

/// Convert an AVCC length-prefixed sample payload into Annex-B (`00 00 00 01`) NAL units.
pub fn avcc_sample_to_annex_b(sample: &[u8], nal_length_size: usize) -> Result<Vec<u8>> {
    if !(1..=4).contains(&nal_length_size) {
        return Err(MediaError::Codec(format!(
            "unsupported AVCC NAL length size {nal_length_size}"
        )));
    }

    let mut out = Vec::with_capacity(sample.len() + 16);
    let mut offset = 0usize;

    while offset + nal_length_size <= sample.len() {
        let mut nal_len = 0usize;
        for b in &sample[offset..offset + nal_length_size] {
            nal_len = (nal_len << 8) | usize::from(*b);
        }
        offset += nal_length_size;
        if nal_len == 0 {
            continue;
        }
        if offset + nal_len > sample.len() {
            return Err(MediaError::Codec(format!(
                "truncated AVCC NAL unit: needed {nal_len} bytes at offset {offset}, only {} left",
                sample.len().saturating_sub(offset)
            )));
        }
        out.extend_from_slice(&[0, 0, 0, 1]);
        out.extend_from_slice(&sample[offset..offset + nal_len]);
        offset += nal_len;
    }

    Ok(out)
}

/// Iterate over NAL unit slices inside an Annex-B byte stream (handling 3- and 4-byte start codes).
pub fn iter_annex_b_nals(data: &[u8]) -> Vec<&[u8]> {
    let mut starts = Vec::new();
    let mut i = 0usize;

    while i + 3 <= data.len() {
        if i + 4 <= data.len()
            && data[i] == 0
            && data[i + 1] == 0
            && data[i + 2] == 0
            && data[i + 3] == 1
        {
            starts.push((i, i + 4));
            i += 4;
        } else if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            starts.push((i, i + 3));
            i += 3;
        } else {
            i += 1;
        }
    }

    let mut nals = Vec::with_capacity(starts.len());
    for (idx, &(_, payload_start)) in starts.iter().enumerate() {
        let payload_end = starts
            .get(idx + 1)
            .map_or(data.len(), |&(next_start, _)| next_start);
        if payload_start < payload_end {
            nals.push(&data[payload_start..payload_end]);
        }
    }
    nals
}

/// Extract the first SPS (NAL type 7) and PPS (NAL type 8) from an Annex-B stream.
pub fn extract_sps_pps_from_annex_b(data: &[u8]) -> (Option<Vec<u8>>, Option<Vec<u8>>) {
    let mut sps = None;
    let mut pps = None;
    for nal in iter_annex_b_nals(data) {
        if nal.is_empty() {
            continue;
        }
        match nal[0] & 0x1f {
            7 if sps.is_none() => sps = Some(nal.to_vec()),
            8 if pps.is_none() => pps = Some(nal.to_vec()),
            _ => {}
        }
    }
    (sps, pps)
}

/// Return whether an Annex-B access unit contains an IDR slice (NAL type 5).
pub fn annex_b_contains_idr(data: &[u8]) -> bool {
    iter_annex_b_nals(data)
        .into_iter()
        .any(|nal| !nal.is_empty() && (nal[0] & 0x1f) == 5)
}

/// Construct an H.264 encoder according to `config.backend` and the current platform.
pub fn create_encoder(config: EncoderConfig) -> Result<Box<dyn H264Encoder>> {
    if config.width == 0
        || config.height == 0
        || !config.width.is_multiple_of(2)
        || !config.height.is_multiple_of(2)
    {
        return Err(MediaError::InvalidDimensions {
            width: config.width,
            height: config.height,
            reason: "H.264 encoder requires non-zero even dimensions".to_string(),
        });
    }

    match config.backend {
        EncoderBackend::OpenH264 => Ok(Box::new(openh264_codec::OpenH264Encoder::new(config)?)),
        EncoderBackend::VideoToolbox => {
            #[cfg(target_os = "macos")]
            {
                Ok(Box::new(videotoolbox::VideoToolboxEncoder::new(config)?))
            }
            #[cfg(not(target_os = "macos"))]
            {
                Err(MediaError::Codec(
                    "VideoToolbox encoder is only available on macOS".to_string(),
                ))
            }
        }
        EncoderBackend::MediaFoundation => {
            #[cfg(target_os = "windows")]
            {
                Ok(Box::new(media_foundation::MediaFoundationEncoder::new(
                    config,
                )?))
            }
            #[cfg(not(target_os = "windows"))]
            {
                Err(MediaError::Codec(
                    "Media Foundation encoder is only available on Windows".to_string(),
                ))
            }
        }
        EncoderBackend::Auto => {
            #[cfg(target_os = "macos")]
            {
                match videotoolbox::VideoToolboxEncoder::new(config) {
                    Ok(enc) => Ok(Box::new(enc)),
                    Err(_) => Ok(Box::new(openh264_codec::OpenH264Encoder::new(config)?)),
                }
            }
            #[cfg(target_os = "windows")]
            {
                match media_foundation::MediaFoundationEncoder::new(config) {
                    Ok(enc) => Ok(Box::new(enc)),
                    Err(_) => Ok(Box::new(openh264_codec::OpenH264Encoder::new(config)?)),
                }
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                Ok(Box::new(openh264_codec::OpenH264Encoder::new(config)?))
            }
        }
    }
}

/// Construct an H.264 decoder for an MP4 track's `avcC` configuration.
///
/// On macOS, uses VideoToolbox hardware decoding first so High-profile B-frame `0.2.0`
/// takes decode identically and at hardware speed, falling back to OpenH264 if unavailable.
pub fn create_decoder(avcc: &AvccConfig, width: u32, height: u32) -> Result<Box<dyn H264Decoder>> {
    #[cfg(target_os = "macos")]
    {
        if let Ok(dec) = videotoolbox::VideoToolboxDecoder::new(avcc, width, height) {
            return Ok(Box::new(dec));
        }
    }

    Ok(Box::new(openh264_codec::OpenH264Decoder::new(
        avcc, width, height,
    )?))
}
