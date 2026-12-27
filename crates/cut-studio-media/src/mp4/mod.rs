use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::path::Path;
use std::sync::Arc;

use cut_studio_core::{FPS, VideoMedia};
use muxide::api::{Muxer, MuxerBuilder, VideoCodec};
use re_mp4::{Mp4, TrackKind};

use crate::codec::{
    AvccConfig, DecodedFrame, DecodedPicture, EncodedPacket, H264Decoder, create_decoder,
    extract_sps_pps_from_annex_b,
};
use crate::color::{Colorimetry, RgbaImage};
use crate::error::{MediaError, Result};

/// Verified metadata for a video track demuxed from an MP4 file.
#[derive(Debug, Clone, PartialEq)]
pub struct VideoTrackInfo {
    pub width: u32,
    pub height: u32,
    pub timescale: u64,
    pub duration: u64,
    pub frame_count: u64,
    pub avg_fps: f64,
    pub colorimetry: Colorimetry,
}

/// Demuxed MP4 video source backed by `re_mp4`.
pub struct Mp4Source {
    bytes: Vec<u8>,
    mp4: Mp4,
    track_id: u32,
    info: VideoTrackInfo,
    avcc: AvccConfig,
}

impl Mp4Source {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path_ref = path.as_ref();
        let bytes = fs::read(path_ref)?;
        Self::from_bytes(bytes)
            .map_err(|e| MediaError::Mp4Demux(format!("{}: {e}", path_ref.display())))
    }

    pub fn from_bytes(bytes: Vec<u8>) -> Result<Self> {
        let mp4 = Mp4::read_bytes(&bytes)
            .map_err(|e| MediaError::Mp4Demux(format!("failed to parse MP4 container: {e}")))?;

        let (track_id, track) = mp4
            .tracks()
            .iter()
            .find(|(_, t)| t.kind == Some(TrackKind::Video))
            .ok_or_else(|| MediaError::Mp4Demux("MP4 contains no video track".to_string()))?;

        let avcc_bytes = track.raw_codec_config(&mp4).ok_or_else(|| {
            MediaError::Mp4Demux("video track missing avcC codec config".to_string())
        })?;
        let avcc = AvccConfig::parse(&avcc_bytes)?;

        let frame_count = track.samples.len() as u64;
        let avg_fps = if track.duration > 0 && frame_count > 0 {
            (frame_count as f64) * (track.timescale as f64) / (track.duration as f64)
        } else {
            0.0
        };

        // Detect source colorimetry from the MP4 `colr` (`nclx`) box first, then the H.264 SPS
        // VUI `matrix_coefficients`, falling back to BT.601 for untagged legacy 0.2.0 takes
        // recorded by FFmpeg's default libswscale matrix.
        let colorimetry = read_mp4_colr_colorimetry(&bytes)
            .or_else(|| avcc.sps_vui_colorimetry())
            .unwrap_or(Colorimetry::Bt601);

        let info = VideoTrackInfo {
            width: u32::from(track.width),
            height: u32::from(track.height),
            timescale: track.timescale,
            duration: track.duration,
            frame_count,
            avg_fps,
            colorimetry,
        };

        let track_id = *track_id;
        Ok(Self {
            bytes,
            mp4,
            track_id,
            info,
            avcc,
        })
    }

    pub fn info(&self) -> &VideoTrackInfo {
        &self.info
    }

    pub fn avcc(&self) -> &AvccConfig {
        &self.avcc
    }

    /// Verify that the demuxed MP4 video track matches the `take.json` `VideoMedia` contract:
    /// exact width/height, exact `frameCount`, and 30 fps CFR average rate.
    pub fn verify_against(&self, path: &Path, expected: &VideoMedia) -> Result<()> {
        if self.info.width != expected.width || self.info.height != expected.height {
            return Err(MediaError::SourceVerification {
                path: path.to_path_buf(),
                reason: format!(
                    "expected {}x{} video, found {}x{}",
                    expected.width, expected.height, self.info.width, self.info.height
                ),
            });
        }

        if self.info.frame_count != expected.frame_count {
            return Err(MediaError::SourceVerification {
                path: path.to_path_buf(),
                reason: format!(
                    "expected {} frames, found {}",
                    expected.frame_count, self.info.frame_count
                ),
            });
        }

        if self.info.timescale == 0 || self.info.duration == 0 || self.info.frame_count == 0 {
            return Err(MediaError::SourceVerification {
                path: path.to_path_buf(),
                reason: format!("expected {FPS} fps CFR video, found empty timing metadata"),
            });
        }

        // Match exact 30 fps CFR (`duration / timescale == frame_count / 30`), rejecting drift
        // rates like `30000/1001` (29.97 fps) while still tolerating integer duration rounding
        // (< 1 track tick) when a container uses a timescale not divisible by 30 (e.g. 1000 Hz).
        let lhs = u128::from(self.info.duration) * u128::from(FPS);
        let rhs = u128::from(self.info.frame_count) * u128::from(self.info.timescale);
        let timing_matches = if self.info.timescale.is_multiple_of(u64::from(FPS)) {
            lhs == rhs
        } else {
            lhs.abs_diff(rhs) < u128::from(FPS)
        };
        if !timing_matches {
            return Err(MediaError::SourceVerification {
                path: path.to_path_buf(),
                reason: format!(
                    "expected exact {FPS} fps CFR video, found {:.5} fps (duration={}, timescale={}, frames={})",
                    self.info.avg_fps,
                    self.info.duration,
                    self.info.timescale,
                    self.info.frame_count
                ),
            });
        }

        Ok(())
    }

    /// Decode all frames of the video track in **display (presentation) order**.
    ///
    /// Samples are fed in MP4 decode order (including B-frame streams such as `0.2.0`
    /// `libx264` takes) and ordered by `composition_timestamp` after flushing.
    pub fn decode_all_frames(&self) -> Result<Vec<RgbaImage>> {
        let mut decoder = create_decoder(
            &self.avcc,
            self.info.width,
            self.info.height,
            self.info.colorimetry,
        )?;
        self.decode_all_with_decoder(&mut *decoder)
    }

    /// Decode all frames using an explicit `H264Decoder` implementation (useful for testing
    /// both hardware and software decode backends).
    pub fn decode_all_with_decoder(&self, decoder: &mut dyn H264Decoder) -> Result<Vec<RgbaImage>> {
        let track = self
            .mp4
            .tracks()
            .get(&self.track_id)
            .ok_or_else(|| MediaError::Mp4Demux("video track disappeared".to_string()))?;

        let mut decoded: Vec<DecodedFrame> = Vec::with_capacity(track.samples.len());
        for sample in &track.samples {
            let range = sample.byte_range();
            let payload = self.bytes.get(range.clone()).ok_or_else(|| {
                MediaError::Mp4Demux(format!(
                    "sample {} byte range {:?} exceeds MP4 length {}",
                    sample.id,
                    range,
                    self.bytes.len()
                ))
            })?;
            let batch = decoder.decode_avcc_sample(payload, sample.composition_timestamp)?;
            decoded.extend(batch);
        }
        decoded.extend(decoder.flush()?);

        // VideoToolbox attaches each sample's exact `presentationTimeStamp` so sorting by `pts`
        // recovers exact display order even across arbitrary B-frame pyramids.
        // OpenH264 emits frames in POC display order already and preserves monotonic PTS ordering.
        decoded.sort_by_key(|f| f.pts);

        Ok(decoded.into_iter().map(|f| f.rgba).collect())
    }

    /// Create an O(1)-memory streaming reader that yields decoded frames in exact display order
    /// on demand (holding only the active B-frame reorder window and the current frame in memory).
    pub fn stream(&self) -> Result<Mp4FrameStream<'_>> {
        let decoder = create_decoder(
            &self.avcc,
            self.info.width,
            self.info.height,
            self.info.colorimetry,
        )?;
        self.stream_with_decoder(decoder)
    }

    /// Create a streaming reader backed by an explicit `H264Decoder`.
    pub fn stream_with_decoder(&self, decoder: Box<dyn H264Decoder>) -> Result<Mp4FrameStream<'_>> {
        let track = self
            .mp4
            .tracks()
            .get(&self.track_id)
            .ok_or_else(|| MediaError::Mp4Demux("video track disappeared".to_string()))?;

        let mut sorted_cts: Vec<i64> = track
            .samples
            .iter()
            .map(|s| s.composition_timestamp)
            .collect();
        sorted_cts.sort_unstable();

        Ok(Mp4FrameStream {
            source: self,
            decoder,
            sorted_cts,
            sample_cursor: 0,
            flushed: false,
            next_display_idx: 0,
            reorder_buf: BTreeMap::new(),
            display_queue: VecDeque::new(),
            current: None,
            current_rgba: None,
        })
    }
}

