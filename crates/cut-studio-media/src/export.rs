use std::collections::{BTreeMap, VecDeque};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use cut_studio_core::{
    Composition, FPS, Media, OverlayScene, Rect, StillFile, build_overlay_scene, webvtt,
};

use crate::codec::{
    DecodedPicture, EncodeMode, EncoderBackend, EncoderConfig, H264Encoder, create_encoder,
};
use crate::color::{Colorimetry, CompiledOverlay, RgbaImage, parse_hex_rgb};
use crate::error::{MediaError, Result};
use crate::mp4::{FastStartMp4Writer, Mp4FrameStream, Mp4Source};
use crate::raster::{OverlayRasterizer, load_png_rgba, rasterize_svg_rgba};
use crate::scale::FrameScaler;

/// Progress snapshot reported during [`export_composition`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExportProgress {
    pub frames_done: u64,
    pub total_frames: u64,
    pub elapsed: Duration,
}

pub type ExportProgressCallback = Arc<dyn Fn(ExportProgress) + Send + Sync>;

/// Options controlling native composition export.
#[derive(Clone, Default)]
pub struct ExportOptions {
    pub backend: EncoderBackend,
    /// Optional path to write the WebVTT caption sidecar atomically alongside the MP4.
    pub vtt_output: Option<PathBuf>,
    /// Optional maximum worker threads for parallel frame scaling and compositing.
    /// Defaults to `std::thread::available_parallelism().clamp(1, 4)`.
    pub workers: Option<usize>,
    /// Optional progress callback invoked periodically as frames finish encoding.
    pub on_progress: Option<ExportProgressCallback>,
}

impl fmt::Debug for ExportOptions {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ExportOptions")
            .field("backend", &self.backend)
            .field("vtt_output", &self.vtt_output)
            .field("workers", &self.workers)
            .field("on_progress", &self.on_progress.is_some())
            .finish()
    }
}

/// Summary returned by `export_composition`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExportResult {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub frame_count: u64,
    pub bytes_written: usize,
    pub encoder_backend: &'static str,
    pub overlay_renders: u64,
}

enum VerifiedTakeMedia {
    Still {
        picture: Arc<DecodedPicture>,
        opaque: bool,
    },
    Video {
        source: Box<Mp4Source>,
        frame_count: u64,
    },
}

#[derive(Clone, PartialEq, Eq)]
enum FrameRenderKey {
    Chapter {
        overlay_id: u64,
        paper: [u8; 3],
    },
    Viewport {
        overlay_id: u64,
        take: String,
        source_frame: usize,
        crop: [u64; 4],
        viewport: [u64; 4],
    },
}

fn rect_bits(r: Rect) -> [u64; 4] {
    [
        r.x.to_bits(),
        r.y.to_bits(),
        r.width.to_bits(),
        r.height.to_bits(),
    ]
}

enum FrameJobKind {
    Chapter {
        paper: [u8; 3],
    },
    Viewport {
        source: Arc<DecodedPicture>,
        opaque: bool,
        crop: Rect,
        viewport: Rect,
    },
}

struct FrameJob {
    frame_idx: u64,
    kind: FrameJobKind,
    overlay: Arc<CompiledOverlay>,
}

enum RenderedFrame {
    Canvas(RgbaImage),
    ReusePrevious,
}

struct InFlightGate {
    limit: usize,
    state: Mutex<(usize, bool)>,
    cv: Condvar,
}

impl InFlightGate {
    fn new(limit: usize) -> Self {
        Self {
            limit: limit.max(1),
            state: Mutex::new((0, false)),
            cv: Condvar::new(),
        }
    }

    fn acquire(&self) -> bool {
        let mut guard = self.state.lock().unwrap();
        while guard.0 >= self.limit && !guard.1 {
            guard = self.cv.wait(guard).unwrap();
        }
        if guard.1 {
            return false;
        }
        guard.0 += 1;
        true
    }

    fn release(&self) {
        let mut guard = self.state.lock().unwrap();
        guard.0 = guard.0.saturating_sub(1);
        self.cv.notify_one();
    }

    fn cancel(&self) {
        let mut guard = self.state.lock().unwrap();
        guard.1 = true;
        self.cv.notify_all();
    }
}

