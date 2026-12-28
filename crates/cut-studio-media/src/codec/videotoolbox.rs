use std::ffi::c_void;
use std::ptr::{self, NonNull};
use std::sync::{Arc, Mutex};

use objc2_core_foundation::{
    CFBoolean, CFDictionary, CFMutableDictionary, CFNumber, CFRetained, CFString, CFType,
    kCFAllocatorDefault, kCFTypeDictionaryKeyCallBacks, kCFTypeDictionaryValueCallBacks,
};
use objc2_core_media::{
    CMBlockBuffer, CMFormatDescription, CMSampleBuffer, CMSampleTimingInfo, CMTime,
    CMVideoFormatDescriptionCreateFromH264ParameterSets,
    CMVideoFormatDescriptionGetH264ParameterSetAtIndex, kCMSampleAttachmentKey_NotSync,
    kCMTimeInvalid, kCMVideoCodecType_H264,
};
use objc2_core_video::{
    CVAttachmentMode, CVBuffer, CVImageBuffer, CVPixelBuffer, CVPixelBufferCreate,
    CVPixelBufferGetBaseAddress, CVPixelBufferGetBaseAddressOfPlane, CVPixelBufferGetBytesPerRow,
    CVPixelBufferGetBytesPerRowOfPlane, CVPixelBufferGetHeight, CVPixelBufferGetWidth,
    CVPixelBufferLockBaseAddress, CVPixelBufferLockFlags, CVPixelBufferUnlockBaseAddress,
    kCVImageBufferColorPrimaries_ITU_R_709_2, kCVImageBufferColorPrimariesKey,
    kCVImageBufferTransferFunction_ITU_R_709_2, kCVImageBufferTransferFunctionKey,
    kCVImageBufferYCbCrMatrix_ITU_R_709_2, kCVImageBufferYCbCrMatrixKey,
    kCVPixelBufferBytesPerRowAlignmentKey, kCVPixelBufferHeightKey,
    kCVPixelBufferPixelFormatTypeKey, kCVPixelBufferWidthKey, kCVPixelFormatType_32BGRA,
    kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
};
use objc2_video_toolbox::{
    VTCompressionSession, VTDecodeFrameFlags, VTDecodeInfoFlags,
    VTDecompressionOutputCallbackRecord, VTDecompressionSession, VTEncodeInfoFlags, VTSession,
    VTSessionSetProperty, kVTCompressionPropertyKey_AllowFrameReordering,
    kVTCompressionPropertyKey_AverageBitRate, kVTCompressionPropertyKey_ColorPrimaries,
    kVTCompressionPropertyKey_ExpectedFrameRate, kVTCompressionPropertyKey_H264EntropyMode,
    kVTCompressionPropertyKey_MaxKeyFrameInterval, kVTCompressionPropertyKey_ProfileLevel,
    kVTCompressionPropertyKey_RealTime, kVTCompressionPropertyKey_TransferFunction,
    kVTCompressionPropertyKey_YCbCrMatrix, kVTH264EntropyMode_CABAC,
    kVTProfileLevel_H264_High_AutoLevel,
};

use crate::codec::{
    AvccConfig, DecodedFrame, DecodedPicture, DecodedPictureFrame, EncodeMode, EncodedPacket,
    EncoderConfig, H264Decoder, H264Encoder, avcc_sample_to_annex_b,
};
use crate::color::{Colorimetry, Nv12Image};
use crate::error::{MediaError, Result};

struct EncoderCallbackState {
    packets: Vec<EncodedPacket>,
    last_error: Option<String>,
}

/// Pure-Rust Apple VideoToolbox hardware H.264 encoder using direct `objc2-*` framework bindings
/// (zero Swift toolchain dependency) with explicit ITU-R BT.709 colorimetry and no B-frame reordering.
pub struct VideoToolboxEncoder {
    session: CFRetained<VTCompressionSession>,
    state: *mut Mutex<EncoderCallbackState>,
    width: u32,
    height: u32,
    fps: u32,
}