/// Streaming display-order MP4 video frame reader with bounded memory usage.
pub struct Mp4FrameStream<'a> {
    source: &'a Mp4Source,
    decoder: Box<dyn H264Decoder>,
    sorted_cts: Vec<i64>,
    sample_cursor: usize,
    flushed: bool,
    next_display_idx: usize,
    reorder_buf: BTreeMap<i64, DecodedPicture>,
    display_queue: VecDeque<DecodedPicture>,
    current: Option<(usize, Arc<DecodedPicture>)>,
    current_rgba: Option<(usize, RgbaImage)>,
}

impl<'a> Mp4FrameStream<'a> {
    /// Return the decoded RGBA image at presentation index `target_idx`, decoding forward
    /// (dropping skipped intermediate frames) or rewinding cleanly if `target_idx` precedes
    /// the current cursor.
    pub fn frame_at(&mut self, target_idx: usize) -> Result<&RgbaImage> {
        self.advance_to(target_idx)?;
        if let Some((idx, _)) = &self.current_rgba
            && *idx == target_idx
        {
            return Ok(&self.current_rgba.as_ref().unwrap().1);
        }
        let rgba = self.current.as_ref().unwrap().1.to_rgba()?;
        self.current_rgba = Some((target_idx, rgba));
        Ok(&self.current_rgba.as_ref().unwrap().1)
    }