struct Queue<T> {
    state: Mutex<(VecDeque<T>, bool)>,
    cv: Condvar,
}

impl<T> Queue<T> {
    fn new() -> Self {
        Self {
            state: Mutex::new((VecDeque::new(), false)),
            cv: Condvar::new(),
        }
    }

    fn push(&self, item: T) {
        let mut guard = self.state.lock().unwrap();
        if !guard.1 {
            guard.0.push_back(item);
            self.cv.notify_one();
        }
    }

    fn pop(&self) -> Option<T> {
        let mut guard = self.state.lock().unwrap();
        loop {
            if let Some(item) = guard.0.pop_front() {
                return Some(item);
            }
            if guard.1 {
                return None;
            }
            guard = self.cv.wait(guard).unwrap();
        }
    }

    fn close(&self) {
        let mut guard = self.state.lock().unwrap();
        guard.1 = true;
        self.cv.notify_all();
    }
}

fn fill_solid_rgb(canvas: &mut RgbaImage, rgb: [u8; 3]) {
    let pixel = [rgb[0], rgb[1], rgb[2], 255];
    for px in canvas.data.as_chunks_mut::<4>().0 {
        *px = pixel;
    }
}

fn render_job_into_canvas(
    job: &FrameJob,
    scale: u32,
    scaler: &mut FrameScaler,
    decode_scratch: &mut RgbaImage,
    canvas: &mut RgbaImage,
) -> Result<()> {
    match &job.kind {
        FrameJobKind::Chapter { paper } => {
            fill_solid_rgb(canvas, *paper);
            job.overlay.composite_over_opaque(&mut canvas.data)?;
        }
        FrameJobKind::Viewport {
            source,
            opaque,
            crop,
            viewport,
        } => {
            let src_rgba: &RgbaImage = match source.as_ref() {
                DecodedPicture::Rgba(img) => img,
                DecodedPicture::Nv12(nv12) => {
                    nv12.convert_into(decode_scratch)?;
                    decode_scratch
                }
            };
            if *opaque {
                scaler.composite_viewport_opaque(src_rgba, *crop, *viewport, scale, canvas)?;
            } else {
                scaler.composite_viewport(src_rgba, *crop, *viewport, scale, canvas)?;
            }
            job.overlay.composite_over_opaque(&mut canvas.data)?;
        }
    }
    Ok(())
}

fn default_worker_count(requested: Option<usize>) -> usize {
    if let Some(n) = requested {
        return n.max(1);
    }
    thread::available_parallelism()
        .map(|n| n.get().clamp(1, 4))
        .unwrap_or(1)
}

fn maybe_report_progress(
    cb: Option<&ExportProgressCallback>,
    frames_done: u64,
    total_frames: u64,
    started_at: Instant,
    last_report: &mut Instant,
) {
    let Some(cb) = cb else {
        return;
    };
    let now = Instant::now();
    if frames_done == total_frames
        || frames_done == 1
        || now.duration_since(*last_report) >= Duration::from_millis(120)
    {
        *last_report = now;
        cb(ExportProgress {
            frames_done,
            total_frames,
            elapsed: now.duration_since(started_at),
        });
    }
}