impl VideoToolboxEncoder {
    pub fn new(config: EncoderConfig) -> Result<Self> {
        let state = Box::into_raw(Box::new(Mutex::new(EncoderCallbackState {
            packets: Vec::new(),
            last_error: None,
        })));

        let mut raw_session: *mut VTCompressionSession = ptr::null_mut();
        let status = unsafe {
            VTCompressionSession::create(
                kCFAllocatorDefault,
                config.width as i32,
                config.height as i32,
                kCMVideoCodecType_H264,
                None,
                None,
                kCFAllocatorDefault,
                Some(compression_output_callback),
                state.cast::<c_void>(),
                NonNull::from(&mut raw_session),
            )
        };

        if status != 0 || raw_session.is_null() {
            unsafe { drop(Box::from_raw(state)) };
            return Err(MediaError::Codec(format!(
                "VTCompressionSession::create failed with OSStatus {status}"
            )));
        }

        let session = unsafe { CFRetained::from_raw(NonNull::new_unchecked(raw_session)) };

        if let Err(err) = configure_compression_session(&session, config) {
            unsafe {
                session.invalidate();
                drop(Box::from_raw(state));
            }
            return Err(err);
        }

        let prep = unsafe { session.prepare_to_encode_frames() };
        if prep != 0 {
            unsafe {
                session.invalidate();
                drop(Box::from_raw(state));
            }
            return Err(MediaError::Codec(format!(
                "VTCompressionSession::prepare_to_encode_frames failed with OSStatus {prep}"
            )));
        }

        Ok(Self {
            session,
            state,
            width: config.width,
            height: config.height,
            fps: config.fps,
        })
    }

    fn drain_packets(&self) -> Result<Vec<EncodedPacket>> {
        let mutex = unsafe { &*self.state };
        let mut guard = mutex
            .lock()
            .map_err(|_| MediaError::Codec("VideoToolbox callback lock poisoned".to_string()))?;
        if let Some(err) = guard.last_error.take() {
            return Err(MediaError::Codec(err));
        }
        Ok(std::mem::take(&mut guard.packets))
    }
}

impl Drop for VideoToolboxEncoder {
    fn drop(&mut self) {
        unsafe {
            self.session.invalidate();
            drop(Box::from_raw(self.state));
        }
    }
}

impl H264Encoder for VideoToolboxEncoder {
    fn backend_name(&self) -> &'static str {
        "videotoolbox"
    }

    fn encode_rgba(&mut self, rgba: &[u8], frame_index: u64) -> Result<Vec<EncodedPacket>> {
        let expected = (self.width as usize) * (self.height as usize) * 4;
        if rgba.len() != expected {
            return Err(MediaError::InvalidBufferLength {
                expected,
                actual: rgba.len(),
            });
        }

        let pixel_buffer = create_bgra_pixel_buffer_from_rgba(rgba, self.width, self.height)?;
        let image_buffer: &CVImageBuffer = &pixel_buffer;
        let pts = CMTime {
            value: frame_index as i64,
            timescale: self.fps as i32,
            flags: objc2_core_media::CMTimeFlags::Valid,
            epoch: 0,
        };
        let duration = CMTime {
            value: 1,
            timescale: self.fps as i32,
            flags: objc2_core_media::CMTimeFlags::Valid,
            epoch: 0,
        };

        let mut flags = VTEncodeInfoFlags::empty();
        let status = unsafe {
            self.session.encode_frame(
                image_buffer,
                pts,
                duration,
                None,
                frame_index as *mut c_void,
                &mut flags,
            )
        };
        if status != 0 {
            return Err(MediaError::Codec(format!(
                "VTCompressionSession::encode_frame failed at frame {frame_index} with OSStatus {status}"
            )));
        }

        self.drain_packets()
    }

    fn finish(&mut self) -> Result<Vec<EncodedPacket>> {
        let status = unsafe { self.session.complete_frames(kCMTimeInvalid) };
        if status != 0 {
            return Err(MediaError::Codec(format!(
                "VTCompressionSession::complete_frames failed with OSStatus {status}"
            )));
        }
        self.drain_packets()
    }
}