    /// Return the decoded picture (RGBA or compact NV12) at presentation index `target_idx` as a
    /// shared [`Arc<DecodedPicture>`] so concurrent export workers can perform NV12 -> RGBA
    /// conversion and scaling in parallel without copying.
    pub fn picture_at_arc(&mut self, target_idx: usize) -> Result<Arc<DecodedPicture>> {
        self.advance_to(target_idx)?;
        Ok(Arc::clone(&self.current.as_ref().unwrap().1))
    }

    fn advance_to(&mut self, target_idx: usize) -> Result<()> {
        let total = self.sorted_cts.len();
        if target_idx >= total {
            return Err(MediaError::Mp4Demux(format!(
                "requested frame index {target_idx} out of range (track has {total} frames)"
            )));
        }

        if let Some((cur_idx, _)) = &self.current {
            if *cur_idx == target_idx {
                return Ok(());
            }
            if *cur_idx > target_idx {
                self.reset()?;
            }
        }

        while self
            .current
            .as_ref()
            .is_none_or(|(cur_idx, _)| *cur_idx < target_idx)
        {
            let next_idx = self.next_display_idx;
            let frame = self.next_display_picture()?.ok_or_else(|| {
                MediaError::Mp4Demux(format!(
                    "video stream ended early at frame {next_idx} before target frame {target_idx}"
                ))
            })?;
            self.current = Some((next_idx, Arc::new(frame)));
            self.current_rgba = None;
        }

        Ok(())
    }

    fn reset(&mut self) -> Result<()> {
        self.decoder = create_decoder(
            &self.source.avcc,
            self.source.info.width,
            self.source.info.height,
            self.source.info.colorimetry,
        )?;
        self.sample_cursor = 0;
        self.flushed = false;
        self.next_display_idx = 0;
        self.reorder_buf.clear();
        self.display_queue.clear();
        self.current = None;
        self.current_rgba = None;
        Ok(())
    }