/// Export a `cut_studio_core::Composition` to a fast-start BT.709 H.264 MP4 (and optional
/// WebVTT sidecar) using only built-in Rust media components — zero `ffmpeg` and zero Chromium.
///
/// `media_paths` maps each take key (e.g. `"studio@example"`) to the on-disk path of its media
/// file (`capture.mp4`, `capture.png`, or `capture.svg`).
pub fn export_composition(
    composition: &Composition,
    media_paths: &BTreeMap<String, PathBuf>,
    output_mp4: impl AsRef<Path>,
    options: &ExportOptions,
) -> Result<ExportResult> {
    let out_spec = composition.output;
    let scale = out_spec.device_scale_factor.as_u32();
    let started_at = Instant::now();

    // 1. Verify and index every take referenced by the composition (keeping video takes streaming
    //    so long Retina exports stay O(1) in RAM rather than holding every decoded frame).
    let mut verified_media: BTreeMap<String, VerifiedTakeMedia> = BTreeMap::new();
    for resolved in &composition.clips {
        let take_key = &resolved.clip.take;
        if verified_media.contains_key(take_key) {
            continue;
        }
        let path = media_paths
            .get(take_key)
            .ok_or_else(|| MediaError::MissingMediaFile {
                take: take_key.clone(),
                path: PathBuf::from("<unmapped>"),
            })?;
        if !path.exists() {
            return Err(MediaError::MissingMediaFile {
                take: take_key.clone(),
                path: path.clone(),
            });
        }

        let entry = match &resolved.take.media {
            Media::Video(video) => {
                let mp4 = Mp4Source::open(path)?;
                mp4.verify_against(path, video)?;
                VerifiedTakeMedia::Video {
                    source: Box::new(mp4),
                    frame_count: video.frame_count,
                }
            }
            Media::Still(still) => {
                let (img, opaque) = match still.file {
                    StillFile::Png => {
                        let img = load_png_rgba(path)?;
                        let opaque = img.data.as_chunks::<4>().0.iter().all(|px| px[3] == 255);
                        (img, opaque)
                    }
                    StillFile::Svg => {
                        let svg_bytes = fs::read(path)?;
                        (
                            rasterize_svg_rgba(&svg_bytes, still.width, still.height)?,
                            true,
                        )
                    }
                };
                if img.width != still.width || img.height != still.height {
                    return Err(MediaError::SourceVerification {
                        path: path.clone(),
                        reason: format!(
                            "still dimensions {}x{} do not match take.json {}x{}",
                            img.width, img.height, still.width, still.height
                        ),
                    });
                }
                VerifiedTakeMedia::Still {
                    picture: Arc::new(DecodedPicture::Rgba(img)),
                    opaque,
                }
            }
        };

        verified_media.insert(take_key.clone(), entry);
    }

    // 2. Initialize encoder and fast-start muxer on the caller's thread (preserving COM / platform
    //    encoder thread affinity on Windows and macOS).
    let enc_cfg = EncoderConfig::new(out_spec.width, out_spec.height, out_spec.fps)
        .with_mode(EncodeMode::OfflineExport)
        .with_backend(options.backend);
    let mut encoder = create_encoder(enc_cfg)?;
    let mut muxer = FastStartMp4Writer::new(
        out_spec.width,
        out_spec.height,
        out_spec.fps,
        Colorimetry::Bt709,
    );

    let workers = default_worker_count(options.workers);
    let overlay_renders = if workers > 1 && out_spec.frame_count >= 16 {
        export_frames_pipelined(
            composition,
            &verified_media,
            &mut *encoder,
            &mut muxer,
            scale,
            workers,
            options.on_progress.as_ref(),
            started_at,
        )?
    } else {
        export_frames_sequential(
            composition,
            &verified_media,
            &mut *encoder,
            &mut muxer,
            scale,
            options.on_progress.as_ref(),
            started_at,
        )?
    };

    let tail = encoder.finish()?;
    muxer.push_packets(tail);

    let backend_name = encoder.backend_name();
    let bytes_written = muxer.write_to_path(&output_mp4)?;

    if let Some(vtt_path) = &options.vtt_output {
        crate::atomic::write_file_atomic(vtt_path, webvtt(composition).as_bytes())?;
    }

    Ok(ExportResult {
        width: out_spec.width,
        height: out_spec.height,
        fps: out_spec.fps,
        frame_count: out_spec.frame_count,
        bytes_written,
        encoder_backend: backend_name,
        overlay_renders,
    })
}

struct ActiveVideoStream<'a> {
    take_key: String,
    stream: Mp4FrameStream<'a>,
    frame_count: u64,
}

