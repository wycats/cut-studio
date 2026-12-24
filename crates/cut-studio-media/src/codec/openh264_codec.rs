use openh264::OpenH264API;
use openh264::decoder::{DecodedYUV, Decoder, DecoderConfig, Flush};
use openh264::encoder::{
    BitRate, Complexity, Encoder, EncoderConfig as OpenH264Config, FrameRate, FrameType,
    IntraFramePeriod, QpRange, RateControlMode, SpsPpsStrategy, UsageType, VuiConfig,
};
use openh264::formats::{YUVSlices, YUVSource};

use crate::codec::{
    AvccConfig, DecodedFrame, EncodeMode, EncodedPacket, EncoderConfig, H264Decoder, H264Encoder,
    avcc_sample_to_annex_b,
};
use crate::color::{Colorimetry, rgba_to_yuv420p_bt709, yuv420p_to_rgba};
use crate::error::{MediaError, Result};

/// Portable software H.264 encoder backed by Cisco OpenH264 (`UsageType::ScreenContentRealTime`
/// + explicit ITU-R BT.709 VUI + disabled AQ/background-detection for crisp dark-UI text).
pub struct OpenH264Encoder {
    encoder: Encoder,
    width: u32,
    height: u32,
    fps: u32,
}

impl OpenH264Encoder {
    pub fn new(config: EncoderConfig) -> Result<Self> {
        let bitrate = config.effective_bitrate_bps();
        let (qp_min, qp_max, complexity) = match config.mode {
            EncodeMode::OfflineExport => (10, 22, Complexity::Medium),
            EncodeMode::RealtimeIngest => (14, 28, Complexity::Low),
        };

        // OpenH264 rejects ScreenContentNonRealTime on init; ScreenContentRealTime with
        // AQ=false, background_detection=false, Bufferbased RC, and skip_frames=false preserves
        // crisp UI text without frame drops or OpenH264 stderr rate-control warnings.
        let cfg = OpenH264Config::new()
            .usage_type(UsageType::ScreenContentRealTime)
            .rate_control_mode(RateControlMode::Bufferbased)
            .bitrate(BitRate::from_bps(bitrate))
            .max_frame_rate(FrameRate::from_hz(config.fps as f32))
            .intra_frame_period(IntraFramePeriod::from_num_frames(config.fps))
            .sps_pps_strategy(SpsPpsStrategy::ConstantId)
            .complexity(complexity)
            .qp(QpRange::new(qp_min, qp_max))
            .skip_frames(false)
            .scene_change_detect(true)
            .adaptive_quantization(false)
            .background_detection(false)
            .vui(VuiConfig::bt709());

        let api = OpenH264API::from_source();
        let encoder = Encoder::with_api_config(api, cfg).map_err(|e| {
            MediaError::Codec(format!("failed to initialize OpenH264 encoder: {e}"))
        })?;

        Ok(Self {
            encoder,
            width: config.width,
            height: config.height,
            fps: config.fps,
        })
    }
}

impl H264Encoder for OpenH264Encoder {
    fn backend_name(&self) -> &'static str {
        "openh264"
    }

    fn encode_rgba(&mut self, rgba: &[u8], frame_index: u64) -> Result<Vec<EncodedPacket>> {
        let yuv = rgba_to_yuv420p_bt709(rgba, self.width, self.height)?;
        let w = self.width as usize;
        let h = self.height as usize;
        let slices = YUVSlices::new((&yuv.y, &yuv.u, &yuv.v), (w, h), (w, w / 2, w / 2));

        if frame_index == 0 || (self.fps > 0 && frame_index.is_multiple_of(u64::from(self.fps))) {
            self.encoder.force_intra_frame();
        }

        let bitstream = self.encoder.encode(&slices).map_err(|e| {
            MediaError::Codec(format!(
                "OpenH264 encode failed at frame {frame_index}: {e}"
            ))
        })?;

        let is_keyframe = matches!(bitstream.frame_type(), FrameType::IDR | FrameType::I);
        let annex_b = bitstream.to_vec();
        if annex_b.is_empty() {
            return Err(MediaError::Codec(format!(
                "OpenH264 produced empty bitstream for frame {frame_index}"
            )));
        }

        Ok(vec![EncodedPacket {
            annex_b,
            frame_index,
            is_keyframe,
        }])
    }

    fn finish(&mut self) -> Result<Vec<EncodedPacket>> {
        Ok(Vec::new())
    }
}