fn configure_compression_session(
    session: &VTCompressionSession,
    config: EncoderConfig,
) -> Result<()> {
    let vt_session: &VTSession = session;

    let set_cf = |key: &CFString, value: &CFType, name: &str| -> Result<()> {
        let status = unsafe { VTSessionSetProperty(vt_session, key, Some(value)) };
        if status != 0 {
            return Err(MediaError::Codec(format!(
                "VTSession::set_property({name}) failed with OSStatus {status}"
            )));
        }
        Ok(())
    };

    let real_time = CFBoolean::new(config.mode == EncodeMode::RealtimeIngest);
    let allow_reordering = CFBoolean::new(false);
    let max_gop = CFNumber::new_i32(config.fps as i32);
    let expected_fps = CFNumber::new_i32(config.fps as i32);
    let bitrate = CFNumber::new_i32(config.effective_bitrate_bps().min(i32::MAX as u32) as i32);

    unsafe {
        set_cf(
            kVTCompressionPropertyKey_RealTime,
            real_time.as_ref(),
            "RealTime",
        )?;
        set_cf(
            kVTCompressionPropertyKey_AllowFrameReordering,
            allow_reordering.as_ref(),
            "AllowFrameReordering",
        )?;
        set_cf(
            kVTCompressionPropertyKey_ProfileLevel,
            kVTProfileLevel_H264_High_AutoLevel.as_ref(),
            "ProfileLevel",
        )?;
        set_cf(
            kVTCompressionPropertyKey_H264EntropyMode,
            kVTH264EntropyMode_CABAC.as_ref(),
            "H264EntropyMode",
        )?;
        set_cf(
            kVTCompressionPropertyKey_MaxKeyFrameInterval,
            max_gop.as_ref(),
            "MaxKeyFrameInterval",
        )?;
        set_cf(
            kVTCompressionPropertyKey_ExpectedFrameRate,
            expected_fps.as_ref(),
            "ExpectedFrameRate",
        )?;
        set_cf(
            kVTCompressionPropertyKey_AverageBitRate,
            bitrate.as_ref(),
            "AverageBitRate",
        )?;
        // Explicit ITU-R BT.709 colorimetry in both VUI SPS and container metadata.
        set_cf(
            kVTCompressionPropertyKey_ColorPrimaries,
            kCVImageBufferColorPrimaries_ITU_R_709_2.as_ref(),
            "ColorPrimaries",
        )?;
        set_cf(
            kVTCompressionPropertyKey_TransferFunction,
            kCVImageBufferTransferFunction_ITU_R_709_2.as_ref(),
            "TransferFunction",
        )?;
        set_cf(
            kVTCompressionPropertyKey_YCbCrMatrix,
            kCVImageBufferYCbCrMatrix_ITU_R_709_2.as_ref(),
            "YCbCrMatrix",
        )?;
    }

    Ok(())
}

