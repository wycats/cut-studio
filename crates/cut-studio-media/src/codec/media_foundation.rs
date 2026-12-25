use windows::Win32::Media::MediaFoundation::{
    CLSID_MSH264EncoderMFT, IMFTransform, MF_E_TRANSFORM_NEED_MORE_INPUT,
    MF_E_TRANSFORM_STREAM_CHANGE, MF_MT_AVG_BITRATE, MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE,
    MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE, MF_MT_SUBTYPE, MF_MT_TRANSFER_FUNCTION,
    MF_MT_VIDEO_NOMINAL_RANGE, MF_MT_VIDEO_PRIMARIES, MF_MT_YUV_MATRIX, MF_VERSION,
    MFCreateMediaType, MFCreateMemoryBuffer, MFCreateSample, MFMediaType_Video,
    MFNominalRange_16_235, MFSTARTUP_NOSOCKET, MFShutdown, MFStartup, MFT_MESSAGE_COMMAND_DRAIN,
    MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, MFT_MESSAGE_NOTIFY_START_OF_STREAM, MFT_OUTPUT_DATA_BUFFER,
    MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES, MFT_OUTPUT_STREAM_INFO,
    MFT_OUTPUT_STREAM_PROVIDES_SAMPLES, MFVideoFormat_H264, MFVideoFormat_NV12,
    MFVideoInterlace_Progressive, MFVideoPrimaries_BT709, MFVideoTransFunc_709,
    MFVideoTransferMatrix_BT709,
};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
};

use crate::codec::{EncodedPacket, EncoderConfig, H264Encoder, annex_b_contains_idr};
use crate::color::rgba_to_yuv420p_bt709;
use crate::error::{MediaError, Result};

struct MfStartupGuard;

impl Drop for MfStartupGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = MFShutdown();
        }
    }
}

/// Windows Media Foundation H.264 MFT encoder with explicit ITU-R BT.709 colorimetry.
///
/// When hardware/system MFT creation fails (for example on minimal headless Windows runners),
/// `create_encoder(EncoderBackend::Auto)` falls back cleanly to `OpenH264Encoder`.
pub struct MediaFoundationEncoder {
    mft: IMFTransform,
    _mf_guard: MfStartupGuard,
    width: u32,
    height: u32,
    fps: u32,
    output_buf_size: u32,
    provides_samples: bool,
    next_output_index: u64,
}