    fn next_display_picture(&mut self) -> Result<Option<DecodedPicture>> {
        if self.next_display_idx >= self.sorted_cts.len() {
            return Ok(None);
        }

        let track = self
            .source
            .mp4
            .tracks()
            .get(&self.source.track_id)
            .ok_or_else(|| MediaError::Mp4Demux("video track disappeared".to_string()))?;

        if self.decoder.emits_in_display_order() {
            while self.display_queue.is_empty() {
                if self.sample_cursor < track.samples.len() {
                    let sample = &track.samples[self.sample_cursor];
                    self.sample_cursor += 1;
                    let range = sample.byte_range();
                    let payload = self.source.bytes.get(range.clone()).ok_or_else(|| {
                        MediaError::Mp4Demux(format!(
                            "sample {} byte range {:?} exceeds MP4 length {}",
                            sample.id,
                            range,
                            self.source.bytes.len()
                        ))
                    })?;
                    let batch = self
                        .decoder
                        .decode_avcc_sample_pictures(payload, sample.composition_timestamp)?;
                    for f in batch {
                        self.display_queue.push_back(f.picture);
                    }
                } else if !self.flushed {
                    self.flushed = true;
                    for f in self.decoder.flush_pictures()? {
                        self.display_queue.push_back(f.picture);
                    }
                } else {
                    return Ok(None);
                }
            }
            let frame = self.display_queue.pop_front();
            if frame.is_some() {
                self.next_display_idx += 1;
            }
            return Ok(frame);
        }

        // PTS-reordered streaming (e.g. VideoToolbox B-frame streams):
        // Keep feeding samples until the exact next expected `composition_timestamp` arrives.
        let expected_pts = self.sorted_cts[self.next_display_idx];
        loop {
            if let Some(frame) = self.reorder_buf.remove(&expected_pts) {
                self.next_display_idx += 1;
                return Ok(Some(frame));
            }
            if self.sample_cursor < track.samples.len() {
                let sample = &track.samples[self.sample_cursor];
                self.sample_cursor += 1;
                let range = sample.byte_range();
                let payload = self.source.bytes.get(range.clone()).ok_or_else(|| {
                    MediaError::Mp4Demux(format!(
                        "sample {} byte range {:?} exceeds MP4 length {}",
                        sample.id,
                        range,
                        self.source.bytes.len()
                    ))
                })?;
                let batch = self
                    .decoder
                    .decode_avcc_sample_pictures(payload, sample.composition_timestamp)?;
                for f in batch {
                    self.reorder_buf.insert(f.pts, f.picture);
                }
            } else if !self.flushed {
                self.flushed = true;
                for f in self.decoder.flush_pictures()? {
                    self.reorder_buf.insert(f.pts, f.picture);
                }
            } else {
                // Fallback if a non-standard stream had duplicate/shifted PTS values: emit earliest.
                let next = self.reorder_buf.pop_first().map(|(_, img)| img);
                if next.is_some() {
                    self.next_display_idx += 1;
                }
                return Ok(next);
            }
        }
    }
}

/// Fast-start (`ftyp -> moov -> mdat`) H.264 MP4 writer with explicit ISO-BMFF `colr` (`nclx`)
/// ITU-R BT.709 signaling.
pub struct FastStartMp4Writer {
    width: u32,
    height: u32,
    fps: u32,
    colorimetry: Colorimetry,
    packets: Vec<EncodedPacket>,
}

impl FastStartMp4Writer {
    pub fn new(width: u32, height: u32, fps: u32, colorimetry: Colorimetry) -> Self {
        Self {
            width,
            height,
            fps,
            colorimetry,
            packets: Vec::new(),
        }
    }

    pub fn push_packet(&mut self, packet: EncodedPacket) {
        self.packets.push(packet);
    }

    pub fn push_packets(&mut self, packets: Vec<EncodedPacket>) {
        self.packets.extend(packets);
    }

    /// Finalize the MP4 into an in-memory fast-start byte buffer with explicit BT.709 `colr` (`nclx`).
    pub fn finish_bytes(self) -> Result<Vec<u8>> {
        if self.packets.is_empty() {
            return Err(MediaError::Mp4Mux(
                "cannot finalize MP4 with zero video frames".to_string(),
            ));
        }

        // Locate initial SPS/PPS from the encoded stream (typically present in the first IDR packet).
        let mut sps: Option<Vec<u8>> = None;
        let mut pps: Option<Vec<u8>> = None;
        for pkt in &self.packets {
            let (s, p) = extract_sps_pps_from_annex_b(&pkt.annex_b);
            if sps.is_none() {
                sps = s;
            }
            if pps.is_none() {
                pps = p;
            }
            if sps.is_some() && pps.is_some() {
                break;
            }
        }

        let mut raw_mp4 = Vec::<u8>::new();
        {
            let mut builder = MuxerBuilder::new(&mut raw_mp4)
                .video(
                    VideoCodec::H264,
                    self.width,
                    self.height,
                    f64::from(self.fps),
                )
                .with_fast_start(true);
            if let Some(s) = sps {
                builder = builder.with_sps(s);
            }
            if let Some(p) = pps {
                builder = builder.with_pps(p);
            }

            let mut muxer: Muxer<&mut Vec<u8>> = builder
                .build()
                .map_err(|e| MediaError::Mp4Mux(format!("muxide build failed: {e}")))?;

            let fps_f64 = f64::from(self.fps.max(1));
            for (idx, pkt) in self.packets.iter().enumerate() {
                let pts_secs = (idx as f64) / fps_f64;
                muxer
                    .write_video(pts_secs, &pkt.annex_b, pkt.is_keyframe)
                    .map_err(|e| {
                        MediaError::Mp4Mux(format!("muxide write_video failed at frame {idx}: {e}"))
                    })?;
            }

            muxer
                .finish()
                .map_err(|e| MediaError::Mp4Mux(format!("muxide finish failed: {e}")))?;
        }

        inject_bt709_colr_box(raw_mp4, self.colorimetry)
    }