fn create_bgra_pixel_buffer_from_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
) -> Result<CFRetained<CVPixelBuffer>> {
    let mut raw_pb: *mut CVPixelBuffer = ptr::null_mut();
    let status = unsafe {
        CVPixelBufferCreate(
            kCFAllocatorDefault,
            width as usize,
            height as usize,
            kCVPixelFormatType_32BGRA,
            None,
            NonNull::from(&mut raw_pb),
        )
    };
    if status != 0 || raw_pb.is_null() {
        return Err(MediaError::Codec(format!(
            "CVPixelBuffer::create failed with CVReturn {status}"
        )));
    }
    let pb = unsafe { CFRetained::from_raw(NonNull::new_unchecked(raw_pb)) };

    // Tag explicit BT.709 attachments so VideoToolbox converts RGB -> YUV using BT.709 matrix.
    let cv_buf: &CVBuffer = &pb;
    unsafe {
        cv_buf.set_attachment(
            kCVImageBufferColorPrimariesKey,
            kCVImageBufferColorPrimaries_ITU_R_709_2.as_ref(),
            CVAttachmentMode::ShouldPropagate,
        );
        cv_buf.set_attachment(
            kCVImageBufferTransferFunctionKey,
            kCVImageBufferTransferFunction_ITU_R_709_2.as_ref(),
            CVAttachmentMode::ShouldPropagate,
        );
        cv_buf.set_attachment(
            kCVImageBufferYCbCrMatrixKey,
            kCVImageBufferYCbCrMatrix_ITU_R_709_2.as_ref(),
            CVAttachmentMode::ShouldPropagate,
        );
    }

    let lock_status = unsafe { CVPixelBufferLockBaseAddress(&pb, CVPixelBufferLockFlags::empty()) };
    if lock_status != 0 {
        return Err(MediaError::Codec(format!(
            "CVPixelBufferLockBaseAddress failed with CVReturn {lock_status}"
        )));
    }

    let base_ptr = CVPixelBufferGetBaseAddress(&pb).cast::<u8>();
    let bytes_per_row = CVPixelBufferGetBytesPerRow(&pb);
    let w = width as usize;
    let h = height as usize;

    if base_ptr.is_null() || bytes_per_row < w * 4 {
        unsafe { CVPixelBufferUnlockBaseAddress(&pb, CVPixelBufferLockFlags::empty()) };
        return Err(MediaError::Codec(
            "CVPixelBuffer returned invalid base address or stride".to_string(),
        ));
    }

    unsafe {
        let dst = std::slice::from_raw_parts_mut(base_ptr, bytes_per_row * h);
        for row in 0..h {
            let src_row = &rgba[row * w * 4..(row + 1) * w * 4];
            let dst_row = &mut dst[row * bytes_per_row..row * bytes_per_row + w * 4];
            for (d, s) in dst_row
                .as_chunks_mut::<4>()
                .0
                .iter_mut()
                .zip(src_row.as_chunks::<4>().0)
            {
                d[0] = s[2]; // B
                d[1] = s[1]; // G
                d[2] = s[0]; // R
                d[3] = 255; // A
            }
        }
        CVPixelBufferUnlockBaseAddress(&pb, CVPixelBufferLockFlags::empty());
    }

    Ok(pb)
}

unsafe extern "C-unwind" fn compression_output_callback(
    output_callback_ref_con: *mut c_void,
    source_frame_ref_con: *mut c_void,
    status: i32,
    _info_flags: VTEncodeInfoFlags,
    sample_buffer: *mut CMSampleBuffer,
) {
    if output_callback_ref_con.is_null() {
        return;
    }
    let mutex = unsafe { &*(output_callback_ref_con.cast::<Mutex<EncoderCallbackState>>()) };
    let Ok(mut guard) = mutex.lock() else {
        return;
    };

    if status != 0 {
        guard.last_error = Some(format!(
            "VideoToolbox encode callback error: OSStatus {status}"
        ));
        return;
    }
    if sample_buffer.is_null() {
        return;
    }

    let sbuf = unsafe { &*sample_buffer };
    let frame_index = source_frame_ref_con as u64;

    match extract_annex_b_from_sample_buffer(sbuf, frame_index) {
        Ok(packet) => guard.packets.push(packet),
        Err(err) => guard.last_error = Some(err.to_string()),
    }
}

