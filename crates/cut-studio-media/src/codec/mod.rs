pub mod openh264_codec;

#[cfg(target_os = "macos")]
pub mod videotoolbox;

#[cfg(target_os = "windows")]
pub mod media_foundation;

use crate::color::{Colorimetry, Nv12Image, RgbaImage};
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

/// Decoded picture in either ready-to-use RGBA or compact semi-planar NV12 form so parallel
/// export workers can convert NV12 -> RGBA off the single decoder thread.
#[derive(Debug, Clone)]
pub enum DecodedPicture {
    Rgba(RgbaImage),
    Nv12(Nv12Image),
}

impl DecodedPicture {
    pub fn to_rgba(&self) -> Result<RgbaImage> {
        match self {
            DecodedPicture::Rgba(img) => Ok(img.clone()),
            DecodedPicture::Nv12(nv12) => nv12.to_rgba(),
        }
    }

    pub fn into_rgba(self) -> Result<RgbaImage> {
        match self {
            DecodedPicture::Rgba(img) => Ok(img),
            DecodedPicture::Nv12(nv12) => nv12.to_rgba(),
        }
    }
}

/// One decoded picture tagged with its presentation timestamp in track timescale units.
#[derive(Debug, Clone)]
pub struct DecodedPictureFrame {
    pub picture: DecodedPicture,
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

    /// Decode one MP4 AVCC sample returning native [`DecodedPicture`]s (avoiding synchronous
    /// YUV -> RGBA conversion on the decoder thread when hardware NV12 output is available).
    fn decode_avcc_sample_pictures(
        &mut self,
        sample: &[u8],
        pts: i64,
    ) -> Result<Vec<DecodedPictureFrame>> {
        Ok(self
            .decode_avcc_sample(sample, pts)?
            .into_iter()
            .map(|f| DecodedPictureFrame {
                picture: DecodedPicture::Rgba(f.rgba),
                pts: f.pts,
            })
            .collect())
    }

    /// Flush buffered/reordered frames as native [`DecodedPicture`]s.
    fn flush_pictures(&mut self) -> Result<Vec<DecodedPictureFrame>> {
        Ok(self
            .flush()?
            .into_iter()
            .map(|f| DecodedPictureFrame {
                picture: DecodedPicture::Rgba(f.rgba),
                pts: f.pts,
            })
            .collect())
    }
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

    /// Inspect the first H.264 SPS NAL unit's VUI `matrix_coefficients` (if present and tagged).
    pub fn sps_vui_colorimetry(&self) -> Option<Colorimetry> {
        let sps = self.sps.first()?;
        parse_sps_vui_colorimetry(sps)
    }
}

struct BitReader<'a> {
    data: &'a [u8],
    bit_pos: usize,
}

impl<'a> BitReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, bit_pos: 0 }
    }

    fn read_bit(&mut self) -> Option<u32> {
        let byte_idx = self.bit_pos / 8;
        let bit_idx = 7 - (self.bit_pos % 8);
        let byte = *self.data.get(byte_idx)?;
        self.bit_pos += 1;
        Some(u32::from((byte >> bit_idx) & 1))
    }

    fn read_bits(&mut self, n: usize) -> Option<u32> {
        let mut val = 0u32;
        for _ in 0..n {
            val = (val << 1) | self.read_bit()?;
        }
        Some(val)
    }

    fn read_ue(&mut self) -> Option<u32> {
        let mut leading_zeros = 0usize;
        while self.read_bit()? == 0 {
            leading_zeros += 1;
            if leading_zeros > 31 {
                return None;
            }
        }
        if leading_zeros == 0 {
            return Some(0);
        }
        let suffix = self.read_bits(leading_zeros)?;
        ((1u32).checked_shl(leading_zeros as u32))?
            .checked_sub(1)?
            .checked_add(suffix)
    }

    fn read_se(&mut self) -> Option<i32> {
        let code_num = self.read_ue()?;
        let magnitude = (code_num as i64 + 1) / 2;
        let signed = if !code_num.is_multiple_of(2) {
            magnitude
        } else {
            -magnitude
        };
        i32::try_from(signed).ok()
    }

    fn skip_scaling_list(&mut self, size: usize) -> Option<()> {
        let mut last_scale = 8i32;
        let mut next_scale = 8i32;
        for _ in 0..size {
            if next_scale != 0 {
                let delta = self.read_se()?;
                next_scale = (last_scale + delta + 256) % 256;
            }
            if next_scale != 0 {
                last_scale = next_scale;
            }
        }
        Some(())
    }
}

/// Remove H.264 emulation prevention `0x03` bytes from a NAL payload (after the 1-byte NAL header).
fn nal_to_rbsp(nal_body: &[u8]) -> Vec<u8> {
    let mut rbsp = Vec::with_capacity(nal_body.len());
    let mut zeros = 0u32;
    for &b in nal_body {
        if zeros >= 2 && b == 3 {
            zeros = 0;
            continue;
        }
        rbsp.push(b);
        if b == 0 {
            zeros += 1;
        } else {
            zeros = 0;
        }
    }
    rbsp
}

