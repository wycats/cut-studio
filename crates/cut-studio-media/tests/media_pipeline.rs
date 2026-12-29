use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use cut_studio_core::{
    AnchorSpan, CaptionSpan, ChapterCard, Clip, CompressionSpan, CutManifest, FPS, Media,
    MediaScale, PaletteId, Rect, Take, Takes, TargetValue, VideoMedia, build_overlay_scene,
    compose, initial_clip, parse_take_files,
};
use cut_studio_media::codec::openh264_codec::OpenH264Decoder;
use cut_studio_media::{
    Colorimetry, EncoderBackend, ExportOptions, IngestConfig, IngestSession, Mp4Source,
    OverlayRasterizer, RgbaImage, decode_png_rgba, export_composition, pad_even_rgba,
    rasterize_svg_rgba, rgba_to_yuv420p_bt709, yuv420p_bt709_to_rgba,
};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "cut-studio-media-test-{name}-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn encode_rgba_to_png(img: &RgbaImage) -> Vec<u8> {
    let mut buf = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut buf, img.width, img.height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(&img.data).unwrap();
    }
    buf
}

fn has_tool(name: &str) -> bool {
    Command::new(name)
        .arg("-version")
        .output()
        .is_ok_and(|out| out.status.success())
}

fn top_level_box_order(mp4_bytes: &[u8]) -> Vec<[u8; 4]> {
    let mut boxes = Vec::new();
    let mut offset = 0usize;
    while offset + 8 <= mp4_bytes.len() {
        let size32 = u32::from_be_bytes([
            mp4_bytes[offset],
            mp4_bytes[offset + 1],
            mp4_bytes[offset + 2],
            mp4_bytes[offset + 3],
        ]) as usize;
        let kind = [
            mp4_bytes[offset + 4],
            mp4_bytes[offset + 5],
            mp4_bytes[offset + 6],
            mp4_bytes[offset + 7],
        ];
        boxes.push(kind);
        if size32 == 1 && offset + 16 <= mp4_bytes.len() {
            let size64 = u64::from_be_bytes([
                mp4_bytes[offset + 8],
                mp4_bytes[offset + 9],
                mp4_bytes[offset + 10],
                mp4_bytes[offset + 11],
                mp4_bytes[offset + 12],
                mp4_bytes[offset + 13],
                mp4_bytes[offset + 14],
                mp4_bytes[offset + 15],
            ]) as usize;
            if size64 < 16 {
                break;
            }
            offset += size64;
        } else if size32 < 8 {
            break;
        } else {
            offset += size32;
        }
    }
    boxes
}

fn assert_fast_start_order(mp4_bytes: &[u8]) {
    let kinds = top_level_box_order(mp4_bytes);
    let ftyp_idx = kinds
        .iter()
        .position(|k| k == b"ftyp")
        .expect("MP4 must contain ftyp");
    let moov_idx = kinds
        .iter()
        .position(|k| k == b"moov")
        .expect("MP4 must contain moov");
    let mdat_idx = kinds
        .iter()
        .position(|k| k == b"mdat")
        .expect("MP4 must contain mdat");
    assert!(
        ftyp_idx < moov_idx && moov_idx < mdat_idx,
        "expected fast-start order ftyp < moov < mdat, got {:?}",
        kinds
            .iter()
            .map(|k| String::from_utf8_lossy(k).into_owned())
            .collect::<Vec<_>>()
    );
}

fn ffprobe_video_stream(path: &Path) -> serde_json::Value {
    let output = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,avg_frame_rate,nb_frames,pix_fmt,color_primaries,color_transfer,color_space,color_range",
            "-of",
            "json",
        ])
        .arg(path)
        .output()
        .expect("ffprobe invocation failed");
    assert!(
        output.status.success(),
        "ffprobe failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let json: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    json["streams"][0].clone()
}

fn load_sample_take() -> (Take, PathBuf) {
    let sample_dir = repo_root().join("sample/studio/example");
    let manifest: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(sample_dir.join("take.json")).unwrap()).unwrap();
    let events: Vec<serde_json::Value> = fs::read_to_string(sample_dir.join("events.jsonl"))
        .unwrap()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let bounds: Vec<serde_json::Value> = fs::read_to_string(sample_dir.join("bounds.jsonl"))
        .unwrap()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let code: Option<serde_json::Value> = fs::read_to_string(sample_dir.join("code.json"))
        .ok()
        .map(|s| serde_json::from_str(&s).unwrap());
    let take = parse_take_files(
        manifest,
        events,
        bounds,
        code,
        Some("2026-01-01T00:00:00.000Z"),
    )
    .unwrap();
    (take, sample_dir.join("capture.svg"))
}

fn compute_psnr(a: &RgbaImage, b: &RgbaImage) -> f64 {
    assert_eq!(a.width, b.width);
    assert_eq!(a.height, b.height);
    let mut sum_sq = 0.0_f64;
    let count = (a.width as usize) * (a.height as usize) * 3;
    for (pa, pb) in a
        .data
        .as_chunks::<4>()
        .0
        .iter()
        .zip(b.data.as_chunks::<4>().0)
    {
        for c in 0..3 {
            let d = f64::from(pa[c]) - f64::from(pb[c]);
            sum_sq += d * d;
        }
    }
    let mse = sum_sq / (count as f64);
    if mse <= 1e-12 {
        return 100.0;
    }
    10.0 * ((255.0_f64 * 255.0_f64) / mse).log10()
}

fn make_test_frame(width: u32, height: u32, bg: [u8; 3], accent: [u8; 3], bar_x: u32) -> RgbaImage {
    let mut img = RgbaImage::solid(width, height, [bg[0], bg[1], bg[2], 255]).unwrap();
    let w = width as usize;
    // Draw a crisp UI panel + accent bar so compression & Lanczos3 scaling are meaningfully tested.
    for y in (height / 5)..(height * 4 / 5) {
        for x in (width / 8)..(width * 7 / 8) {
            let idx = (y as usize * w + x as usize) * 4;
            img.data[idx] = bg[0].saturating_add(18);
            img.data[idx + 1] = bg[1].saturating_add(20);
            img.data[idx + 2] = bg[2].saturating_add(24);
        }
    }
    let bx0 = bar_x.min(width.saturating_sub(40));
    let bx1 = (bx0 + 40).min(width);
    for y in (height / 3)..(height * 2 / 3) {
        for x in bx0..bx1 {
            let idx = (y as usize * w + x as usize) * 4;
            img.data[idx] = accent[0];
            img.data[idx + 1] = accent[1];
            img.data[idx + 2] = accent[2];
        }
    }
    img
}