fn extract_annex_b_from_sample_buffer(
    sbuf: &CMSampleBuffer,
    frame_index: u64,
) -> Result<EncodedPacket> {
    // Check whether the sample is a sync frame (keyframe): absent `NotSync` or false means keyframe.
    let mut is_keyframe = true;
    if let Some(attachments) = unsafe { sbuf.sample_attachments_array(false) } {
        let count = attachments.count();
        if count > 0 {
            let dict_ptr = unsafe { attachments.value_at_index(0) }.cast::<CFDictionary>();
            if !dict_ptr.is_null() {
                let dict = unsafe { &*dict_ptr };
                let key =
                    unsafe { kCMSampleAttachmentKey_NotSync } as *const CFString as *const c_void;
                let mut val: *const c_void = ptr::null();
                if unsafe { dict.value_if_present(key, &mut val) } && !val.is_null() {
                    let b = unsafe { &*(val.cast::<CFBoolean>()) };
                    if b.as_bool() {
                        is_keyframe = false;
                    }
                }
            }
        }
    }

    let mut annex_b = Vec::new();
    let mut nal_length_size = 4usize;

    if let Some(fmt_desc) = unsafe { sbuf.format_description() } {
        let mut param_count: usize = 0;
        let mut nal_header_len: i32 = 4;
        let count_status = unsafe {
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                &fmt_desc,
                0,
                ptr::null_mut(),
                ptr::null_mut(),
                &mut param_count,
                &mut nal_header_len,
            )
        };
        if count_status == 0 && (1..=4).contains(&nal_header_len) {
            nal_length_size = nal_header_len as usize;
        }

        if is_keyframe && count_status == 0 {
            for idx in 0..param_count {
                let mut ptr_out: *const u8 = ptr::null();
                let mut size_out: usize = 0;
                let st = unsafe {
                    CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                        &fmt_desc,
                        idx,
                        &mut ptr_out,
                        &mut size_out,
                        ptr::null_mut(),
                        ptr::null_mut(),
                    )
                };
                if st == 0 && !ptr_out.is_null() && size_out > 0 {
                    let slice = unsafe { std::slice::from_raw_parts(ptr_out, size_out) };
                    annex_b.extend_from_slice(&[0, 0, 0, 1]);
                    annex_b.extend_from_slice(slice);
                }
            }
        }
    }

    let Some(data_buf) = (unsafe { sbuf.data_buffer() }) else {
        return Err(MediaError::Codec(
            "VideoToolbox CMSampleBuffer missing CMBlockBuffer".to_string(),
        ));
    };

    let data_len = unsafe { data_buf.data_length() };
    let mut avcc_bytes = vec![0u8; data_len];
    let copy_status = unsafe {
        data_buf.copy_data_bytes(
            0,
            data_len,
            NonNull::new_unchecked(avcc_bytes.as_mut_ptr().cast::<c_void>()),
        )
    };
    if copy_status != 0 {
        return Err(MediaError::Codec(format!(
            "CMBlockBuffer::copy_data_bytes failed with OSStatus {copy_status}"
        )));
    }

    let frame_annex_b = avcc_sample_to_annex_b(&avcc_bytes, nal_length_size)?;
    annex_b.extend_from_slice(&frame_annex_b);

    Ok(EncodedPacket {
        annex_b,
        frame_index,
        is_keyframe,
    })
}

// ---------------------------------------------------------------------------
// Hardware H.264 Decoder (`VTDecompressionSession`) — handles High-profile B-frames
// ---------------------------------------------------------------------------

struct DecoderCallbackState {
    colorimetry: Colorimetry,
    pictures: Vec<DecodedPictureFrame>,
    last_error: Option<String>,
}

/// Pure-Rust Apple VideoToolbox hardware H.264 decoder supporting Baseline, Main, and
/// High-profile B-frame streams (including `0.2.0` `libx264` takes) with explicit source colorimetry.
pub struct VideoToolboxDecoder {
    session: CFRetained<VTDecompressionSession>,
    format_desc: CFRetained<CMFormatDescription>,
    state: *mut Mutex<DecoderCallbackState>,
}