impl<'a> ActiveVideoStream<'a> {
    fn picture_for(
        slot: &mut Option<Self>,
        verified_media: &'a BTreeMap<String, VerifiedTakeMedia>,
        take_key: &str,
        source_ms: f64,
    ) -> Result<(usize, Arc<DecodedPicture>, bool)> {
        let Some(media) = verified_media.get(take_key) else {
            return Err(MediaError::MissingMediaFile {
                take: take_key.to_string(),
                path: PathBuf::from("<unloaded>"),
            });
        };

        match media {
            VerifiedTakeMedia::Still { picture, opaque } => {
                Ok((0usize, Arc::clone(picture), *opaque))
            }
            VerifiedTakeMedia::Video {
                source,
                frame_count,
            } => {
                let raw = ((source_ms * f64::from(FPS)) / 1000.0 + 1e-8).floor() as usize;
                let max_idx = (*frame_count as usize).saturating_sub(1);
                let clamped = raw.min(max_idx);

                let needs_open = slot
                    .as_ref()
                    .is_none_or(|active| active.take_key != take_key);
                if needs_open {
                    // Drop any previous clip's hardware decoder before opening the next one so
                    // multi-clip cuts never exhaust VideoToolbox / MediaFoundation sessions.
                    *slot = None;
                    *slot = Some(ActiveVideoStream {
                        take_key: take_key.to_string(),
                        stream: source.stream()?,
                        frame_count: *frame_count,
                    });
                }

                let active = slot.as_mut().unwrap();
                let clamped = clamped.min((active.frame_count as usize).saturating_sub(1));
                Ok((clamped, active.stream.picture_at_arc(clamped)?, true))
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn export_frames_sequential(
    composition: &Composition,
    verified_media: &BTreeMap<String, VerifiedTakeMedia>,
    encoder: &mut dyn H264Encoder,
    muxer: &mut FastStartMp4Writer,
    scale: u32,
    on_progress: Option<&ExportProgressCallback>,
    started_at: Instant,
) -> Result<u64> {
    let out_spec = composition.output;
    let mut active_stream: Option<ActiveVideoStream<'_>> = None;
    let mut scaler = FrameScaler::new();
    let mut rasterizer = OverlayRasterizer::new();

    let mut cached_scene: Option<OverlayScene> = None;
    let mut cached_overlay: Option<Arc<CompiledOverlay>> = None;
    let mut overlay_renders = 0u64;
    let mut last_key: Option<FrameRenderKey> = None;
    let mut last_report = started_at;

    let mut canvas = RgbaImage::solid(out_spec.width, out_spec.height, [0, 0, 0, 255])?;
    let mut decode_scratch = RgbaImage {
        width: 0,
        height: 0,
        data: Vec::new(),
    };

    for frame_idx in 0..out_spec.frame_count {
        let state = composition.frame_at_index(frame_idx)?;
        let scene = build_overlay_scene(&state);

        if cached_scene.as_ref() != Some(&scene) {
            let pixmap = rasterizer.rasterize(&scene, scale)?;
            cached_overlay = Some(Arc::new(CompiledOverlay::from_premul_rgba(
                pixmap.data().to_vec(),
            )?));
            cached_scene = Some(scene.clone());
            overlay_renders += 1;
        }
        let overlay = cached_overlay.as_ref().unwrap();

        let (key, job_kind) = if state.chapter.is_some() {
            let paper = parse_hex_rgb(&scene.palette.paper)?;
            (
                FrameRenderKey::Chapter {
                    overlay_id: overlay_renders,
                    paper,
                },
                FrameJobKind::Chapter { paper },
            )
        } else {
            let (source_idx, source_arc, opaque) = ActiveVideoStream::picture_for(
                &mut active_stream,
                verified_media,
                &state.take,
                state.source_ms,
            )?;

            (
                FrameRenderKey::Viewport {
                    overlay_id: overlay_renders,
                    take: state.take,
                    source_frame: source_idx,
                    crop: rect_bits(state.crop),
                    viewport: rect_bits(state.viewport),
                },
                FrameJobKind::Viewport {
                    source: source_arc,
                    opaque,
                    crop: state.crop,
                    viewport: state.viewport,
                },
            )
        };

        if last_key.as_ref() != Some(&key) {
            let job = FrameJob {
                frame_idx,
                kind: job_kind,
                overlay: Arc::clone(overlay),
            };
            render_job_into_canvas(&job, scale, &mut scaler, &mut decode_scratch, &mut canvas)?;
            last_key = Some(key);
        }

        let packets = encoder.encode_rgba(&canvas.data, frame_idx)?;
        muxer.push_packets(packets);
        maybe_report_progress(
            on_progress,
            frame_idx + 1,
            out_spec.frame_count,
            started_at,
            &mut last_report,
        );
    }

    Ok(overlay_renders)
}

#[allow(clippy::too_many_arguments)]
fn export_frames_pipelined(
    composition: &Composition,
    verified_media: &BTreeMap<String, VerifiedTakeMedia>,
    encoder: &mut dyn H264Encoder,
    muxer: &mut FastStartMp4Writer,
    scale: u32,
    workers: usize,
    on_progress: Option<&ExportProgressCallback>,
    started_at: Instant,
) -> Result<u64> {
    let out_spec = composition.output;
    let total_frames = out_spec.frame_count;
    // Cap total frames in flight (decoded + scaling + awaiting encode) to keep peak RAM bounded
    // while keeping all scaling workers and the hardware encoder saturated.
    let max_in_flight = (workers + 2).min(8);

    let gate = InFlightGate::new(max_in_flight);
    let jobs: Queue<FrameJob> = Queue::new();
    let results: Queue<(u64, RenderedFrame)> = Queue::new();
    let canvas_pool: Mutex<Vec<RgbaImage>> = Mutex::new(Vec::with_capacity(max_in_flight + 1));
    let cancel = AtomicBool::new(false);
    let first_error: Mutex<Option<MediaError>> = Mutex::new(None);
    let overlay_renders_out: Mutex<u64> = Mutex::new(0);

    let record_error = |err: MediaError| {
        let mut guard = first_error.lock().unwrap();
        if guard.is_none() {
            *guard = Some(err);
        }
        cancel.store(true, Ordering::Release);
        gate.cancel();
        jobs.close();
        results.close();
    };

    thread::scope(|scope| {
        // Stage A (Decoder + overlay cache thread): streams source frames in order and dispatches
        // scaling jobs (or ReusePrevious shortcuts for identical consecutive frames).
        let gate_ref = &gate;
        let jobs_ref = &jobs;
        let results_ref = &results;
        let cancel_ref = &cancel;
        let record_err_ref = &record_error;
        let overlay_renders_ref = &overlay_renders_out;

        scope.spawn(move || {
            let run = || -> Result<u64> {
                let mut active_stream: Option<ActiveVideoStream<'_>> = None;
                let mut rasterizer = OverlayRasterizer::new();
                let mut cached_scene: Option<OverlayScene> = None;
                let mut cached_overlay: Option<Arc<CompiledOverlay>> = None;
                let mut overlay_renders = 0u64;
                let mut last_key: Option<FrameRenderKey> = None;

                for frame_idx in 0..total_frames {
                    if cancel_ref.load(Ordering::Acquire) || !gate_ref.acquire() {
                        break;
                    }

                    let state = composition.frame_at_index(frame_idx)?;
                    let scene = build_overlay_scene(&state);

                    if cached_scene.as_ref() != Some(&scene) {
                        let pixmap = rasterizer.rasterize(&scene, scale)?;
                        cached_overlay = Some(Arc::new(CompiledOverlay::from_premul_rgba(
                            pixmap.data().to_vec(),
                        )?));
                        cached_scene = Some(scene.clone());
                        overlay_renders += 1;
                    }
                    let overlay = Arc::clone(cached_overlay.as_ref().unwrap());

                    if state.chapter.is_some() {
                        let paper = parse_hex_rgb(&scene.palette.paper)?;
                        let key = FrameRenderKey::Chapter {
                            overlay_id: overlay_renders,
                            paper,
                        };
                        if last_key.as_ref() == Some(&key) {
                            results_ref.push((frame_idx, RenderedFrame::ReusePrevious));
                        } else {
                            last_key = Some(key);
                            jobs_ref.push(FrameJob {
                                frame_idx,
                                kind: FrameJobKind::Chapter { paper },
                                overlay,
                            });
                        }
                    } else {
                        let (source_idx, source_arc, opaque) = ActiveVideoStream::picture_for(
                            &mut active_stream,
                            verified_media,
                            &state.take,
                            state.source_ms,
                        )?;

                        let key = FrameRenderKey::Viewport {
                            overlay_id: overlay_renders,
                            take: state.take,
                            source_frame: source_idx,
                            crop: rect_bits(state.crop),
                            viewport: rect_bits(state.viewport),
                        };
                        if last_key.as_ref() == Some(&key) {
                            results_ref.push((frame_idx, RenderedFrame::ReusePrevious));
                        } else {
                            last_key = Some(key);
                            jobs_ref.push(FrameJob {
                                frame_idx,
                                kind: FrameJobKind::Viewport {
                                    source: source_arc,
                                    opaque,
                                    crop: state.crop,
                                    viewport: state.viewport,
                                },
                                overlay,
                            });
                        }
                    }
                }

                Ok(overlay_renders)
            };

            match run() {
                Ok(renders) => {
                    *overlay_renders_ref.lock().unwrap() = renders;
                }
                Err(err) => record_err_ref(err),
            }
            jobs_ref.close();
        });

        // Stage B (N parallel scaling + overlay compositing workers): each worker owns a reusable
        // `FrameScaler` and recycles canvases from `canvas_pool`.
        for _ in 0..workers {
            let jobs_ref = &jobs;
            let results_ref = &results;
            let pool_ref = &canvas_pool;
            let cancel_ref = &cancel;
            let record_err_ref = &record_error;

            scope.spawn(move || {
                let mut scaler = FrameScaler::new();
                let mut decode_scratch = RgbaImage {
                    width: 0,
                    height: 0,
                    data: Vec::new(),
                };
                while let Some(job) = jobs_ref.pop() {
                    if cancel_ref.load(Ordering::Acquire) {
                        break;
                    }

                    let canvas_res = {
                        let recycled = pool_ref.lock().unwrap().pop();
                        match recycled {
                            Some(buf) => Ok(buf),
                            None => {
                                RgbaImage::solid(out_spec.width, out_spec.height, [0, 0, 0, 255])
                            }
                        }
                    };
                    let mut canvas = match canvas_res {
                        Ok(c) => c,
                        Err(err) => {
                            record_err_ref(err);
                            break;
                        }
                    };

                    if let Err(err) = render_job_into_canvas(
                        &job,
                        scale,
                        &mut scaler,
                        &mut decode_scratch,
                        &mut canvas,
                    ) {
                        record_err_ref(err);
                        break;
                    }

                    results_ref.push((job.frame_idx, RenderedFrame::Canvas(canvas)));
                }
            });
        }

        // Stage C (Caller thread = ordered H.264 encoder + muxer + progress): drains completed
        // frames in strict `0..total_frames` presentation order.
        let mut pending: BTreeMap<u64, RenderedFrame> = BTreeMap::new();
        let mut next_encode_idx = 0u64;
        let mut last_canvas: Option<RgbaImage> = None;
        let mut last_report = started_at;

        while next_encode_idx < total_frames {
            while let Some(item) = pending.remove(&next_encode_idx) {
                let encode_res = match item {
                    RenderedFrame::Canvas(canvas) => {
                        let res = encoder.encode_rgba(&canvas.data, next_encode_idx);
                        if let Some(prev) = last_canvas.replace(canvas) {
                            canvas_pool.lock().unwrap().push(prev);
                        }
                        res
                    }
                    RenderedFrame::ReusePrevious => {
                        if let Some(prev) = last_canvas.as_ref() {
                            encoder.encode_rgba(&prev.data, next_encode_idx)
                        } else {
                            Err(MediaError::Codec(
                                "internal export error: ReusePrevious before first canvas"
                                    .to_string(),
                            ))
                        }
                    }
                };

                gate.release();

                match encode_res {
                    Ok(packets) => {
                        muxer.push_packets(packets);
                        next_encode_idx += 1;
                        maybe_report_progress(
                            on_progress,
                            next_encode_idx,
                            total_frames,
                            started_at,
                            &mut last_report,
                        );
                    }
                    Err(err) => {
                        record_error(err);
                        return;
                    }
                }
            }

            if next_encode_idx >= total_frames || cancel.load(Ordering::Acquire) {
                break;
            }

            match results.pop() {
                Some((idx, rendered)) => {
                    pending.insert(idx, rendered);
                }
                None => {
                    break;
                }
            }
        }

        // Ensure all background threads wake and exit before `thread::scope` joins them.
        gate.cancel();
        jobs.close();
        results.close();
    });

    if let Some(err) = first_error.into_inner().unwrap() {
        return Err(err);
    }

    Ok(*overlay_renders_out.lock().unwrap())
}