#[test]
fn color_bt709_roundtrip_and_even_padding() {
    let swatches = [
        [0x10, 0x11, 0x14], // dark paper
        [0xfa, 0xfa, 0xfa], // dark ink
        [0x9c, 0xd6, 0xff], // dark accent
        [0x1b, 0x14, 0x2a], // preview paper
        [0xe1, 0xc2, 0xff], // preview accent
        [0x00, 0x59, 0xbc], // light accent
    ];

    for [r, g, b] in swatches {
        let img = RgbaImage::solid(8, 8, [r, g, b, 255]).unwrap();
        let yuv = rgba_to_yuv420p_bt709(&img.data, 8, 8).unwrap();
        let back = yuv420p_bt709_to_rgba(&yuv.y, &yuv.u, &yuv.v, 8, 4, 4, 8, 8).unwrap();
        for c in 0..3 {
            let orig = [r, g, b][c];
            let got = back.data[c];
            assert!(
                orig.abs_diff(got) <= 3,
                "BT.709 roundtrip channel {c} drifted too far for ({r},{g},{b}): got ({},{},{})",
                back.data[0],
                back.data[1],
                back.data[2]
            );
        }
    }

    let odd = RgbaImage::solid(5, 3, [40, 80, 120, 255]).unwrap();
    let padded = pad_even_rgba(&odd).unwrap();
    assert_eq!((padded.width, padded.height), (6, 4));
    // Replicated bottom-right pixel must match edge color.
    let last = &padded.data[padded.data.len() - 4..];
    assert_eq!(last, &[40, 80, 120, 255]);
}

#[test]
fn overlay_rasterizer_renders_opening_card_and_video_scene_at_1x_and_2x() {
    let (sample_take, _) = load_sample_take();
    let mut clip1 = initial_clip("studio@example", &sample_take, None).unwrap();
    clip1.chapter = Some(ChapterCard {
        title: "Record a clean take once".to_string(),
        subtitle: Some(
            "Adjust spotlights, captions, and 4x idle compression without re-recording."
                .to_string(),
        ),
        duration_ms: 900,
    });
    clip1.boundary = Some("Internal preview · Not in Marketplace".to_string());
    clip1.compression = vec![CompressionSpan {
        start_ms: 500,
        end_ms: 1500,
        rate: 4.0,
    }];
    clip1.captions = vec![CaptionSpan {
        start_ms: 200,
        end_ms: 1800,
        text: "Focus on the publish dialog without re-recording.".to_string(),
    }];
    clip1.spotlights = vec![AnchorSpan {
        start_ms: 300,
        end_ms: 1600,
        target: TargetValue::Single("confirm".to_string()),
    }];
    clip1.punches = vec![AnchorSpan {
        start_ms: 300,
        end_ms: 1600,
        target: TargetValue::Single("confirm".to_string()),
    }];

    let mut clip2 = initial_clip("studio@example", &sample_take, None).unwrap();
    clip2.chapter = Some(ChapterCard {
        title: "Export with zero external binaries".to_string(),
        subtitle: None,
        duration_ms: 600,
    });

    let mut takes = Takes::new();
    takes.insert("studio@example".to_string(), sample_take);
    let mut cut = CutManifest {
        schema_version: 1,
        inset: 0.88,
        clips: vec![clip1, clip2],
    };
    cut.normalize().unwrap();
    let comp = compose(&cut, &takes).unwrap();

    let mut rasterizer = OverlayRasterizer::new();

    // 1. Opening card frame (midway through clip1 chapter card) at 1x and 2x.
    let opening_state = comp.frame_at(450.0).unwrap();
    assert!(opening_state.chapter.is_some());
    let opening_scene = build_overlay_scene(&opening_state);

    for scale in [1u32, 2u32] {
        let pm = rasterizer.rasterize(&opening_scene, scale).unwrap();
        assert_eq!(pm.width(), 1280 * scale);
        assert_eq!(pm.height(), 720 * scale);

        // Count pixels that differ significantly from dark paper (#101114) — proves radial wash,
        // TOC highlight, markers, boundary pill, title, and two-line subtitle all rendered.
        let non_paper = pm
            .data()
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|px| {
                px[0].abs_diff(0x10) > 16 || px[1].abs_diff(0x11) > 16 || px[2].abs_diff(0x14) > 16
            })
            .count();
        assert!(
            non_paper > (4_000 * (scale * scale) as usize),
            "expected substantial rendered opening card elements at {scale}x, found {non_paper} non-paper pixels"
        );
    }

    // 2. Active video playback frame during compression + spotlight + caption (at output_ms = 1500ms).
    let video_state = comp.frame_at(1500.0).unwrap();
    assert!(video_state.chapter.is_none());
    assert_eq!(video_state.rate, 4.0);
    assert!(video_state.caption.is_some());
    assert!(video_state.spotlight.is_some());

    let video_scene = build_overlay_scene(&video_state);
    let pm = rasterizer.rasterize(&video_scene, 1).unwrap();
    assert_eq!((pm.width(), pm.height()), (1280, 720));

    // Inside the spotlight focus rect, overlay alpha should be 0 (transparent cutout for product frame).
    let focus = video_scene.spotlight.as_ref().unwrap().focuses[0];
    let fx = (focus.x + focus.width * 0.5) as usize;
    let fy = (focus.y + focus.height * 0.5) as usize;
    let focus_alpha = pm.data()[(fy * 1280 + fx) * 4 + 3];
    assert_eq!(
        focus_alpha, 0,
        "spotlight focus interior must be transparent"
    );

    // Top-right gutter must contain bright accent pixels from the unconditional `4×` badge.
    let mut badge_accent_px = 0usize;
    for y in 4..40 {
        for x in 1190..1270 {
            let p = &pm.data()[(y * 1280 + x) * 4..][..4];
            if p[2] > 180 && p[0] > 80 {
                badge_accent_px += 1;
            }
        }
    }
    assert!(
        badge_accent_px > 10,
        "expected `4×` speed badge accent pixels in top-right gutter, found {badge_accent_px}"
    );

    // Bottom gutter must contain bright ink pixels from the caption text.
    let mut caption_ink_px = 0usize;
    for y in 680..716 {
        for x in 200..1080 {
            let p = &pm.data()[(y * 1280 + x) * 4..][..4];
            if p[0] > 140 && p[1] > 140 && p[2] > 140 {
                caption_ink_px += 1;
            }
        }
    }
    assert!(
        caption_ink_px > 100,
        "expected caption text ink pixels in bottom gutter, found {caption_ink_px}"
    );
}