impl VideoToolboxDecoder {
    pub fn new(
        avcc: &AvccConfig,
        width: u32,
        height: u32,
        colorimetry: Colorimetry,
    ) -> Result<Self> {
        let mut param_ptrs: Vec<NonNull<u8>> = Vec::new();
        let mut param_sizes: Vec<usize> = Vec::new();
        for nal in avcc.sps.iter().chain(avcc.pps.iter()) {
            let ptr = NonNull::new(nal.as_ptr().cast_mut())
                .ok_or_else(|| MediaError::Codec("empty H.264 parameter set".to_string()))?;
            param_ptrs.push(ptr);
            param_sizes.push(nal.len());
        }

        let mut raw_fmt: *const CMFormatDescription = ptr::null();
        let fmt_status = unsafe {
            CMVideoFormatDescriptionCreateFromH264ParameterSets(
                kCFAllocatorDefault,
                param_ptrs.len(),
                NonNull::new_unchecked(param_ptrs.as_mut_ptr()),
                NonNull::new_unchecked(param_sizes.as_mut_ptr()),
                avcc.nal_length_size as i32,
                NonNull::from(&mut raw_fmt),
            )
        };
        if fmt_status != 0 || raw_fmt.is_null() {
            return Err(MediaError::Codec(format!(
                "CMVideoFormatDescriptionCreateFromH264ParameterSets failed with OSStatus {fmt_status}"
            )));
        }
        let format_desc =
            unsafe { CFRetained::from_raw(NonNull::new_unchecked(raw_fmt.cast_mut())) };

        // Request hardware-native limited-range NV12 (`420v`) buffers so we apply the exact
        // detected source colorimetry (BT.709 vs legacy BT.601) identically across platforms.
        let dst_attrs = build_nv12_dest_attributes(width, height)?;

        let state = Box::into_raw(Box::new(Mutex::new(DecoderCallbackState {
            colorimetry,
            pictures: Vec::new(),
            last_error: None,
        })));

        let cb_record = VTDecompressionOutputCallbackRecord {
            decompressionOutputCallback: Some(decompression_output_callback),
            decompressionOutputRefCon: state.cast::<c_void>(),
        };

        let mut raw_session: *mut VTDecompressionSession = ptr::null_mut();
        let status = unsafe {
            VTDecompressionSession::create(
                kCFAllocatorDefault,
                &format_desc,
                None,
                Some(dst_attrs.as_opaque()),
                &cb_record,
                NonNull::from(&mut raw_session),
            )
        };
        if status != 0 || raw_session.is_null() {
            unsafe { drop(Box::from_raw(state)) };
            return Err(MediaError::Codec(format!(
                "VTDecompressionSession::create failed with OSStatus {status}"
            )));
        }
        let session = unsafe { CFRetained::from_raw(NonNull::new_unchecked(raw_session)) };

        Ok(Self {
            session,
            format_desc,
            state,
        })
    }

    fn drain_pictures(&self) -> Result<Vec<DecodedPictureFrame>> {
        let mutex = unsafe { &*self.state };
        let mut guard = mutex
            .lock()
            .map_err(|_| MediaError::Codec("VideoToolbox decoder lock poisoned".to_string()))?;
        if let Some(err) = guard.last_error.take() {
            return Err(MediaError::Codec(err));
        }
        Ok(std::mem::take(&mut guard.pictures))
    }

    fn drain_frames(&self) -> Result<Vec<DecodedFrame>> {
        self.drain_pictures()?
            .into_iter()
            .map(|pf| {
                Ok(DecodedFrame {
                    rgba: pf.picture.into_rgba()?,
                    pts: pf.pts,
                })
            })
            .collect()
    }
}

impl Drop for VideoToolboxDecoder {
    fn drop(&mut self) {
        unsafe {
            self.session.invalidate();
            drop(Box::from_raw(self.state));
        }
    }
}

impl H264Decoder for VideoToolboxDecoder {
    fn backend_name(&self) -> &'static str {
        "videotoolbox"
    }

    fn decode_avcc_sample(&mut self, sample: &[u8], pts: i64) -> Result<Vec<DecodedFrame>> {
        self.decode_avcc_sample_inner(sample, pts)?;
        self.drain_frames()
    }

    fn flush(&mut self) -> Result<Vec<DecodedFrame>> {
        self.flush_inner()?;
        self.drain_frames()
    }

    fn decode_avcc_sample_pictures(
        &mut self,
        sample: &[u8],
        pts: i64,
    ) -> Result<Vec<DecodedPictureFrame>> {
        self.decode_avcc_sample_inner(sample, pts)?;
        self.drain_pictures()
    }

    fn flush_pictures(&mut self) -> Result<Vec<DecodedPictureFrame>> {
        self.flush_inner()?;
        self.drain_pictures()
    }
}