    /// Atomically write the fast-start BT.709 MP4 to `output_path` via a sibling temporary file.
    pub fn write_to_path(self, output_path: impl AsRef<Path>) -> Result<usize> {
        let output_path = output_path.as_ref();
        let bytes = self.finish_bytes()?;
        let len = bytes.len();
        crate::atomic::write_file_atomic(output_path, &bytes)?;
        Ok(len)
    }
}

/// Build the 19-byte ISO/IEC 14496-12 `colr` (`nclx`) box for explicit colorimetry signaling.
fn build_colr_nclx_box(colorimetry: Colorimetry) -> [u8; 19] {
    let mut box_bytes = [0u8; 19];
    box_bytes[0..4].copy_from_slice(&19u32.to_be_bytes());
    box_bytes[4..8].copy_from_slice(b"colr");
    box_bytes[8..12].copy_from_slice(b"nclx");
    box_bytes[12..14].copy_from_slice(&colorimetry.color_primaries().to_be_bytes());
    box_bytes[14..16].copy_from_slice(&colorimetry.transfer_characteristics().to_be_bytes());
    box_bytes[16..18].copy_from_slice(&colorimetry.matrix_coefficients().to_be_bytes());
    box_bytes[18] = if colorimetry.full_range() { 0x80 } else { 0x00 };
    box_bytes
}

#[derive(Debug, Clone, Copy)]
struct BoxSpan {
    start: usize,
    end: usize,
    header_len: usize,
    kind: [u8; 4],
}

fn read_box_at(data: &[u8], offset: usize, limit: usize) -> Option<BoxSpan> {
    if offset + 8 > limit {
        return None;
    }
    let size32 = u32::from_be_bytes([
        data[offset],
        data[offset + 1],
        data[offset + 2],
        data[offset + 3],
    ]) as usize;
    let kind = [
        data[offset + 4],
        data[offset + 5],
        data[offset + 6],
        data[offset + 7],
    ];
    let (total_size, header_len) = if size32 == 1 {
        if offset + 16 > limit {
            return None;
        }
        let size64 = u64::from_be_bytes([
            data[offset + 8],
            data[offset + 9],
            data[offset + 10],
            data[offset + 11],
            data[offset + 12],
            data[offset + 13],
            data[offset + 14],
            data[offset + 15],
        ]) as usize;
        (size64, 16)
    } else if size32 == 0 {
        (limit - offset, 8)
    } else {
        (size32, 8)
    };

    if total_size < header_len || offset + total_size > limit {
        return None;
    }

    Some(BoxSpan {
        start: offset,
        end: offset + total_size,
        header_len,
        kind,
    })
}

fn find_child_boxes(data: &[u8], start: usize, end: usize) -> Vec<BoxSpan> {
    let mut out = Vec::new();
    let mut cur = start;
    while cur + 8 <= end {
        let Some(b) = read_box_at(data, cur, end) else {
            break;
        };
        out.push(b);
        cur = b.end;
    }
    out
}

fn write_u32_be(data: &mut [u8], offset: usize, val: u32) {
    data[offset..offset + 4].copy_from_slice(&val.to_be_bytes());
}

fn read_u32_be(data: &[u8], offset: usize) -> u32 {
    u32::from_be_bytes([
        data[offset],
        data[offset + 1],
        data[offset + 2],
        data[offset + 3],
    ])
}