#[test]
fn still_rasterizer_renders_sample_capture_svg_without_fontconfig() {
    let svg_path = repo_root().join("sample/studio/example/capture.svg");
    let svg_bytes = fs::read(&svg_path).unwrap();
    let img = rasterize_svg_rgba(&svg_bytes, 1920, 1080).unwrap();
    assert_eq!((img.width, img.height), (1920, 1080));

    // Top-left corner should match `#fafafa` canvas background.
    assert!(img.data[0] > 240 && img.data[1] > 240 && img.data[2] > 240);

    // Blue icon circle at (231, 477) should match `#246bfa`.
    let circle_px = &img.data[(477 * 1920 + 231) * 4..][..4];
    assert!(
        circle_px[2] > 220 && circle_px[0] < 60,
        "expected blue circle at (231, 477), got {:?}",
        circle_px
    );

    // Verify sans-serif heading `"Field notes"` rendered dark ink pixels in (280..620, 445..505).
    let mut sans_ink = 0usize;
    for y in 445..505 {
        for x in 280..620 {
            let px = &img.data[(y * 1920 + x) * 4..][..4];
            if px[0] < 100 && px[1] < 100 && px[2] < 100 {
                sans_ink += 1;
            }
        }
    }
    assert!(
        sans_ink > 300,
        "expected sans-serif heading ink in capture.svg, found {sans_ink}"
    );

    // Verify monospace code block rendered dark ink pixels in (185..760, 780..910).
    let mut mono_ink = 0usize;
    for y in 780..910 {
        for x in 185..760 {
            let px = &img.data[(y * 1920 + x) * 4..][..4];
            if px[0] < 110 && px[1] < 110 && px[2] < 110 {
                mono_ink += 1;
            }
        }
    }
    assert!(
        mono_ink > 300,
        "expected monospace code block ink in capture.svg, found {mono_ink}"
    );

    // PNG encode + decode roundtrip sanity check.
    let small = make_test_frame(64, 48, [16, 20, 28], [156, 214, 255], 12);
    let png_bytes = encode_rgba_to_png(&small);
    let decoded = decode_png_rgba(&png_bytes).unwrap();
    assert_eq!(decoded, small);
}