impl VideoToolboxDecoder {
    fn decode_avcc_sample_inner(&mut self, sample: &[u8], pts: i64) -> Result<()> {
        let mut raw_block: *mut CMBlockBuffer = ptr::null_mut();
        let mut sample_copy = sample.to_vec();
        let block_status = unsafe {
            CMBlockBuffer::create_with_memory_block(
                kCFAllocatorDefault,
                sample_copy.as_mut_ptr().cast::<c_void>(),
                sample_copy.len(),
                objc2_core_foundation::kCFAllocatorNull,
                ptr::null(),
                0,
                sample_copy.len(),
                0,
                NonNull::from(&mut raw_block),
            )
        };
        if block_status != 0 || raw_block.is_null() {
            return Err(MediaError::Codec(format!(
                "CMBlockBuffer::create_with_memory_block failed with OSStatus {block_status}"
            )));
        }
        let block = unsafe { CFRetained::from_raw(NonNull::new_unchecked(raw_block)) };

        let invalid_time = unsafe { kCMTimeInvalid };
        let timing = CMSampleTimingInfo {
            duration: invalid_time,
            presentationTimeStamp: CMTime {
                value: pts,
                timescale: 90_000,
                flags: objc2_core_media::CMTimeFlags::Valid,
                epoch: 0,
            },
            decodeTimeStamp: invalid_time,
        };
        let sample_size = sample_copy.len();

        let mut raw_sbuf: *mut CMSampleBuffer = ptr::null_mut();
        let sbuf_status = unsafe {
            CMSampleBuffer::create_ready(
                kCFAllocatorDefault,
                Some(&block),
                Some(&self.format_desc),
                1,
                1,
                &timing,
                1,
                &sample_size,
                NonNull::from(&mut raw_sbuf),
            )
        };
        if sbuf_status != 0 || raw_sbuf.is_null() {
            return Err(MediaError::Codec(format!(
                "CMSampleBuffer::create_ready failed with OSStatus {sbuf_status}"
            )));
        }
        let sbuf = unsafe { CFRetained::from_raw(NonNull::new_unchecked(raw_sbuf)) };

        let mut info_flags = VTDecodeInfoFlags::empty();
        // Synchronous decode (empty flags) so `sample_copy` stays alive across the call.
        let dec_status = unsafe {
            self.session.decode_frame(
                &sbuf,
                VTDecodeFrameFlags::empty(),
                pts as *mut c_void,
                &mut info_flags,
            )
        };
        drop(sbuf);
        drop(block);
        drop(sample_copy);

        if dec_status != 0 {
            return Err(MediaError::Codec(format!(
                "VTDecompressionSession::decode_frame failed with OSStatus {dec_status}"
            )));
        }

        Ok(())
    }

    fn flush_inner(&mut self) -> Result<()> {
        let st1 = unsafe { self.session.finish_delayed_frames() };
        if st1 != 0 {
            return Err(MediaError::Codec(format!(
                "VTDecompressionSession::finish_delayed_frames failed with OSStatus {st1}"
            )));
        }
        let st2 = unsafe { self.session.wait_for_asynchronous_frames() };
        if st2 != 0 {
            return Err(MediaError::Codec(format!(
                "VTDecompressionSession::wait_for_asynchronous_frames failed with OSStatus {st2}"
            )));
        }
        Ok(())
    }
}