fn parse_sps_vui_colorimetry(sps_nal: &[u8]) -> Option<Colorimetry> {
    if sps_nal.len() < 4 || (sps_nal[0] & 0x1f) != 7 {
        return None;
    }

    let rbsp = nal_to_rbsp(&sps_nal[1..]);
    let mut br = BitReader::new(&rbsp);

    let profile_idc = br.read_bits(8)?;
    let _constraint_flags = br.read_bits(8)?;
    let _level_idc = br.read_bits(8)?;
    let _sps_id = br.read_ue()?;

    if matches!(
        profile_idc,
        100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135
    ) {
        let chroma_format_idc = br.read_ue()?;
        if chroma_format_idc == 3 {
            let _separate_colour_plane_flag = br.read_bit()?;
        }
        let _bit_depth_luma_minus8 = br.read_ue()?;
        let _bit_depth_chroma_minus8 = br.read_ue()?;
        let _qpprime_y_zero_transform_bypass = br.read_bit()?;
        let seq_scaling_matrix_present = br.read_bit()?;
        if seq_scaling_matrix_present != 0 {
            let count = if chroma_format_idc != 3 { 8 } else { 12 };
            for i in 0..count {
                if br.read_bit()? != 0 {
                    br.skip_scaling_list(if i < 6 { 16 } else { 64 })?;
                }
            }
        }
    }

    let _log2_max_frame_num_minus4 = br.read_ue()?;
    let pic_order_cnt_type = br.read_ue()?;
    if pic_order_cnt_type == 0 {
        let _log2_max_pic_order_cnt_lsb_minus4 = br.read_ue()?;
    } else if pic_order_cnt_type == 1 {
        let _delta_pic_order_always_zero = br.read_bit()?;
        let _offset_for_non_ref_pic = br.read_se()?;
        let _offset_for_top_to_bottom_field = br.read_se()?;
        let num_ref_frames_in_cycle = br.read_ue()?;
        for _ in 0..num_ref_frames_in_cycle {
            let _offset = br.read_se()?;
        }
    }

    let _max_num_ref_frames = br.read_ue()?;
    let _gaps_in_frame_num_allowed = br.read_bit()?;
    let _pic_width_in_mbs_minus1 = br.read_ue()?;
    let _pic_height_in_map_units_minus1 = br.read_ue()?;
    let frame_mbs_only_flag = br.read_bit()?;
    if frame_mbs_only_flag == 0 {
        let _mb_adaptive_frame_field_flag = br.read_bit()?;
    }
    let _direct_8x8_inference_flag = br.read_bit()?;
    let frame_cropping_flag = br.read_bit()?;
    if frame_cropping_flag != 0 {
        for _ in 0..4 {
            let _crop = br.read_ue()?;
        }
    }

    let vui_parameters_present_flag = br.read_bit()?;
    if vui_parameters_present_flag == 0 {
        return None;
    }

    let aspect_ratio_info_present = br.read_bit()?;
    if aspect_ratio_info_present != 0 {
        let aspect_ratio_idc = br.read_bits(8)?;
        if aspect_ratio_idc == 255 {
            let _sar_width = br.read_bits(16)?;
            let _sar_height = br.read_bits(16)?;
        }
    }
    let overscan_info_present = br.read_bit()?;
    if overscan_info_present != 0 {
        let _overscan_appropriate = br.read_bit()?;
    }
    let video_signal_type_present = br.read_bit()?;
    if video_signal_type_present == 0 {
        return None;
    }
    let _video_format = br.read_bits(3)?;
    let _video_full_range_flag = br.read_bit()?;
    let colour_description_present = br.read_bit()?;
    if colour_description_present == 0 {
        return None;
    }
    let _colour_primaries = br.read_bits(8)?;
    let _transfer_characteristics = br.read_bits(8)?;
    let matrix_coefficients = br.read_bits(8)? as u16;
    Colorimetry::from_matrix_coefficients(matrix_coefficients)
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

/// Construct an H.264 decoder for an MP4 track's `avcC` configuration and source colorimetry.
///
/// On macOS, uses VideoToolbox hardware decoding first so High-profile B-frame `0.2.0`
/// takes decode identically and at hardware speed, falling back to OpenH264 if unavailable.
pub fn create_decoder(
    avcc: &AvccConfig,
    width: u32,
    height: u32,
    colorimetry: Colorimetry,
) -> Result<Box<dyn H264Decoder>> {
    #[cfg(target_os = "macos")]
    {
        if let Ok(dec) = videotoolbox::VideoToolboxDecoder::new(avcc, width, height, colorimetry) {
            return Ok(Box::new(dec));
        }
    }

    Ok(Box::new(openh264_codec::OpenH264Decoder::new(
        avcc,
        width,
        height,
        colorimetry,
    )?))
}