/// Portable software H.264 decoder backed by Cisco OpenH264.
pub struct OpenH264Decoder {
    decoder: Decoder,
    avcc: AvccConfig,
    colorimetry: Colorimetry,
    sent_parameter_sets: bool,
    emitted_count: i64,
}

impl OpenH264Decoder {
    pub fn new(
        avcc: &AvccConfig,
        _width: u32,
        _height: u32,
        colorimetry: Colorimetry,
    ) -> Result<Self> {
        let api = OpenH264API::from_source();
        // `Flush::NoFlush` is essential for B-frame streams (e.g. legacy 0.2.0 libx264 takes):
        // openh264-rust's default `Flush::Flush` prematurely drains reference frames mid-stream.
        let cfg = DecoderConfig::new().flush_after_decode(Flush::NoFlush);
        let decoder = Decoder::with_api_config(api, cfg).map_err(|e| {
            MediaError::Codec(format!("failed to initialize OpenH264 decoder: {e}"))
        })?;

        Ok(Self {
            decoder,
            avcc: avcc.clone(),
            colorimetry,
            sent_parameter_sets: false,
            emitted_count: 0,
        })
    }

    fn yuv_to_frame(
        colorimetry: Colorimetry,
        yuv: &DecodedYUV<'_>,
        pts: i64,
    ) -> Result<DecodedFrame> {
        let (w, h) = yuv.dimensions();
        let (y_stride, u_stride, v_stride) = yuv.strides();
        let rgba = yuv420p_to_rgba(
            colorimetry,
            yuv.y(),
            yuv.u(),
            yuv.v(),
            y_stride,
            u_stride,
            v_stride,
            w as u32,
            h as u32,
        )?;
        Ok(DecodedFrame { rgba, pts })
    }
}

impl H264Decoder for OpenH264Decoder {
    fn backend_name(&self) -> &'static str {
        "openh264"
    }

    fn emits_in_display_order(&self) -> bool {
        true
    }

    fn decode_avcc_sample(&mut self, sample: &[u8], _pts: i64) -> Result<Vec<DecodedFrame>> {
        let sample_annex_b = avcc_sample_to_annex_b(sample, self.avcc.nal_length_size)?;
        let mut packet = Vec::new();
        if !self.sent_parameter_sets {
            packet.extend_from_slice(&self.avcc.parameter_sets_annex_b());
            self.sent_parameter_sets = true;
        }
        packet.extend_from_slice(&sample_annex_b);

        // OpenH264 reorders B-frames internally by POC and emits decoded pictures strictly in
        // display order, so monotonic emission indices preserve exact presentation order.
        let colorimetry = self.colorimetry;
        let mut frames = Vec::new();
        if let Some(yuv) = self
            .decoder
            .decode(&packet)
            .map_err(|e| MediaError::Codec(format!("OpenH264 decode failed: {e}")))?
        {
            let order = self.emitted_count;
            self.emitted_count += 1;
            frames.push(Self::yuv_to_frame(colorimetry, &yuv, order)?);
        }

        Ok(frames)
    }

    fn flush(&mut self) -> Result<Vec<DecodedFrame>> {
        let colorimetry = self.colorimetry;
        let remaining = self
            .decoder
            .flush_remaining()
            .map_err(|e| MediaError::Codec(format!("OpenH264 flush failed: {e}")))?;

        let mut frames = Vec::with_capacity(remaining.len());
        for yuv in remaining {
            let order = self.emitted_count;
            self.emitted_count += 1;
            frames.push(Self::yuv_to_frame(colorimetry, &yuv, order)?);
        }
        Ok(frames)
    }
}