fn build_nv12_dest_attributes(width: u32, height: u32) -> Result<CFRetained<CFMutableDictionary>> {
    let dict = unsafe {
        CFMutableDictionary::new(
            kCFAllocatorDefault,
            4,
            &kCFTypeDictionaryKeyCallBacks,
            &kCFTypeDictionaryValueCallBacks,
        )
    }
    .ok_or_else(|| MediaError::Codec("failed to allocate CFMutableDictionary".to_string()))?;

    let fmt = CFNumber::new_i32(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange as i32);
    let w = CFNumber::new_i32(width as i32);
    let h = CFNumber::new_i32(height as i32);
    let align = CFNumber::new_i32(16);

    unsafe {
        CFMutableDictionary::set_value(
            Some(&dict),
            (kCVPixelBufferPixelFormatTypeKey as *const CFString).cast::<c_void>(),
            (&*fmt as *const CFNumber).cast::<c_void>(),
        );
        CFMutableDictionary::set_value(
            Some(&dict),
            (kCVPixelBufferWidthKey as *const CFString).cast::<c_void>(),
            (&*w as *const CFNumber).cast::<c_void>(),
        );
        CFMutableDictionary::set_value(
            Some(&dict),
            (kCVPixelBufferHeightKey as *const CFString).cast::<c_void>(),
            (&*h as *const CFNumber).cast::<c_void>(),
        );
        CFMutableDictionary::set_value(
            Some(&dict),
            (kCVPixelBufferBytesPerRowAlignmentKey as *const CFString).cast::<c_void>(),
            (&*align as *const CFNumber).cast::<c_void>(),
        );
    }

    let _ = Arc::new(());
    Ok(dict)
}

unsafe extern "C-unwind" fn decompression_output_callback(
    decompression_output_ref_con: *mut c_void,
    source_frame_ref_con: *mut c_void,
    status: i32,
    _info_flags: VTDecodeInfoFlags,
    image_buffer: *mut CVImageBuffer,
    pts: CMTime,
    _duration: CMTime,
) {
    if decompression_output_ref_con.is_null() {
        return;
    }
    let mutex = unsafe { &*(decompression_output_ref_con.cast::<Mutex<DecoderCallbackState>>()) };
    let Ok(mut guard) = mutex.lock() else {
        return;
    };

    if status != 0 {
        guard.last_error = Some(format!(
            "VideoToolbox decode callback error: OSStatus {status}"
        ));
        return;
    }
    if image_buffer.is_null() {
        return;
    }

    let pb = unsafe { &*(image_buffer.cast::<CVPixelBuffer>()) };
    let lock_st = unsafe { CVPixelBufferLockBaseAddress(pb, CVPixelBufferLockFlags::ReadOnly) };
    if lock_st != 0 {
        guard.last_error = Some(format!(
            "CVPixelBufferLockBaseAddress (decode) failed with CVReturn {lock_st}"
        ));
        return;
    }

    let y_ptr = CVPixelBufferGetBaseAddressOfPlane(pb, 0).cast::<u8>();
    let uv_ptr = CVPixelBufferGetBaseAddressOfPlane(pb, 1).cast::<u8>();
    let y_stride = CVPixelBufferGetBytesPerRowOfPlane(pb, 0);
    let uv_stride = CVPixelBufferGetBytesPerRowOfPlane(pb, 1);
    let w = CVPixelBufferGetWidth(pb) as u32;
    let h = CVPixelBufferGetHeight(pb) as u32;

    let decoded = if y_ptr.is_null()
        || uv_ptr.is_null()
        || w == 0
        || h == 0
        || y_stride < (w as usize)
        || uv_stride < (w as usize).div_ceil(2) * 2
    {
        Err(MediaError::Codec(
            "decoded NV12 CVPixelBuffer has invalid dimensions or plane pointers".to_string(),
        ))
    } else {
        let y_slice = unsafe { std::slice::from_raw_parts(y_ptr, y_stride * (h as usize)) };
        let uv_rows = (h as usize).div_ceil(2);
        let uv_slice = unsafe { std::slice::from_raw_parts(uv_ptr, uv_stride * uv_rows) };
        Nv12Image::from_strided(
            guard.colorimetry,
            y_slice,
            uv_slice,
            y_stride,
            uv_stride,
            w,
            h,
        )
    };

    unsafe { CVPixelBufferUnlockBaseAddress(pb, CVPixelBufferLockFlags::ReadOnly) };

    let out_pts = if pts.flags.contains(objc2_core_media::CMTimeFlags::Valid) {
        pts.value
    } else {
        source_frame_ref_con as i64
    };

    match decoded {
        Ok(nv12) => guard.pictures.push(DecodedPictureFrame {
            picture: DecodedPicture::Nv12(nv12),
            pts: out_pts,
        }),
        Err(err) => guard.last_error = Some(err.to_string()),
    }
}