#[test]
fn ingest_session_cfr_quantization_odd_padding_and_ffprobe_validation() {
    let dir = temp_dir("ingest");

    // 1. Validation errors: resolution mismatch (including 2x scale hint) and backward clock jump.
    let mut guard_session =
        IngestSession::new(IngestConfig::new(640, 360, MediaScale::Two)).unwrap();
    let half_res = encode_rgba_to_png(&RgbaImage::solid(320, 180, [20, 20, 20, 255]).unwrap());
    let err = guard_session
        .push_png_frame(&half_res, 0.0)
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("--force-device-scale-factor"),
        "expected 2x scale hint in mismatch error, got: {err}"
    );

    let full_res = encode_rgba_to_png(&RgbaImage::solid(640, 360, [20, 20, 20, 255]).unwrap());
    guard_session.push_png_frame(&full_res, 1000.0).unwrap();
    // Small backward jitter (<= 500 ms) must be absorbed cleanly.
    guard_session.push_png_frame(&full_res, 900.0).unwrap();
    // Large backward jump (> 500 ms) must fail.
    let clock_err = guard_session
        .push_png_frame(&full_res, 400.0)
        .unwrap_err()
        .to_string();
    assert!(
        clock_err.contains("Compositor clock moved backwards"),
        "expected backward clock error, got: {clock_err}"
    );

    // 2. Odd-dimension ingest (`641x361` -> padded `642x362`) held across 1000 ms (30 CFR frames).
    let f0 = encode_rgba_to_png(&RgbaImage::solid(641, 361, [200, 40, 40, 255]).unwrap());
    let f1 = encode_rgba_to_png(&RgbaImage::solid(641, 361, [40, 190, 60, 255]).unwrap());
    let f2 = encode_rgba_to_png(&RgbaImage::solid(641, 361, [50, 80, 210, 255]).unwrap());

    let mut session = IngestSession::new(IngestConfig::new(641, 361, MediaScale::One)).unwrap();
    assert_eq!(session.encoded_dimensions(), (642, 362));

    session.push_png_frame(&f0, 100.0).unwrap();
    session.push_png_frame(&f1, 433.333).unwrap(); // 333.333ms -> 10 frames of red
    session.push_png_frame(&f2, 766.666).unwrap(); // 666.666ms -> 10 frames of green

    let out_mp4 = dir.join("capture.mp4");
    let res = session.finish(1000.0, &out_mp4).unwrap();
    assert_eq!(res.media.width, 642);
    assert_eq!(res.media.height, 362);
    assert_eq!(res.media.fps, FPS);
    assert_eq!(res.media.frame_count, 30);

    let mp4_bytes = fs::read(&out_mp4).unwrap();
    assert_fast_start_order(&mp4_bytes);

    let source = Mp4Source::open(&out_mp4).unwrap();
    source.verify_against(&out_mp4, &res.media).unwrap();
    let decoded = source.decode_all_frames().unwrap();
    assert_eq!(decoded.len(), 30);

    // Check held colors across the three 10-frame intervals (frames 2=red, 14=green, 25=blue).
    let sample_rgb = |idx: usize| -> [u8; 3] {
        let f = &decoded[idx];
        let p = ((f.height as usize / 2) * (f.width as usize) + (f.width as usize / 2)) * 4;
        [f.data[p], f.data[p + 1], f.data[p + 2]]
    };
    let c0 = sample_rgb(2);
    let c1 = sample_rgb(14);
    let c2 = sample_rgb(25);
    assert!(
        c0[0] > 160 && c0[1] < 80,
        "expected red frame 2, got {c0:?}"
    );
    assert!(
        c1[1] > 150 && c1[0] < 80,
        "expected green frame 14, got {c1:?}"
    );
    assert!(
        c2[2] > 170 && c2[0] < 90,
        "expected blue frame 25, got {c2:?}"
    );

    if has_tool("ffprobe") {
        let stream = ffprobe_video_stream(&out_mp4);
        assert_eq!(stream["width"].as_u64(), Some(642));
        assert_eq!(stream["height"].as_u64(), Some(362));
        assert_eq!(stream["avg_frame_rate"].as_str(), Some("30/1"));
        assert_eq!(stream["nb_frames"].as_str(), Some("30"));
        assert_eq!(stream["pix_fmt"].as_str(), Some("yuv420p"));
        assert_eq!(stream["color_primaries"].as_str(), Some("bt709"));
        assert_eq!(stream["color_transfer"].as_str(), Some("bt709"));
        assert_eq!(stream["color_space"].as_str(), Some("bt709"));
        assert_eq!(stream["color_range"].as_str(), Some("tv"));
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn export_composition_across_backends_with_psnr_and_ffprobe() {
    let dir = temp_dir("export");

    // 1. Ingest a crisp 30-frame 1280x720 video take.
    let video_path = dir.join("take-video.mp4");
    let mut ingest = IngestSession::new(IngestConfig::new(1280, 720, MediaScale::One)).unwrap();
    for i in 0..3 {
        let frame = make_test_frame(1280, 720, [24, 28, 38], [156, 214, 255], 260 + i * 180);
        let png = encode_rgba_to_png(&frame);
        ingest.push_png_frame(&png, f64::from(i) * 333.333).unwrap();
    }
    let ingest_res = ingest.finish(1000.0, &video_path).unwrap();

    let (sample_take, sample_svg_path) = load_sample_take();

    let video_take = Take {
        schema_version: 2,
        media: Media::Video(ingest_res.media),
        provenance: sample_take.provenance.clone(),
        policy: None,
        events: Vec::new(),
        bounds: vec![cut_studio_core::BoundFrame {
            t_ms: 0,
            boxes: BTreeMap::from([(
                "panel".to_string(),
                Rect {
                    x: 0.25,
                    y: 0.25,
                    width: 0.45,
                    height: 0.45,
                },
            )]),
        }],
        code: None,
    };

    let clip1 = Clip {
        take: "video@demo".to_string(),
        duration_ms: None,
        tint: PaletteId::Dark,
        boundary: Some("Built-in media engine".to_string()),
        chapter: Some(ChapterCard {
            title: "Native video & overlay export".to_string(),
            subtitle: Some("Fast-start BT.709 H.264 with zero external binaries.".to_string()),
            duration_ms: 300,
        }),
        spotlights: vec![AnchorSpan {
            start_ms: 100,
            end_ms: 700,
            target: TargetValue::Single("panel".to_string()),
        }],
        punches: vec![AnchorSpan {
            start_ms: 100,
            end_ms: 700,
            target: TargetValue::Single("panel".to_string()),
        }],
        captions: vec![CaptionSpan {
            start_ms: 100,
            end_ms: 900,
            text: "Lanczos3 zoom and native Geist typography.".to_string(),
        }],
        compression: vec![CompressionSpan {
            start_ms: 600,
            end_ms: 1000,
            rate: 4.0,
        }],
        press_rings: true,
    };

    let mut clip2 = initial_clip("studio@example", &sample_take, None).unwrap();
    clip2.spotlights.clear();
    clip2.punches.clear();
    clip2.captions.clear();
    clip2.compression.clear();
    clip2.duration_ms = Some(600);
    clip2.chapter = Some(ChapterCard {
        title: "Static SVG still without fontconfig".to_string(),
        subtitle: None,
        duration_ms: 300,
    });

    let mut takes = Takes::new();
    takes.insert("video@demo".to_string(), video_take);
    takes.insert("studio@example".to_string(), sample_take);

    let mut cut = CutManifest {
        schema_version: 1,
        inset: 0.88,
        clips: vec![clip1, clip2],
    };
    cut.normalize().unwrap();
    let comp = compose(&cut, &takes).unwrap();

    let media_paths = BTreeMap::from([
        ("video@demo".to_string(), video_path),
        ("studio@example".to_string(), sample_svg_path),
    ]);

    // Build an uncompressed reference image for frame 0 (opening card) to measure real encode PSNR.
    let mut ref_raster = OverlayRasterizer::new();
    let ref_scene0 = build_overlay_scene(&comp.frame_at_index(0).unwrap());
    let ref_pm0 = ref_raster.rasterize(&ref_scene0, 1).unwrap();
    let mut ref_frame0 = RgbaImage::solid(1280, 720, [0x10, 0x11, 0x14, 255]).unwrap();
    cut_studio_media::composite_premul_over_opaque(&mut ref_frame0.data, ref_pm0.data()).unwrap();

    let backends: &[(&str, EncoderBackend, Option<&str>)] = &[
        ("auto", EncoderBackend::Auto, None),
        ("openh264", EncoderBackend::OpenH264, Some("openh264")),
        #[cfg(target_os = "macos")]
        (
            "videotoolbox",
            EncoderBackend::VideoToolbox,
            Some("videotoolbox"),
        ),
        #[cfg(target_os = "windows")]
        (
            "media-foundation",
            EncoderBackend::MediaFoundation,
            Some("media-foundation"),
        ),
    ];

    for &(label, backend, expected_backend_name) in backends {
        let out_mp4 = dir.join(format!("out-{label}.mp4"));
        let out_vtt = dir.join(format!("out-{label}.vtt"));

        let res = export_composition(
            &comp,
            &media_paths,
            &out_mp4,
            &ExportOptions {
                backend,
                vtt_output: Some(out_vtt.clone()),
                ..ExportOptions::default()
            },
        )
        .unwrap();

        if let Some(expected_name) = expected_backend_name {
            assert_eq!(res.encoder_backend, expected_name);
        }

        assert_eq!(res.width, 1280);
        assert_eq!(res.height, 720);
        assert_eq!(res.fps, FPS);
        assert_eq!(res.frame_count, comp.output.frame_count);
        assert!(
            res.overlay_renders < res.frame_count,
            "expected OverlayScene caching to skip redundant renders ({} vs {})",
            res.overlay_renders,
            res.frame_count
        );

        let vtt_text = fs::read_to_string(&out_vtt).unwrap();
        assert!(vtt_text.starts_with("WEBVTT"));
        assert!(vtt_text.contains("Lanczos3 zoom and native Geist typography."));

        let mp4_bytes = fs::read(&out_mp4).unwrap();
        assert_fast_start_order(&mp4_bytes);

        let demuxed = Mp4Source::open(&out_mp4).unwrap();
        assert_eq!(demuxed.info().frame_count, res.frame_count);
        assert_eq!(demuxed.info().colorimetry, Colorimetry::Bt709);
        let decoded = demuxed.decode_all_frames().unwrap();
        assert_eq!(decoded.len() as u64, res.frame_count);

        let psnr = compute_psnr(&ref_frame0, &decoded[0]);
        println!(
            "export[{label}] backend={} frames={} overlay_renders={} bytes={} frame0_psnr={psnr:.2} dB",
            res.encoder_backend, res.frame_count, res.overlay_renders, res.bytes_written
        );
        assert!(
            psnr > 36.0,
            "expected crisp dark-UI encode PSNR > 36 dB for {label} ({}), got {psnr:.2} dB",
            res.encoder_backend
        );

        if has_tool("ffprobe") {
            let stream = ffprobe_video_stream(&out_mp4);
            assert_eq!(stream["width"].as_u64(), Some(1280));
            assert_eq!(stream["height"].as_u64(), Some(720));
            assert_eq!(stream["avg_frame_rate"].as_str(), Some("30/1"));
            assert_eq!(
                stream["nb_frames"].as_str(),
                Some(res.frame_count.to_string().as_str())
            );
            assert_eq!(stream["pix_fmt"].as_str(), Some("yuv420p"));
            assert_eq!(stream["color_primaries"].as_str(), Some("bt709"));
            assert_eq!(stream["color_transfer"].as_str(), Some("bt709"));
            assert_eq!(stream["color_space"].as_str(), Some("bt709"));
            assert_eq!(stream["color_range"].as_str(), Some("tv"));
        }
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn decode_legacy_0_2_0_libx264_high_profile_b_frame_take() {
    if !has_tool("ffmpeg") || !has_tool("ffprobe") {
        println!("skipping legacy libx264 B-frame test: ffmpeg/ffprobe not on PATH");
        return;
    }

    let dir = temp_dir("bframes");
    let frame_count = 18usize;
    let w = 320u32;
    let h = 180u32;

    // Synthesize 18 frames whose red & green channels vary strongly across frames (including
    // pure saturated green on frame 0 where BT.601 vs BT.709 differs by ~31 levels) so both
    // B-frame display-order decoding and legacy BT.601 colorimetry are verified together.
    let mut expected_rgb = Vec::with_capacity(frame_count);
    for i in 0..frame_count {
        let rgb = if i == 0 {
            [0u8, 200u8, 0u8]
        } else {
            let r = (20 + i * 12) as u8;
            let g = (220 - i * 8) as u8;
            let b = (60 + ((i * 17) % 140)) as u8;
            [r, g, b]
        };
        expected_rgb.push(rgb);
        let img = make_test_frame(w, h, rgb, [240, 240, 240], (i as u32) * 14);
        let png = encode_rgba_to_png(&img);
        fs::write(dir.join(format!("{i}.png")), png).unwrap();
    }

    // Match `src/capture/sequence.ts` verbatim: no `-colorspace bt709`, so FFmpeg's libswscale
    // encodes with its default BT.601 matrix and leaves container/VUI colorimetry untagged.
    let legacy_mp4 = dir.join("legacy-0.2.0.mp4");
    let status = Command::new("ffmpeg")
        .args([
            "-y",
            "-nostdin",
            "-loglevel",
            "error",
            "-framerate",
            "30",
            "-i",
        ])
        .arg(dir.join("%d.png"))
        .args([
            "-frames:v",
            &frame_count.to_string(),
            "-an",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "14",
            "-bf",
            "3",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
        ])
        .arg(&legacy_mp4)
        .status()
        .unwrap();
    assert!(
        status.success(),
        "ffmpeg failed to create legacy B-frame MP4"
    );

    // Verify ffmpeg genuinely emitted B-frames in this fixture.
    let pict_types = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "frame=pict_type",
            "-of",
            "csv=p=0",
        ])
        .arg(&legacy_mp4)
        .output()
        .unwrap();
    let types_str = String::from_utf8_lossy(&pict_types.stdout);
    println!(
        "legacy libx264 pict_types: {}",
        types_str.trim().replace('\n', ",")
    );
    assert!(
        types_str.contains('B'),
        "expected legacy libx264 fixture to contain B-frames, got: {types_str}"
    );

    let source = Mp4Source::open(&legacy_mp4).unwrap();
    assert_eq!(source.info().frame_count, frame_count as u64);
    assert_eq!(source.info().colorimetry, Colorimetry::Bt601);

    let assert_rgb_close = |label: &str, idx: usize, frame: &RgbaImage| {
        // Sample top-left background region (x=10, y=10) outside the UI panel & bar.
        let p = (10 * (w as usize) + 10) * 4;
        let got = [frame.data[p], frame.data[p + 1], frame.data[p + 2]];
        let exp = expected_rgb[idx];
        for c in 0..3 {
            assert!(
                got[c].abs_diff(exp[c]) <= 10,
                "{label} mismatch at frame {idx} channel {c}: expected {:?}, got {:?}",
                exp,
                got
            );
        }
    };

    // 1. Default platform decoder (VideoToolbox on macOS, OpenH264 on Linux).
    let frames_default = source.decode_all_frames().unwrap();
    assert_eq!(frames_default.len(), frame_count);
    for (i, frame) in frames_default.iter().enumerate() {
        assert_rgb_close("default decoder", i, frame);
    }

    // 2. Explicit OpenH264 software decoder check (same path used on Linux CI).
    let mut sw = OpenH264Decoder::new(source.avcc(), w, h, source.info().colorimetry).unwrap();
    let frames_sw = source.decode_all_with_decoder(&mut sw).unwrap();
    assert_eq!(frames_sw.len(), frame_count);
    for (i, frame) in frames_sw.iter().enumerate() {
        assert_rgb_close("OpenH264 decoder", i, frame);
    }

    // 3. Streaming reader with stride skips (4x compression) and rewind across B-frames.
    let mut stream = source.stream().unwrap();
    for idx in [0usize, 4, 8, 12, 16, 17, 5, 11] {
        let frame = stream.frame_at(idx).unwrap();
        assert_rgb_close("streaming decoder", idx, frame);
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn overlay_rasterizer_positions_multi_word_text_without_doubling_advances() {
    let (sample_take, _) = load_sample_take();
    let mut clip = initial_clip("studio@example", &sample_take, None).unwrap();
    clip.captions = vec![CaptionSpan {
        start_ms: 0,
        end_ms: 2000,
        text: "Hello Cut Studio".to_string(),
    }];
    let mut takes = Takes::new();
    takes.insert("studio@example".to_string(), sample_take);
    let mut cut = CutManifest {
        schema_version: 1,
        inset: 0.88,
        clips: vec![clip],
    };
    cut.normalize().unwrap();

    let comp = compose(&cut, &takes).unwrap();
    let state = comp.frame_at(1000.0).unwrap();
    let mut scene = build_overlay_scene(&state);
    // Isolate the caption alone on dark paper so we can measure its exact ink bounding box.
    scene.frame_cutout = None;
    scene.radial_wash = None;
    scene.boundary_pill = None;
    scene.speed_badge = None;
    scene.opening_card = None;
    scene.spotlight = None;
    scene.press_ring = None;
    scene.viewport_border = None;

    let label = scene
        .caption
        .as_ref()
        .expect("expected caption")
        .label
        .clone();

    let mut rasterizer = OverlayRasterizer::new();
    let pm = rasterizer.rasterize(&scene, 1).unwrap();

    // Locate the bright ink pixels belonging to the caption on #101114 paper.
    let mut min_x = u32::MAX;
    let mut max_x = 0u32;
    let mut min_y = u32::MAX;
    let mut max_y = 0u32;
    for y in 0..pm.height() {
        let row = &pm.data()[(y as usize) * (pm.width() as usize) * 4
            ..((y + 1) as usize) * (pm.width() as usize) * 4];
        for (x, px) in row.as_chunks::<4>().0.iter().enumerate() {
            if px[0] > 0x40 && px[1] > 0x40 && px[2] > 0x40 {
                let x = x as u32;
                min_x = min_x.min(x);
                max_x = max_x.max(x);
                min_y = min_y.min(y);
                max_y = max_y.max(y);
            }
        }
    }

    assert!(min_x < max_x && min_y < max_y, "caption rendered no pixels");

    let rendered_width = f64::from(max_x - min_x);
    let rendered_mid_x = f64::from(min_x + max_x) * 0.5;
    let rendered_mid_y = f64::from(min_y + max_y) * 0.5;
    let expected_width = cut_studio_core::font_metrics::GeistMetrics::measure_px(
        &label.text,
        label.size,
        f32::from(label.weight),
        0.0,
    );

    // Rendered span must track Geist's measured width (~1x, not ~2x from double-added advances).
    assert!(
        (rendered_width - expected_width).abs() <= 16.0,
        "caption width {rendered_width:.1}px drifted from expected {expected_width:.1}px (min_x={min_x}, max_x={max_x})"
    );
    assert!(
        (rendered_mid_x - label.x).abs() <= 6.0,
        "caption horizontal center {rendered_mid_x:.1} drifted from {:.1} (min_x={min_x}, max_x={max_x})",
        label.x
    );
    assert!(
        (rendered_mid_y - label.y).abs() <= 6.0,
        "caption vertical center {rendered_mid_y:.1} drifted from {:.1} (min_y={min_y}, max_y={max_y})",
        label.y
    );
}

#[test]
fn still_rasterizer_flattens_transparent_svg_over_white() {
    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
        <rect x="16" y="16" width="32" height="32" fill="rgb(255, 0, 0)" fill-opacity="0.5"/>
    </svg>"#;

    let rgba = rasterize_svg_rgba(svg, 64, 64).unwrap();
    assert_eq!(rgba.width, 64);
    assert_eq!(rgba.height, 64);

    // Transparent corner must flatten to opaque white (matching Chromium prepareSource).
    let corner = &rgba.data[0..4];
    assert_eq!(
        corner,
        &[255, 255, 255, 255],
        "transparent SVG background should flatten over white"
    );

    // Center pixel (32, 32) is 50% red over white => ~[255, 128, 128, 255].
    let p = (32 * 64 + 32) * 4;
    let center = &rgba.data[p..p + 4];
    assert_eq!(center[0], 255);
    assert!(
        center[1].abs_diff(128) <= 2 && center[2].abs_diff(128) <= 2,
        "50% red over white should blend to ~[255,128,128,255], got {:?}",
        center
    );
    assert_eq!(center[3], 255);
}

#[test]
fn mp4_source_rejects_non_30fps_drop_frame_rate() {
    if !has_tool("ffmpeg") {
        println!("skipping 29.97 fps rejection test: ffmpeg not on PATH");
        return;
    }

    let dir = temp_dir("dropframe");
    let frame_count = 15u64;
    let w = 160u32;
    let h = 90u32;
    let img = RgbaImage::solid(w, h, [30, 40, 50, 255]).unwrap();
    let png = encode_rgba_to_png(&img);
    for i in 0..frame_count {
        fs::write(dir.join(format!("{i}.png")), &png).unwrap();
    }

    let mp4_path = dir.join("ntsc-2997.mp4");
    let status = Command::new("ffmpeg")
        .args([
            "-y",
            "-nostdin",
            "-loglevel",
            "error",
            "-framerate",
            "30000/1001",
            "-i",
        ])
        .arg(dir.join("%d.png"))
        .args([
            "-frames:v",
            &frame_count.to_string(),
            "-an",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
        ])
        .arg(&mp4_path)
        .status()
        .unwrap();
    assert!(status.success(), "ffmpeg failed to generate 30000/1001 MP4");

    let source = Mp4Source::open(&mp4_path).unwrap();
    let expected = VideoMedia {
        file: "capture.mp4".to_string(),
        width: w,
        height: h,
        scale: MediaScale::One,
        fps: FPS,
        frame_count,
    };
    let err = source
        .verify_against(&mp4_path, &expected)
        .expect_err("30000/1001 fps MP4 must fail strict 30 fps verification");
    assert!(
        err.to_string().contains("30 fps"),
        "unexpected error message: {err}"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn compiled_overlay_matches_dense_compositor_and_nv12_handles_odd_dimensions() {
    // 1. CompiledOverlay sparse runs must match dense premultiplied compositing byte-for-byte.
    let mut base_dense = vec![0u8; 32 * 4];
    for (idx, px) in base_dense.as_chunks_mut::<4>().0.iter_mut().enumerate() {
        *px = [(idx * 7) as u8, (idx * 13) as u8, (idx * 19) as u8, 255];
    }
    let mut base_compiled = base_dense.clone();

    let mut overlay = vec![0u8; 32 * 4];
    // Transparent run: 0..6, opaque run: 6..12, semi-transparent run: 12..20, transparent: 20..26, mixed: 26..32
    for (idx, px) in overlay.as_chunks_mut::<4>().0.iter_mut().enumerate() {
        *px = match idx {
            0..=5 | 20..=25 => [0, 0, 0, 0],
            6..=11 | 28..=29 => [200, 100, 50, 255],
            _ => {
                let a = ((idx * 17) % 253 + 1) as u8;
                [a / 2, a / 3, a / 4, a]
            }
        };
    }

    cut_studio_media::composite_premul_over_opaque(&mut base_dense, &overlay).unwrap();
    let compiled = cut_studio_media::CompiledOverlay::from_premul_rgba(overlay).unwrap();
    compiled.composite_over_opaque(&mut base_compiled).unwrap();
    assert_eq!(base_compiled, base_dense);

    // 2. Nv12Image::from_strided + convert_into must support padded strides and odd dimensions.
    let w = 7u32;
    let h = 5u32;
    let y_stride = 16usize;
    let uv_stride = 16usize;
    let mut y_plane = vec![0u8; y_stride * (h as usize)];
    let mut uv_plane = vec![128u8; uv_stride * (h as usize).div_ceil(2)];
    for row in 0..(h as usize) {
        for col in 0..(w as usize) {
            y_plane[row * y_stride + col] = (32 + row * 30 + col * 10) as u8;
        }
    }
    for crow in 0..(h as usize).div_ceil(2) {
        for ccol in 0..(w as usize).div_ceil(2) {
            uv_plane[crow * uv_stride + ccol * 2] = (90 + crow * 25 + ccol * 12) as u8;
            uv_plane[crow * uv_stride + ccol * 2 + 1] = (170 - crow * 20 - ccol * 8) as u8;
        }
    }

    for colorimetry in [Colorimetry::Bt709, Colorimetry::Bt601] {
        let direct = cut_studio_media::nv12_to_rgba(
            colorimetry,
            &y_plane,
            &uv_plane,
            y_stride,
            uv_stride,
            w,
            h,
        )
        .unwrap();
        let nv12 = cut_studio_media::Nv12Image::from_strided(
            colorimetry,
            &y_plane,
            &uv_plane,
            y_stride,
            uv_stride,
            w,
            h,
        )
        .unwrap();
        let mut scratch = RgbaImage {
            width: 0,
            height: 0,
            data: Vec::new(),
        };
        nv12.convert_into(&mut scratch).unwrap();
        assert_eq!(scratch, direct);
    }
}

#[test]
fn pipelined_export_reports_monotonic_progress_and_matches_sequential_output() {
    use std::sync::{Arc, Mutex};

    let dir = temp_dir("pipelined-progress");
    let (sample_take, sample_svg) = load_sample_take();

    let mut clip = initial_clip("studio@example", &sample_take, None).unwrap();
    clip.compression.clear();
    clip.spotlights.clear();
    clip.punches.clear();
    clip.captions = vec![CaptionSpan {
        start_ms: 0,
        end_ms: 800,
        text: "Parallel frame pipeline check".to_string(),
    }];
    clip.duration_ms = Some(1000);

    let mut takes = Takes::new();
    takes.insert("studio@example".to_string(), sample_take);
    let mut cut = CutManifest {
        schema_version: 1,
        inset: 0.88,
        clips: vec![clip],
    };
    cut.normalize().unwrap();

    let comp = compose(&cut, &takes).unwrap();
    let media_paths = BTreeMap::from([("studio@example".to_string(), sample_svg)]);

    let seq_mp4 = dir.join("seq.mp4");
    let par_mp4 = dir.join("par.mp4");
    let events: Arc<Mutex<Vec<(u64, u64)>>> = Arc::new(Mutex::new(Vec::new()));
    let events_cb = Arc::clone(&events);

    let seq_res = export_composition(
        &comp,
        &media_paths,
        &seq_mp4,
        &ExportOptions {
            backend: EncoderBackend::OpenH264,
            workers: Some(1),
            ..ExportOptions::default()
        },
    )
    .unwrap();

    let par_res = export_composition(
        &comp,
        &media_paths,
        &par_mp4,
        &ExportOptions {
            backend: EncoderBackend::OpenH264,
            workers: Some(4),
            on_progress: Some(Arc::new(move |p| {
                events_cb
                    .lock()
                    .unwrap()
                    .push((p.frames_done, p.total_frames));
            })),
            ..ExportOptions::default()
        },
    )
    .unwrap();

    assert_eq!(par_res.frame_count, seq_res.frame_count);
    assert_eq!(par_res.overlay_renders, seq_res.overlay_renders);
    assert_eq!(fs::read(&par_mp4).unwrap(), fs::read(&seq_mp4).unwrap());

    let progress = events.lock().unwrap();
    assert!(!progress.is_empty(), "expected progress callbacks");
    assert_eq!(
        progress.last().copied(),
        Some((comp.output.frame_count, comp.output.frame_count))
    );
    for pair in progress.windows(2) {
        assert!(pair[1].0 >= pair[0].0, "progress must be monotonic");
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn frame_scaler_preserves_alpha_aware_edges_for_transparent_png_inputs() {
    // Left half: opaque pure white; right half: fully transparent pure red `[255, 0, 0, 0]`.
    // Alpha-aware Lanczos3 premultiplies transparent pixels to 0 so red never bleeds into the
    // visible white edge when downscaling.
    let w = 64u32;
    let h = 32u32;
    let mut data = vec![0u8; (w as usize) * (h as usize) * 4];
    for y in 0..(h as usize) {
        for x in 0..(w as usize) {
            let p = (y * (w as usize) + x) * 4;
            if x < (w as usize) / 2 {
                data[p..p + 4].copy_from_slice(&[255, 255, 255, 255]);
            } else {
                data[p..p + 4].copy_from_slice(&[255, 0, 0, 0]);
            }
        }
    }
    let src = RgbaImage::new(w, h, data).unwrap();
    let mut canvas = RgbaImage::solid(32, 16, [0, 0, 0, 255]).unwrap();
    let mut scaler = cut_studio_media::FrameScaler::new();

    scaler
        .composite_viewport(
            &src,
            Rect {
                x: 0.0,
                y: 0.0,
                width: f64::from(w),
                height: f64::from(h),
            },
            Rect {
                x: 0.0,
                y: 0.0,
                width: 32.0,
                height: 16.0,
            },
            1,
            &mut canvas,
        )
        .unwrap();

    // Every visible pixel (alpha > 0) along the boundary row must stay neutral white (R ≈ G ≈ B),
    // never picking up a red fringe from the transparent pixels.
    let row = 8usize;
    for x in 0..32usize {
        let p = (row * 32 + x) * 4;
        if canvas.data[p + 3] > 0 {
            let r = canvas.data[p];
            let g = canvas.data[p + 1];
            let b = canvas.data[p + 2];
            assert!(
                r.abs_diff(g) <= 2 && r.abs_diff(b) <= 2,
                "transparent RGB bled into visible pixel x={x}: rgba={:?}",
                &canvas.data[p..p + 4]
            );
        }
    }
}

#[test]
fn overlapping_spotlight_focuses_rasterize_as_union_without_dark_intersection() {
    let (sample_take, _) = load_sample_take();
    let mut clip = initial_clip("studio@example", &sample_take, None).unwrap();
    clip.chapter = None;
    clip.compression.clear();
    clip.spotlights = vec![
        AnchorSpan {
            start_ms: 0,
            end_ms: 1000,
            target: TargetValue::Single("review".to_string()),
        },
        AnchorSpan {
            start_ms: 0,
            end_ms: 1000,
            target: TargetValue::Single("confirm".to_string()),
        },
    ];
    let mut takes = Takes::new();
    takes.insert("studio@example".to_string(), sample_take);
    let mut cut = CutManifest {
        schema_version: 1,
        inset: 0.88,
        clips: vec![clip],
    };
    cut.normalize().unwrap();
    let comp = compose(&cut, &takes).unwrap();

    let state = comp.frame_at(500.0).unwrap();
    let mut scene = build_overlay_scene(&state);
    // Force two explicitly overlapping focus rectangles to verify union (not even-odd double-negative).
    let spot = scene.spotlight.as_mut().unwrap();
    let vp = spot.viewport;
    spot.focuses = vec![
        cut_studio_core::RoundedRect {
            x: vp.x + 120.0,
            y: vp.y + 120.0,
            width: 240.0,
            height: 180.0,
            radius: 8.0,
        },
        cut_studio_core::RoundedRect {
            x: vp.x + 220.0,
            y: vp.y + 160.0,
            width: 240.0,
            height: 180.0,
            radius: 8.0,
        },
    ];
    spot.focus_opacities = vec![1.0, 1.0];
    spot.opacity = 1.0;

    let mut rasterizer = OverlayRasterizer::new();
    let pm = rasterizer.rasterize(&scene, 1).unwrap();

    // Intersection interior (vp.x + 280, vp.y + 220) must be completely transparent (alpha == 0).
    let ix = (vp.x + 280.0) as usize;
    let iy = (vp.y + 220.0) as usize;
    let overlap_alpha = pm.data()[(iy * 1280 + ix) * 4 + 3];
    assert_eq!(
        overlap_alpha, 0,
        "overlapping spotlight intersection must remain transparent union"
    );

    // Outside both focuses inside the viewport must retain the 0.35 dim veil (~89 alpha).
    let ox = (vp.x + 40.0) as usize;
    let oy = (vp.y + 40.0) as usize;
    let outside_alpha = pm.data()[(oy * 1280 + ox) * 4 + 3];
    assert!(
        (75..=105).contains(&outside_alpha),
        "expected steady dim veil alpha ~89 outside focuses, got {outside_alpha}"
    );
}