impl MediaFoundationEncoder {
    pub fn new(config: EncoderConfig) -> Result<Self> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET).map_err(|e| {
                MediaError::Codec(format!("Media Foundation MFStartup failed: {e}"))
            })?;
            let mf_guard = MfStartupGuard;

            let mft: IMFTransform =
                CoCreateInstance(&CLSID_MSH264EncoderMFT, None, CLSCTX_INPROC_SERVER).map_err(
                    |e| MediaError::Codec(format!("failed to create H.264 MFT encoder: {e}")),
                )?;

            let frame_size = (u64::from(config.width) << 32) | u64::from(config.height);
            let frame_rate = (u64::from(config.fps) << 32) | 1u64;

            let out_type = MFCreateMediaType()
                .map_err(|e| MediaError::Codec(format!("MFCreateMediaType(out) failed: {e}")))?;
            out_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
            out_type.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)?;
            out_type.SetUINT32(&MF_MT_AVG_BITRATE, config.effective_bitrate_bps())?;
            out_type.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
            out_type.SetUINT64(&MF_MT_FRAME_SIZE, frame_size)?;
            out_type.SetUINT64(&MF_MT_FRAME_RATE, frame_rate)?;
            out_type.SetUINT32(&MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709.0 as u32)?;
            out_type.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32)?;
            out_type.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32)?;
            out_type.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235.0 as u32)?;
            mft.SetOutputType(0, &out_type, 0)
                .map_err(|e| MediaError::Codec(format!("MFT SetOutputType failed: {e}")))?;

            let in_type = MFCreateMediaType()
                .map_err(|e| MediaError::Codec(format!("MFCreateMediaType(in) failed: {e}")))?;
            in_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
            in_type.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)?;
            in_type.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
            in_type.SetUINT64(&MF_MT_FRAME_SIZE, frame_size)?;
            in_type.SetUINT64(&MF_MT_FRAME_RATE, frame_rate)?;
            in_type.SetUINT32(&MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709.0 as u32)?;
            in_type.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32)?;
            in_type.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32)?;
            in_type.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235.0 as u32)?;
            mft.SetInputType(0, &in_type, 0)
                .map_err(|e| MediaError::Codec(format!("MFT SetInputType failed: {e}")))?;

            let (output_buf_size, provides_samples) =
                Self::query_output_stream_info(&mft, config.width, config.height)?;

            mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
            mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;

            Ok(Self {
                mft,
                _mf_guard: mf_guard,
                width: config.width,
                height: config.height,
                fps: config.fps,
                output_buf_size,
                provides_samples,
                next_output_index: 0,
            })
        }
    }

    unsafe fn query_output_stream_info(
        mft: &IMFTransform,
        width: u32,
        height: u32,
    ) -> Result<(u32, bool)> {
        let stream_info: MFT_OUTPUT_STREAM_INFO = unsafe { mft.GetOutputStreamInfo(0) }
            .map_err(|e| MediaError::Codec(format!("MFT GetOutputStreamInfo failed: {e}")))?;
        let provides_mask = (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32)
            | (MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES.0 as u32);
        let provides_samples = (stream_info.dwFlags & provides_mask) != 0;
        let output_buf_size = stream_info.cbSize.max((width * height * 3) / 2);
        Ok((output_buf_size, provides_samples))
    }

    fn drain_output(&mut self) -> Result<Vec<EncodedPacket>> {
        let mut packets = Vec::new();
        loop {
            unsafe {
                let initial_sample = if self.provides_samples {
                    None
                } else {
                    let sample = MFCreateSample()
                        .map_err(|e| MediaError::Codec(format!("MFCreateSample failed: {e}")))?;
                    let buffer = MFCreateMemoryBuffer(self.output_buf_size).map_err(|e| {
                        MediaError::Codec(format!("MFCreateMemoryBuffer failed: {e}"))
                    })?;
                    sample.AddBuffer(&buffer)?;
                    Some(sample)
                };

                let mut out_buf = [MFT_OUTPUT_DATA_BUFFER {
                    dwStreamID: 0,
                    pSample: std::mem::ManuallyDrop::new(initial_sample),
                    dwStatus: 0,
                    pEvents: std::mem::ManuallyDrop::new(None),
                }];
                let mut status = 0u32;
                let res = self.mft.ProcessOutput(0, &mut out_buf, &mut status);
                let out_sample = std::mem::ManuallyDrop::take(&mut out_buf[0].pSample);
                let _out_events = std::mem::ManuallyDrop::take(&mut out_buf[0].pEvents);

                if let Err(err) = res {
                    if err.code() == MF_E_TRANSFORM_NEED_MORE_INPUT {
                        break;
                    }
                    if err.code() == MF_E_TRANSFORM_STREAM_CHANGE {
                        let new_out_type = self.mft.GetOutputAvailableType(0, 0).map_err(|e| {
                            MediaError::Codec(format!(
                                "MFT GetOutputAvailableType after stream change failed: {e}"
                            ))
                        })?;
                        self.mft.SetOutputType(0, &new_out_type, 0).map_err(|e| {
                            MediaError::Codec(format!(
                                "MFT SetOutputType after stream change failed: {e}"
                            ))
                        })?;
                        let (buf_size, provides) =
                            Self::query_output_stream_info(&self.mft, self.width, self.height)?;
                        self.output_buf_size = buf_size;
                        self.provides_samples = provides;
                        continue;
                    }
                    return Err(MediaError::Codec(format!(
                        "MFT ProcessOutput failed: {err}"
                    )));
                }

                let Some(sample) = out_sample else {
                    continue;
                };

                let contiguous = sample.ConvertToContiguousBuffer()?;
                let mut ptr = std::ptr::null_mut();
                let mut cur_len = 0u32;
                contiguous.Lock(&mut ptr, None, Some(&mut cur_len))?;
                let annex_b = std::slice::from_raw_parts(ptr, cur_len as usize).to_vec();
                contiguous.Unlock()?;

                if !annex_b.is_empty() {
                    let is_keyframe = annex_b_contains_idr(&annex_b);
                    let frame_index = self.next_output_index;
                    self.next_output_index += 1;
                    packets.push(EncodedPacket {
                        annex_b,
                        frame_index,
                        is_keyframe,
                    });
                }
            }
        }
        Ok(packets)
    }
}

impl H264Encoder for MediaFoundationEncoder {
    fn backend_name(&self) -> &'static str {
        "media-foundation"
    }

    fn encode_rgba(&mut self, rgba: &[u8], frame_index: u64) -> Result<Vec<EncodedPacket>> {
        let yuv = rgba_to_yuv420p_bt709(rgba, self.width, self.height)?;
        let nv12_len = yuv.y.len() + yuv.u.len() + yuv.v.len();

        unsafe {
            let sample = MFCreateSample()
                .map_err(|e| MediaError::Codec(format!("MFCreateSample(in) failed: {e}")))?;
            let buffer = MFCreateMemoryBuffer(nv12_len as u32)
                .map_err(|e| MediaError::Codec(format!("MFCreateMemoryBuffer(in) failed: {e}")))?;

            let mut ptr = std::ptr::null_mut();
            buffer.Lock(&mut ptr, None, None)?;
            let dst = std::slice::from_raw_parts_mut(ptr, nv12_len);
            dst[..yuv.y.len()].copy_from_slice(&yuv.y);
            let uv_dst = &mut dst[yuv.y.len()..];
            for (i, (&u, &v)) in yuv.u.iter().zip(yuv.v.iter()).enumerate() {
                uv_dst[i * 2] = u;
                uv_dst[i * 2 + 1] = v;
            }
            buffer.Unlock()?;
            buffer.SetCurrentLength(nv12_len as u32)?;
            sample.AddBuffer(&buffer)?;

            let frame_dur_100ns = 10_000_000i64 / i64::from(self.fps.max(1));
            sample.SetSampleTime((frame_index as i64) * frame_dur_100ns)?;
            sample.SetSampleDuration(frame_dur_100ns)?;

            self.mft
                .ProcessInput(0, &sample, 0)
                .map_err(|e| MediaError::Codec(format!("MFT ProcessInput failed: {e}")))?;
        }

        self.drain_output()
    }

    fn finish(&mut self) -> Result<Vec<EncodedPacket>> {
        unsafe {
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0);
        }
        self.drain_output()
    }
}

impl From<windows::core::Error> for MediaError {
    fn from(value: windows::core::Error) -> Self {
        MediaError::Codec(format!("Windows Media Foundation error: {value}"))
    }
}