/// Read an MP4 video track's `colr` (`nclx`) box inside `moov -> trak -> mdia -> minf -> stbl -> stsd -> avc1`
/// and return the declared YCbCr matrix colorimetry if specified.
pub fn read_mp4_colr_colorimetry(mp4: &[u8]) -> Option<Colorimetry> {
    let moov = find_child_boxes(mp4, 0, mp4.len())
        .into_iter()
        .find(|b| &b.kind == b"moov")?;

    for trak in find_child_boxes(mp4, moov.start + moov.header_len, moov.end) {
        if &trak.kind != b"trak" {
            continue;
        }
        let Some(mdia) = find_child_boxes(mp4, trak.start + trak.header_len, trak.end)
            .into_iter()
            .find(|b| &b.kind == b"mdia")
        else {
            continue;
        };
        let Some(minf) = find_child_boxes(mp4, mdia.start + mdia.header_len, mdia.end)
            .into_iter()
            .find(|b| &b.kind == b"minf")
        else {
            continue;
        };
        let Some(stbl) = find_child_boxes(mp4, minf.start + minf.header_len, minf.end)
            .into_iter()
            .find(|b| &b.kind == b"stbl")
        else {
            continue;
        };
        let Some(stsd) = find_child_boxes(mp4, stbl.start + stbl.header_len, stbl.end)
            .into_iter()
            .find(|b| &b.kind == b"stsd")
        else {
            continue;
        };

        let stsd_entries_start = stsd.start + stsd.header_len + 8;
        if stsd_entries_start >= stsd.end {
            continue;
        }
        let Some(avc1) = find_child_boxes(mp4, stsd_entries_start, stsd.end)
            .into_iter()
            .find(|b| &b.kind == b"avc1" || &b.kind == b"avc3")
        else {
            continue;
        };

        let avc1_children_start = avc1.start + avc1.header_len + 78;
        if avc1_children_start > avc1.end {
            continue;
        }
        for child in find_child_boxes(mp4, avc1_children_start, avc1.end) {
            if &child.kind != b"colr" {
                continue;
            }
            let body_start = child.start + child.header_len;
            // `nclx` payload: 4-byte type + u16 primaries + u16 transfer + u16 matrix (+ u8 full_range).
            if body_start + 10 <= child.end && &mp4[body_start..body_start + 4] == b"nclx" {
                let matrix = u16::from_be_bytes([mp4[body_start + 8], mp4[body_start + 9]]);
                return Colorimetry::from_matrix_coefficients(matrix);
            }
        }
    }

    None
}

