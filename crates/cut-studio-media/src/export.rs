use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use cut_studio_core::{
    Composition, FPS, Media, OverlayScene, StillFile, build_overlay_scene, webvtt,
};

use crate::codec::{EncodeMode, EncoderBackend, EncoderConfig, create_encoder};
use crate::color::{Colorimetry, RgbaImage, composite_premul_over_opaque, parse_hex_rgb};
use crate::error::{MediaError, Result};
use crate::mp4::{FastStartMp4Writer, Mp4FrameStream, Mp4Source};
use crate::raster::{OverlayRasterizer, load_png_rgba, rasterize_svg_rgba};
use crate::scale::FrameScaler;

/// Options controlling native composition export.
#[derive(Debug, Clone, Default)]
pub struct ExportOptions {
    pub backend: EncoderBackend,
    /// Optional path to write the WebVTT caption sidecar atomically alongside the MP4.
    pub vtt_output: Option<PathBuf>,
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
    Still(RgbaImage),
    Video {
        source: Box<Mp4Source>,
        frame_count: u64,
    },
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
                let img = match still.file {
                    StillFile::Png => load_png_rgba(path)?,
                    StillFile::Svg => {
                        let svg_bytes = fs::read(path)?;
                        rasterize_svg_rgba(&svg_bytes, still.width, still.height)?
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
                VerifiedTakeMedia::Still(img)
            }
        };

        verified_media.insert(take_key.clone(), entry);
    }

    // Open one streaming decoder cursor per video take (lazily advances frame by frame).
    let mut video_streams: BTreeMap<String, (Mp4FrameStream<'_>, u64)> = BTreeMap::new();
    for (take_key, media) in &verified_media {
        if let VerifiedTakeMedia::Video {
            source,
            frame_count,
        } = media
        {
            video_streams.insert(take_key.clone(), (source.stream()?, *frame_count));
        }
    }

    // 2. Initialize encoder, fast-start muxer, SIMD Lanczos3 scaler, and native overlay rasterizer.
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
    let mut scaler = FrameScaler::new();
    let mut rasterizer = OverlayRasterizer::new();

    let mut cached_scene: Option<OverlayScene> = None;
    let mut cached_overlay_data: Vec<u8> = Vec::new();
    let mut overlay_renders = 0u64;

    let mut canvas = RgbaImage::solid(out_spec.width, out_spec.height, [0, 0, 0, 255])?;

    // 3. Render, composite, and encode every output frame in exact 30 fps tick order.
    for frame_idx in 0..out_spec.frame_count {
        let state = composition.frame_at_index(frame_idx)?;
        let scene = build_overlay_scene(&state);

        if cached_scene.as_ref() != Some(&scene) {
            let pixmap = rasterizer.rasterize(&scene, scale)?;
            cached_overlay_data.clear();
            cached_overlay_data.extend_from_slice(pixmap.data());
            cached_scene = Some(scene.clone());
            overlay_renders += 1;
        }

        if state.chapter.is_some() {
            // Opening card frames have no viewport cutout: fill canvas with paper and composite overlay.
            let paper = parse_hex_rgb(&scene.palette.paper)?;
            for px in canvas.data.as_chunks_mut::<4>().0 {
                px[0] = paper[0];
                px[1] = paper[1];
                px[2] = paper[2];
                px[3] = 255;
            }
            composite_premul_over_opaque(&mut canvas.data, &cached_overlay_data)?;
        } else {
            let source_frame: &RgbaImage = if let Some((stream, frame_count)) =
                video_streams.get_mut(&state.take)
            {
                let raw = ((state.source_ms * f64::from(FPS)) / 1000.0 + 1e-8).floor() as usize;
                let max_idx = (*frame_count as usize).saturating_sub(1);
                let clamped = raw.min(max_idx);
                stream.frame_at(clamped)?
            } else if let Some(VerifiedTakeMedia::Still(img)) = verified_media.get(&state.take) {
                img
            } else {
                return Err(MediaError::MissingMediaFile {
                    take: state.take,
                    path: PathBuf::from("<unloaded>"),
                });
            };

            scaler.composite_viewport(
                source_frame,
                state.crop,
                state.viewport,
                scale,
                &mut canvas,
            )?;
            composite_premul_over_opaque(&mut canvas.data, &cached_overlay_data)?;
        }

        let packets = encoder.encode_rgba(&canvas.data, frame_idx)?;
        muxer.push_packets(packets);
    }

    let tail = encoder.finish()?;
    muxer.push_packets(tail);

    let backend_name = encoder.backend_name();
    let bytes_written = muxer.write_to_path(&output_mp4)?;

    if let Some(vtt_path) = &options.vtt_output {
        write_file_atomic(vtt_path, webvtt(composition).as_bytes())?;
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

fn write_file_atomic(path: &Path, content: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }
    let tmp_name = format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("sidecar"),
        std::process::id()
    );
    let tmp_path = path.with_file_name(tmp_name);
    fs::write(&tmp_path, content)?;
    fs::rename(&tmp_path, path)?;
    Ok(())
}