/// Inject an explicit 19-byte `colr` (`nclx`) box inside `moov -> trak -> mdia -> minf -> stbl -> stsd -> avc1`,
/// updating every ancestor box's size field and shifting `stco`/`co64` chunk offsets pointing past `moov`.
pub fn inject_bt709_colr_box(mut mp4: Vec<u8>, colorimetry: Colorimetry) -> Result<Vec<u8>> {
    let top_boxes = find_child_boxes(&mp4, 0, mp4.len());
    let Some(moov) = top_boxes.iter().copied().find(|b| &b.kind == b"moov") else {
        return Err(MediaError::Mp4Mux(
            "muxed MP4 missing top-level moov box".to_string(),
        ));
    };
    let mdat_pos = top_boxes
        .iter()
        .find(|b| &b.kind == b"mdat")
        .map(|b| b.start);

    // Find the video `avc1` box and its ancestor size offsets inside `moov`.
    let mut target: Option<(usize, Vec<usize>, BoxSpan)> = None;
    for trak in find_child_boxes(&mp4, moov.start + moov.header_len, moov.end) {
        if &trak.kind != b"trak" {
            continue;
        }
        let Some(mdia) = find_child_boxes(&mp4, trak.start + trak.header_len, trak.end)
            .into_iter()
            .find(|b| &b.kind == b"mdia")
        else {
            continue;
        };
        let Some(minf) = find_child_boxes(&mp4, mdia.start + mdia.header_len, mdia.end)
            .into_iter()
            .find(|b| &b.kind == b"minf")
        else {
            continue;
        };
        let Some(stbl) = find_child_boxes(&mp4, minf.start + minf.header_len, minf.end)
            .into_iter()
            .find(|b| &b.kind == b"stbl")
        else {
            continue;
        };
        let Some(stsd) = find_child_boxes(&mp4, stbl.start + stbl.header_len, stbl.end)
            .into_iter()
            .find(|b| &b.kind == b"stsd")
        else {
            continue;
        };

        // `stsd` is a FullBox: 8-byte header + 4-byte version/flags + 4-byte entry_count.
        let stsd_entries_start = stsd.start + stsd.header_len + 8;
        if stsd_entries_start >= stsd.end {
            continue;
        }
        if let Some(avc1) = find_child_boxes(&mp4, stsd_entries_start, stsd.end)
            .into_iter()
            .find(|b| &b.kind == b"avc1")
        {
            // VisualSampleEntry fixed fields are 78 bytes after the 8-byte box header (total 86).
            let avc1_children_start = avc1.start + avc1.header_len + 78;
            if avc1_children_start <= avc1.end {
                let already_has_colr = find_child_boxes(&mp4, avc1_children_start, avc1.end)
                    .into_iter()
                    .any(|b| &b.kind == b"colr");
                if already_has_colr {
                    return Ok(mp4);
                }
                target = Some((
                    avc1.end,
                    vec![
                        moov.start, trak.start, mdia.start, minf.start, stbl.start, stsd.start,
                        avc1.start,
                    ],
                    stbl,
                ));
                break;
            }
        }
    }

    let Some((insert_pos, ancestor_starts, _)) = target else {
        return Err(MediaError::Mp4Mux(
            "could not locate avc1 sample entry in moov to inject BT.709 colr box".to_string(),
        ));
    };

    let colr = build_colr_nclx_box(colorimetry);
    let delta = colr.len() as u32;

    // 1. Update every ancestor's 32-bit box size field (all ancestors precede `insert_pos`).
    for start in ancestor_starts {
        let old_size = read_u32_be(&mp4, start);
        write_u32_be(&mut mp4, start, old_size + delta);
    }

    // 2. Splice the 19-byte `colr` box right at the end of `avc1`.
    mp4.splice(insert_pos..insert_pos, colr);

    // 3. If `moov` precedes `mdat` (fast-start), shift all `stco`/`co64` chunk offsets >= `insert_pos`.
    if mdat_pos.is_some_and(|mdat| mdat >= moov.end) {
        let new_moov_end = moov.end + (delta as usize);
        patch_chunk_offsets_in_moov(
            &mut mp4,
            moov.start + moov.header_len,
            new_moov_end,
            insert_pos as u64,
            u64::from(delta),
        );
    }

    Ok(mp4)
}

fn patch_chunk_offsets_in_moov(
    mp4: &mut [u8],
    start: usize,
    end: usize,
    threshold: u64,
    delta: u64,
) {
    let children = find_child_boxes(mp4, start, end);
    for b in children {
        match &b.kind {
            b"trak" | b"mdia" | b"minf" | b"stbl" => {
                patch_chunk_offsets_in_moov(mp4, b.start + b.header_len, b.end, threshold, delta);
            }
            b"stco" => {
                // FullBox: 8-byte header + 4-byte version/flags + 4-byte entry_count + N * u32.
                let count_off = b.start + b.header_len + 4;
                if count_off + 4 <= b.end {
                    let count = read_u32_be(mp4, count_off) as usize;
                    let entries_start = count_off + 4;
                    for i in 0..count {
                        let off = entries_start + i * 4;
                        if off + 4 > b.end {
                            break;
                        }
                        let val = u64::from(read_u32_be(mp4, off));
                        if val >= threshold {
                            write_u32_be(mp4, off, (val + delta) as u32);
                        }
                    }
                }
            }
            b"co64" => {
                let count_off = b.start + b.header_len + 4;
                if count_off + 4 <= b.end {
                    let count = read_u32_be(mp4, count_off) as usize;
                    let entries_start = count_off + 4;
                    for i in 0..count {
                        let off = entries_start + i * 8;
                        if off + 8 > b.end {
                            break;
                        }
                        let val = u64::from_be_bytes([
                            mp4[off],
                            mp4[off + 1],
                            mp4[off + 2],
                            mp4[off + 3],
                            mp4[off + 4],
                            mp4[off + 5],
                            mp4[off + 6],
                            mp4[off + 7],
                        ]);
                        if val >= threshold {
                            mp4[off..off + 8].copy_from_slice(&(val + delta).to_be_bytes());
                        }
                    }
                }
            }
            _ => {}
        }
    }
}
