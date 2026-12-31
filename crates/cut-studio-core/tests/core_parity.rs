use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use cut_studio_core::{
    AnchorSpan, BoundFrame, BuildInfo, CaptionSpan, ChapterCard, ChapterState, Clip, CodeLine,
    CodeMap, CodePosition, CodeSurface, CodeSymbol, CompositionDiagnostic, CompressionSpan,
    CutManifest, DisclosurePolicy, EvidenceEvent, GeistMetrics, Interval, Media, MediaScale,
    MultiCodeMap, PREVIEW_LABEL, PacingPolicy, PaletteId, PresentationPolicy, ProjectionView, Rect,
    SingleCodeMap, SvgProjectionOptions, Take, Takes, Target, TargetValue, TrackKey, TrimLimits,
    VideoMedia, add_target, available_latency, box_at, build_overlay_scene,
    clip_source_duration_ms, code_panes, code_range_boxes, code_surface_for, compact_targets,
    compose, describe_target, editable_trim_limits, evaluate_cut_at, format_line_target,
    format_target, hit_test_code_cursor, hit_test_code_panes, initial_clip, interval_at_playhead,
    layout, parse_line_target, parse_take_files, parse_target, project_overlay_svg,
    protected_windows, remove_target, render_overlay, resize_still_clip, resolve_presentation,
    resolve_target, settled_opening_time, source_to_output, still_duration_floor_ms, take_for,
    take_markers, target_list, validate_cut, webvtt,
};
use serde_json::json;

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf()
}

fn load_sample_take() -> Take {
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
    parse_take_files(
        manifest,
        events,
        bounds,
        code,
        Some("2026-01-01T00:00:00.000Z"),
    )
    .unwrap()
}

fn sample_fixture() -> (CutManifest, Takes) {
    let take = load_sample_take();
    let clip = initial_clip("studio@example", &take, None).unwrap();
    let mut takes = Takes::new();
    takes.insert("studio@example".to_string(), take);
    let mut cut = CutManifest {
        schema_version: 1,
        inset: 0.88,
        clips: vec![clip],
    };
    cut.normalize().unwrap();
    (cut, takes)
}

#[test]
fn targets_parse_format_describe_and_hit_test() {
    let (_, mut takes) = sample_fixture();
    let take = takes.get_mut("studio@example").unwrap();
    let surface = CodeSurface {
        file: "src/demo.ts".to_string(),
        x: 0.2,
        width: 0.6,
        text_x: Some(0.22),
        char_width: Some(0.01),
        lines: vec![
            CodeLine {
                line: 10,
                y: 0.20,
                height: 0.05,
                text: Some("export function alpha() {".to_string()),
            },
            CodeLine {
                line: 11,
                y: 0.25,
                height: 0.05,
                text: Some("  return 42;".to_string()),
            },
            CodeLine {
                line: 12,
                y: 0.30,
                height: 0.05,
                text: Some("}".to_string()),
            },
        ],
        symbols: vec![CodeSymbol {
            name: "alpha".to_string(),
            kind: "function".to_string(),
            start_line: 10,
            end_line: 12,
        }],
    };
    let code = CodeMap::Single(SingleCodeMap {
        mode: "static".to_string(),
        file: surface.file.clone(),
        x: surface.x,
        width: surface.width,
        text_x: surface.text_x,
        char_width: surface.char_width,
        lines: surface.lines.clone(),
        symbols: surface.symbols.clone(),
    });
    take.code = Some(code.clone());

    let region = parse_target("review").unwrap();
    assert_eq!(
        region,
        Target::Region {
            id: "review".to_string()
        }
    );
    assert_eq!(format_target(&region), "review");
    assert_eq!(
        describe_target(&TargetValue::Single("review".to_string()), Some(&code)),
        "review"
    );

    let lines = parse_target("lines:10-12").unwrap();
    assert_eq!(
        lines,
        Target::Code {
            pane: None,
            start: CodePosition {
                line: 10,
                column: None
            },
            end: CodePosition {
                line: 12,
                column: None
            },
        }
    );
    assert_eq!(format_target(&lines), "lines:10-12");
    assert_eq!(
        describe_target(&TargetValue::Single("lines:10-12".to_string()), Some(&code)),
        "alpha (L10–12)"
    );

    let cols = parse_target("lines:10:8-10:15").unwrap();
    assert_eq!(format_target(&cols), "lines:10:8-10:15");
    assert_eq!(
        describe_target(
            &TargetValue::Single("lines:10:8-10:15".to_string()),
            Some(&code)
        ),
        "L10:8–15"
    );

    let view = ProjectionView {
        crop: Rect {
            x: 0.0,
            y: 0.0,
            width: take.media.width() as f64,
            height: take.media.height() as f64,
        },
        viewport: Rect {
            x: 0.0,
            y: 0.0,
            width: 1280.0,
            height: 720.0,
        },
    };
    let gutter_hit = hit_test_code_cursor(&surface, take, view, 0.205 * 1280.0, 0.225 * 720.0);
    assert_eq!(
        gutter_hit,
        Some(cut_studio_core::CodeCursor {
            line: 10,
            col: None,
            in_text: false
        })
    );
    let text_hit = hit_test_code_cursor(&surface, take, view, 0.255 * 1280.0, 0.225 * 720.0);
    assert_eq!(
        text_hit,
        Some(cut_studio_core::CodeCursor {
            line: 10,
            col: Some(4),
            in_text: true
        })
    );
}

#[test]
fn composition_diagnostics_exact_ticks_and_webvtt() {
    let (mut cut, mut takes) = sample_fixture();
    let take_a = takes.get_mut("studio@example").unwrap();
    take_a.provenance.build = Some(BuildInfo {
        scope: "marketplace".to_string(),
        fingerprint: "a".repeat(64),
    });
    let mut take_b = take_a.clone();
    take_b.provenance.build = Some(BuildInfo {
        scope: "marketplace".to_string(),
        fingerprint: "f".repeat(64),
    });
    takes.insert("studio@second".to_string(), take_b);

    let mut clip_b = cut.clips[0].clone();
    clip_b.take = "studio@second".to_string();
    cut.clips.push(clip_b);

    let comp = compose(&cut, &takes).unwrap();
    assert_eq!(comp.output.width, 1280);
    assert_eq!(comp.output.height, 720);
    assert_eq!(comp.output.frame_count, 330);
    assert_eq!(comp.diagnostics.len(), 1);
    match &comp.diagnostics[0] {
        CompositionDiagnostic::MixedBuild(d) => {
            assert_eq!(d.scope, "marketplace");
            assert_eq!(d.clip_indices, vec![0, 1]);
        }
        other => panic!("unexpected diagnostic: {other:?}"),
    }

    let out_pos = comp.output_at(1, 500.0).unwrap();
    let src = comp.source_at(out_pos).unwrap();
    assert_eq!(src.clip_index, 1);
    assert_eq!(src.take, "studio@second");
    assert!((src.source_ms - 500.0).abs() < 1e-6);

    assert!(webvtt(&comp).starts_with("WEBVTT\n\n00:00:00.000 --> 00:00:01.300\n"));

    // 101 repeated 10-frame 30fps clips => exact 1010 frames, zero drift.
    let mut short_take = take_for(&takes, "studio@example").unwrap().clone();
    short_take.media = Media::Video(VideoMedia {
        file: "capture.mp4".to_string(),
        width: 1280,
        height: 720,
        scale: MediaScale::One,
        fps: 30,
        frame_count: 10,
    });
    short_take.events.clear();
    let mut short_takes = Takes::new();
    short_takes.insert("short@one".to_string(), short_take);
    let clips = (0..101)
        .map(|_| Clip {
            take: "short@one".to_string(),
            duration_ms: None,
            chapter: None,
            boundary: None,
            tint: PaletteId::Dark,
            spotlights: vec![],
            punches: vec![],
            captions: vec![],
            compression: vec![],
            press_rings: true,
        })
        .collect();
    let short_cut = CutManifest {
        schema_version: 1,
        inset: 0.88,
        clips,
    };
    let short_comp = compose(&short_cut, &short_takes).unwrap();
    assert_eq!(short_comp.output.frame_count, 1010);
}

#[test]
fn pacing_defaults_advisory_override_and_strict_policy() {
    let (_, takes) = sample_fixture();
    let mut take = takes.get("studio@example").unwrap().clone();
    take.events = vec![
        EvidenceEvent::WaitStart {
            at: 1000,
            reason: "deploy".to_string(),
        },
        EvidenceEvent::WaitEnd { at: 3000 },
        EvidenceEvent::ProtectStart {
            at: 3500,
            reason: "approval".to_string(),
        },
        EvidenceEvent::ProtectStart {
            at: 4500,
            reason: "verification".to_string(),
        },
        EvidenceEvent::ProtectEnd { at: 5500 },
        EvidenceEvent::ProtectStart {
            at: 6000,
            reason: "outro".to_string(),
        },
    ];

    let prot = protected_windows(&take.events, Some(7000));
    assert_eq!(prot.len(), 3);
    assert_eq!(prot[0].reason, "approval");
    assert_eq!(prot[1].reason, "verification");
    assert_eq!(prot[2].reason, "outro");

    let mut seeded = initial_clip("deploy@take1", &take, None).unwrap();
    assert_eq!(
        seeded.compression,
        vec![CompressionSpan {
            start_ms: 1000,
            end_ms: 3000,
            rate: 4.0
        }]
    );

    // Override across realtime beats succeeds in advisory mode with diagnostic + unconditional 4x badge.
    seeded.compression = vec![CompressionSpan {
        start_ms: 3400,
        end_ms: 5000,
        rate: 4.0,
    }];
    let mut tmap = Takes::new();
    tmap.insert("deploy@take1".to_string(), take.clone());
    let cut = CutManifest {
        schema_version: 1,
        inset: 0.88,
        clips: vec![seeded.clone()],
    };
    let comp = compose(&cut, &tmap).unwrap();
    assert_eq!(comp.diagnostics.len(), 1);
    match &comp.diagnostics[0] {
        CompositionDiagnostic::RealtimeOverride(d) => {
            assert_eq!(d.reasons, vec!["approval", "verification"]);
        }
        other => panic!("unexpected diagnostic: {other:?}"),
    }
    let accel_frame = comp.frame_at(3500.0).unwrap();
    let scene = build_overlay_scene(&accel_frame);
    assert!(scene.speed_badge.is_some());
    assert!(project_overlay_svg(&scene, &SvgProjectionOptions::default()).contains("4×"));

    // Strict pacing rejects compression outside latencyWindows.
    let mut strict_take = take.clone();
    strict_take.policy = Some(PresentationPolicy {
        disclosure: None,
        pacing: Some(PacingPolicy::Strict),
    });
    let mut strict_map = Takes::new();
    strict_map.insert("deploy@take1".to_string(), strict_take);
    let err = validate_cut(&cut, &strict_map).unwrap_err();
    assert!(err.to_string().contains("latency"));
}

#[test]
fn overlay_scene_preserves_studio_invariants_and_id_scoping() {
    let (mut cut, mut takes) = sample_fixture();
    let take = takes.get_mut("studio@example").unwrap();
    take.policy = Some(PresentationPolicy {
        disclosure: Some(DisclosurePolicy {
            text: PREVIEW_LABEL.to_string(),
            tint: Some(PaletteId::Preview),
        }),
        pacing: None,
    });

    // Mandatory disclosure enforced structurally even when evaluate_cut_at is called directly.
    cut.clips[0].boundary = Some("Attempted override".to_string());
    cut.clips[0].tint = PaletteId::Light;
    assert_eq!(
        resolve_presentation(&cut.clips[0], take)
            .boundary
            .as_deref(),
        Some(PREVIEW_LABEL)
    );
    let direct = evaluate_cut_at(&cut, &takes, 0.0).unwrap();
    assert_eq!(direct.boundary.as_deref(), Some(PREVIEW_LABEL));
    assert_eq!(direct.tint, PaletteId::Preview);

    // Now set valid disclosure + opening card with NO subtitle to verify placeholder metrics.
    cut.clips[0].boundary = Some(PREVIEW_LABEL.to_string());
    cut.clips[0].tint = PaletteId::Preview;
    cut.clips[0].chapter = Some(ChapterCard {
        title: "First chapter".to_string(),
        subtitle: None,
        duration_ms: 600,
    });
    cut.clips[0].captions.clear();
    let comp = compose(&cut, &takes).unwrap();

    let opening_frame = comp.frame_at(200.0).unwrap();
    let opening_scene = build_overlay_scene(&opening_frame);
    assert!(opening_scene.opening_card.is_some());
    assert!(
        opening_scene
            .opening_card
            .as_ref()
            .unwrap()
            .subtitle
            .is_none()
    );
    // Placeholder subtitle metrics always populated for Studio's "+ Add subtitle" button.
    assert!(opening_scene.layout_metrics.subtitle.size > 0.0);
    assert!(opening_scene.layout_metrics.subtitle.y > opening_scene.layout_metrics.chapter.y);

    // Multi-instance ID scoping for stage vs. inspector thumbnail.
    let stage_svg = project_overlay_svg(&opening_scene, &SvgProjectionOptions::default());
    let thumb_svg = project_overlay_svg(
        &opening_scene,
        &SvgProjectionOptions::with_prefix("thumbnail"),
    );
    assert!(stage_svg.contains("id=\"opening-wash\""));
    assert!(thumb_svg.contains("id=\"thumbnail-wash\""));
    assert!(!thumb_svg.contains("id=\"opening-wash\""));

    // Video frame with NO caption still populates placeholder caption metrics + spotlight dim mask.
    let video_frame = comp.frame_at(2400.0).unwrap();
    let video_scene = build_overlay_scene(&video_frame);
    assert!(video_scene.caption.is_none());
    assert!(video_scene.layout_metrics.caption.size > 0.0);
    assert!(video_scene.layout_metrics.gutter > 0.0);
    let video_svg = render_overlay(
        &video_frame,
        &SvgProjectionOptions::with_prefix("thumbnail"),
    );
    assert!(video_svg.contains("id=\"thumbnail-product\""));
    assert!(video_svg.contains("id=\"thumbnail-product-spot-mask\""));
    assert!(video_svg.contains("fill=\"black\""));
}

#[test]
fn multi_pane_multi_target_and_still_resize() {
    let (mut cut, mut takes) = sample_fixture();
    let mut panes = BTreeMap::new();
    panes.insert(
        "left".to_string(),
        CodeSurface {
            file: "a.ts".to_string(),
            x: 0.04,
            width: 0.44,
            text_x: Some(0.08),
            char_width: Some(0.005),
            lines: vec![
                CodeLine {
                    line: 10,
                    y: 0.20,
                    height: 0.05,
                    text: Some("export interface Caveats {".to_string()),
                },
                CodeLine {
                    line: 11,
                    y: 0.25,
                    height: 0.05,
                    text: Some("  readonly maxCalls?: number;".to_string()),
                },
            ],
            symbols: vec![CodeSymbol {
                name: "Caveats".to_string(),
                kind: "interface".to_string(),
                start_line: 10,
                end_line: 11,
            }],
        },
    );
    panes.insert(
        "right".to_string(),
        CodeSurface {
            file: "b.ts".to_string(),
            x: 0.52,
            width: 0.44,
            text_x: Some(0.56),
            char_width: Some(0.005),
            lines: vec![CodeLine {
                line: 40,
                y: 0.20,
                height: 0.05,
                text: Some("export interface Capability {".to_string()),
            }],
            symbols: vec![],
        },
    );
    let split = CodeMap::Multi(MultiCodeMap {
        mode: "multi".to_string(),
        panes,
    });
    takes.get_mut("studio@example").unwrap().code = Some(split.clone());

    assert_eq!(code_panes(&split).len(), 2);
    assert_eq!(
        code_surface_for(Some(&split), Some("right")).unwrap().file,
        "b.ts"
    );
    assert_eq!(
        format_line_target(10, 11, None, None, Some("left")),
        "left:lines:10-11"
    );
    assert!(parse_line_target("left:lines:12-10").is_none());

    let tv = add_target(
        &TargetValue::Single("left:lines:10-11".to_string()),
        "right:lines:40",
    );
    assert_eq!(target_list(&tv), vec!["left:lines:10-11", "right:lines:40"]);
    assert_eq!(
        describe_target(&tv, Some(&split)),
        "left · Caveats (L10–11) + right · L40"
    );
    assert_eq!(
        remove_target(&tv, 0),
        Some(TargetValue::Single("right:lines:40".to_string()))
    );
    assert_eq!(
        compact_targets(&["review".to_string(), "review".to_string()]).unwrap(),
        TargetValue::Single("review".to_string())
    );

    let take = takes.get("studio@example").unwrap();
    let view = ProjectionView {
        crop: Rect {
            x: 0.0,
            y: 0.0,
            width: take.media.width() as f64,
            height: take.media.height() as f64,
        },
        viewport: Rect {
            x: 0.0,
            y: 0.0,
            width: 1280.0,
            height: 720.0,
        },
    };
    let hit = hit_test_code_panes(&split, take, view, 0.05 * 1280.0, 0.22 * 720.0).unwrap();
    assert_eq!(hit.pane.as_deref(), Some("left"));
    assert_eq!(hit.cursor.line, 10);

    let resolved = resolve_target(take, &tv, 500.0).unwrap();
    assert_eq!(resolved.regions.len(), 2);

    // Still resize floor & trimming.
    let clip = &mut cut.clips[0];
    clip.compression.clear();
    clip.spotlights = vec![AnchorSpan {
        start_ms: 1000,
        end_ms: 5000,
        target: TargetValue::Single("review".to_string()),
    }];
    clip.punches = vec![AnchorSpan {
        start_ms: 2500,
        end_ms: 6000,
        target: TargetValue::Single("confirm".to_string()),
    }];
    clip.captions = vec![CaptionSpan {
        start_ms: 500,
        end_ms: 4500,
        text: "Narration".to_string(),
    }];
    assert_eq!(still_duration_floor_ms(clip), 2501);
    assert!(resize_still_clip(clip, 2500).is_err());
    resize_still_clip(clip, 4000).unwrap();
    assert_eq!(clip_source_duration_ms(clip, take), 4000);
    assert_eq!(clip.punches[0].end_ms, 4000);

    // Helpers check.
    assert_eq!(
        editable_trim_limits(&cut.clips[0], take, TrackKey::Spotlights, 0).unwrap(),
        cut_studio_core::TrimLimits { min: 0, max: 4000 }
    );
    assert_eq!(
        available_latency(
            &[Interval {
                start_ms: 900,
                end_ms: 2900
            }],
            &[Interval {
                start_ms: 1200,
                end_ms: 2000
            }],
        ),
        vec![
            Interval {
                start_ms: 900,
                end_ms: 1200
            },
            Interval {
                start_ms: 2000,
                end_ms: 2900
            },
        ]
    );
    assert_eq!(
        interval_at_playhead(&cut.clips[0].captions, 1000.0).map(|(i, _)| i),
        Some(0)
    );
    assert_eq!(settled_opening_time(&cut.clips[0]), 0);
    assert_eq!(
        take_markers(take)
            .into_iter()
            .map(|m| m.label)
            .collect::<Vec<_>>(),
        vec!["Prompt", "Approval", "Verified"]
    );
    assert!(box_at(&take.bounds, "review", 0.0).is_some());
    assert!(
        code_range_boxes(
            &code_surface_for(Some(&split), Some("left")).unwrap(),
            &parse_line_target("left:lines:10-11").unwrap(),
        )
        .is_some()
    );
}

#[test]
fn legacy_v1_take_translation() {
    let take = parse_take_files(
        json!({
            "schemaVersion": 1,
            "buildTarget": "internal-preview",
            "vsixSha256": "b".repeat(64),
            "vscodeVersion": "1.150.0",
            "copilotVersion": "0.78",
            "modelId": "example-model",
            "media": "capture.mp4",
            "width": 2560,
            "height": 1440,
            "deviceScaleFactor": 2,
            "durationMs": 333,
            "fps": 30
        }),
        vec![
            json!({ "schemaVersion": 1, "tMs": 50, "event": "latency-start", "meta": { "kind": "model" } }),
            json!({ "schemaVersion": 1, "tMs": 150, "event": "latency-end" }),
            json!({ "schemaVersion": 1, "tMs": 200, "event": "approval-visible" }),
            json!({ "schemaVersion": 1, "tMs": 250, "event": "cdp-click", "meta": { "x": 0.5, "y": 0.5 } }),
            json!({ "schemaVersion": 1, "tMs": 300, "event": "verified" }),
        ],
        vec![json!({ "schemaVersion": 1, "tMs": 0, "boxes": {} })],
        None,
        Some("2026-12-18T00:00:00.000Z"),
    )
    .unwrap();

    assert_eq!(take.schema_version, 2);
    match &take.media {
        Media::Video(v) => {
            assert_eq!(v.frame_count, 10);
            assert_eq!(v.scale, MediaScale::Two);
        }
        _ => panic!("expected video"),
    }
    assert_eq!(
        take.policy
            .as_ref()
            .unwrap()
            .disclosure
            .as_ref()
            .unwrap()
            .text,
        PREVIEW_LABEL
    );
    assert_eq!(
        take_markers(&take)
            .into_iter()
            .map(|m| m.label)
            .collect::<Vec<_>>(),
        vec!["Approval", "Verified"]
    );
}

#[test]
fn geist_skrifa_hvar_metrics_match_parley_shaping() {
    use parley::{FontContext, FontFamily, FontWeight, LayoutContext, StyleProperty};
    use std::borrow::Cow;

    let mut font_cx = FontContext::new();
    let ttf = cut_studio_core::font_metrics::geist_ttf_bytes().to_vec();
    font_cx.collection.register_fonts(ttf.into(), None);
    let mut layout_cx: LayoutContext<[u8; 4]> = LayoutContext::new();

    let samples = [
        (
            "Internal preview · Not in Marketplace",
            18.0_f32,
            550.0_f32,
            0.0_f32,
        ),
        ("Shape pacing and focus in Studio", 46.0, 630.0, -0.025),
        ("Record a clean take once", 38.0, 450.0, -0.025),
        (
            "Adjust spotlights, captions, and 4x idle compression without re-recording.",
            24.0,
            430.0,
            0.0,
        ),
        ("4×", 18.0, 550.0, 0.0),
    ];

    // Confirm variable HVAR advances genuinely differ between weight 430 and weight 630.
    let w430 = GeistMetrics::measure_px("Shape pacing and focus in Studio", 46.0, 430.0, -0.025);
    let w630 = GeistMetrics::measure_px("Shape pacing and focus in Studio", 46.0, 630.0, -0.025);
    assert!(
        w630 > w430 + 2.0,
        "expected HVAR weight 630 ({w630:.2}px) > weight 430 ({w430:.2}px)"
    );

    for (text, size, weight, tracking_em) in samples {
        let mut builder = layout_cx.ranged_builder(&mut font_cx, text, 1.0, false);
        builder.push_default(StyleProperty::FontFamily(FontFamily::named("Geist")));
        builder.push_default(StyleProperty::FontSize(size));
        builder.push_default(StyleProperty::FontWeight(FontWeight::new(weight)));
        if tracking_em != 0.0 {
            builder.push_default(StyleProperty::LetterSpacing(tracking_em * size));
        }
        let mut parley_layout = builder.build(text);
        parley_layout.break_all_lines(None);
        let parley_w = f64::from(parley_layout.width());
        let skrifa_w = GeistMetrics::measure_px(text, f64::from(size), weight, tracking_em);
        let rel_diff = (skrifa_w - parley_w).abs() / parley_w.max(1.0);
        println!(
            "Geist wght={weight} size={size}: skrifa={skrifa_w:.2}px parley={parley_w:.2}px diff={:.2}%",
            rel_diff * 100.0
        );
        // Without GPOS kerning pairs, unkerned HVAR advances should track parley within ~2%.
        assert!(
            rel_diff < 0.03,
            "skrifa ({skrifa_w:.2}px) drifted from parley ({parley_w:.2}px) by {:.2}% for {text:?}",
            rel_diff * 100.0
        );
    }

    // Keep Cow import clean if needed later.
    let _ = Cow::Borrowed("ok");
}

#[test]
fn timeline_source_output_roundtrip_and_layout() {
    let (mut cut, takes) = sample_fixture();
    let clip = &mut cut.clips[0];
    clip.chapter = Some(ChapterCard {
        title: "One".to_string(),
        subtitle: None,
        duration_ms: 500,
    });
    clip.compression = vec![
        CompressionSpan {
            start_ms: 900,
            end_ms: 1300,
            rate: 4.0,
        },
        CompressionSpan {
            start_ms: 1700,
            end_ms: 2900,
            rate: 4.0,
        },
    ];
    let mut second = clip.clone();
    second.chapter = Some(ChapterCard {
        title: "Two".to_string(),
        subtitle: None,
        duration_ms: 800,
    });
    cut.clips.push(second);
    validate_cut(&cut, &takes).unwrap();

    for source in [
        0.0, 900.0, 1003.0, 1500.0, 1700.0, 2100.25, 2900.0, 4200.0, 6999.0,
    ] {
        let out_t = source_to_output(&cut.clips[0], source);
        let frame = evaluate_cut_at(&cut, &takes, out_t).unwrap();
        assert!((frame.source_ms - source).abs() < 1e-6);
    }
    assert!((layout(&cut, &takes).unwrap().duration_ms - 12900.0).abs() < 1e-6);
    assert!(evaluate_cut_at(&cut, &takes, -1.0).is_err());

    // Multi-chapter outline state progression.
    let c0 = evaluate_cut_at(&cut, &takes, 200.0).unwrap();
    let toc0 = c0.toc.unwrap();
    assert_eq!(toc0[0].state, ChapterState::Current);
    assert_eq!(toc0[1].state, ChapterState::Upcoming);

    let c1 = evaluate_cut_at(&cut, &takes, 6500.0).unwrap();
    let toc1 = c1.toc.unwrap();
    assert_eq!(toc1[0].state, ChapterState::Done);
    assert_eq!(toc1[1].state, ChapterState::Current);

    let _ = BoundFrame {
        t_ms: 0,
        boxes: BTreeMap::new(),
    };
}

#[test]
fn configurable_speed_presets_exact_ticks_and_json_compat() {
    let (mut cut, takes) = sample_fixture();
    let take = takes.get("studio@example").unwrap();

    // Odd-millisecond 8× and 1.5× spans remain exact integer ticks under 24 ticks/ms.
    let clip = &mut cut.clips[0];
    clip.chapter = None;
    clip.compression = vec![
        CompressionSpan {
            start_ms: 100,
            end_ms: 700, // 600ms at 1.5× -> 400ms output (saves 200ms = 4800 ticks)
            rate: 1.5,
        },
        CompressionSpan {
            start_ms: 1000,
            end_ms: 1001, // 1ms at 8× -> 3 ticks (saves 21 ticks)
            rate: 8.0,
        },
    ];
    cut.normalize().unwrap();

    let comp = compose(&cut, &takes).unwrap();
    let expected_ticks = 7000 * 24 - 600 * 8 - 21;
    assert_eq!(comp.duration_ticks, expected_ticks);

    // JSON serializes integer rates as integers and 1.5 as 1.5, and reads both back cleanly.
    let json = serde_json::to_string(&cut).unwrap();
    assert!(json.contains("\"rate\":1.5"));
    assert!(json.contains("\"rate\":8}"));
    let reparsed: CutManifest = serde_json::from_str(&json).unwrap();
    assert_eq!(reparsed, cut);

    // Stage speed badge formats fractional and integer rates without trailing `.0`.
    let f_15 = comp.frame_at(200.0).unwrap();
    assert_eq!(f_15.rate, 1.5);
    let svg_15 = project_overlay_svg(
        &build_overlay_scene(&f_15),
        &SvgProjectionOptions::default(),
    );
    assert!(svg_15.contains("1.5×"));

    let f_8 = comp.frame_at(800.05).unwrap();
    assert_eq!(f_8.rate, 8.0);
    let svg_8 = project_overlay_svg(&build_overlay_scene(&f_8), &SvgProjectionOptions::default());
    assert!(svg_8.contains("8×"));

    // Unsupported rates fail validation.
    let mut bad = cut.clone();
    bad.clips[0].compression = vec![CompressionSpan {
        start_ms: 100,
        end_ms: 500,
        rate: 5.0,
    }];
    assert!(bad.normalize().is_err());

    // Trim limits still enforce strict pacing windows while allowing any preset rate.
    let _ = editable_trim_limits(&cut.clips[0], take, TrackKey::Compression, 0).unwrap();
}

#[test]
fn overlapping_spotlights_share_max_opacity_veil_and_full_trim_range() {
    let (mut cut, takes) = sample_fixture();
    let take = takes.get("studio@example").unwrap();

    let clip = &mut cut.clips[0];
    clip.chapter = None;
    clip.compression.clear();
    clip.spotlights = vec![
        AnchorSpan {
            start_ms: 1000,
            end_ms: 3000,
            target: TargetValue::Single("review".to_string()),
        },
        AnchorSpan {
            start_ms: 2000,
            end_ms: 4000,
            target: TargetValue::Single("confirm".to_string()),
        },
    ];
    cut.normalize().unwrap();

    // Overlapping spotlights can trim across the full clip duration.
    assert_eq!(
        editable_trim_limits(&cut.clips[0], take, TrackKey::Spotlights, 0).unwrap(),
        TrimLimits { min: 0, max: 7000 }
    );
    assert_eq!(
        editable_trim_limits(&cut.clips[0], take, TrackKey::Spotlights, 1).unwrap(),
        TrimLimits { min: 0, max: 7000 }
    );

    let comp = compose(&cut, &takes).unwrap();

    // During staggered fade-in of spotlight B (t = 2050ms), spotlight A is at full 1.0
    // so the shared veil stays steady at max(1.0, op_B) = 1.0 while B has its own partial opacity.
    let stagger = comp.frame_at(2050.0).unwrap();
    assert_eq!(stagger.spotlight_opacity, 1.0);
    let active = stagger.active_spotlights.as_ref().unwrap();
    assert_eq!(active.len(), 2);
    assert_eq!(active[0].opacity, 1.0);
    assert!(active[1].opacity > 0.0 && active[1].opacity < 1.0);

    let scene = build_overlay_scene(&stagger);
    let spot = scene.spotlight.as_ref().unwrap();
    assert_eq!(spot.opacity, 1.0);
    assert_eq!(spot.focuses.len(), 2);
    assert_eq!(spot.focus_opacities.len(), 2);
    assert_eq!(spot.focus_opacities[0], 1.0);
    assert!(spot.focus_opacities[1] > 0.0 && spot.focus_opacities[1] < 1.0);

    // Out-of-order starts still fail validation.
    let mut unordered = cut.clone();
    unordered.clips[0].spotlights.reverse();
    assert!(unordered.normalize().is_err());
}

#[test]
fn frame_at_settled_renders_active_intervals_at_full_strength_on_boundaries() {
    let (mut cut, takes) = sample_fixture();
    let clip = &mut cut.clips[0];
    clip.chapter = Some(ChapterCard {
        title: "Intro".to_string(),
        subtitle: None,
        duration_ms: 600,
    });
    clip.compression.clear();
    clip.captions = vec![CaptionSpan {
        start_ms: 1000,
        end_ms: 3000,
        text: "Simultaneous beat".to_string(),
    }];
    clip.spotlights = vec![
        AnchorSpan {
            start_ms: 1000,
            end_ms: 3000,
            target: TargetValue::Single("review".to_string()),
        },
        AnchorSpan {
            start_ms: 1000,
            end_ms: 3000,
            target: TargetValue::Single("confirm".to_string()),
        },
    ];
    clip.punches = vec![AnchorSpan {
        start_ms: 1000,
        end_ms: 3000,
        target: TargetValue::Single("confirm".to_string()),
    }];
    cut.normalize().unwrap();

    let comp = compose(&cut, &takes).unwrap();

    // Opening card start (output_ms = 0): playback fades in from 0, settled renders at 1.
    let opening_play = comp.frame_at(0.0).unwrap();
    let opening_settled = comp.frame_at_settled(0.0).unwrap();
    assert_eq!(opening_play.chapter_opacity, 0.0);
    assert_eq!(opening_settled.chapter_opacity, 1.0);

    // Exact startMs of simultaneous spotlights, caption, and punch-in (output_ms = 1600):
    let beat_play = comp.frame_at(1600.0).unwrap();
    let beat_settled = comp.frame_at_settled(1600.0).unwrap();
    assert_eq!(beat_play.spotlight_opacity, 0.0);
    assert_eq!(beat_play.caption_opacity, 0.0);
    assert_eq!(beat_settled.spotlight_opacity, 1.0);
    assert_eq!(beat_settled.caption_opacity, 1.0);
    assert_eq!(beat_settled.caption_offset_y, 0.0);
    let settled_spots = beat_settled.active_spotlights.as_ref().unwrap();
    assert_eq!(settled_spots.len(), 2);
    assert!(settled_spots.iter().all(|s| s.opacity == 1.0));
    assert!(beat_settled.crop.width < beat_play.crop.width);

    // At endMs (half-open), neither mode activates the finished intervals.
    let after_settled = comp.frame_at_settled(3600.0).unwrap();
    assert_eq!(after_settled.spotlight_opacity, 0.0);
    assert_eq!(after_settled.caption_opacity, 0.0);
    assert!(after_settled.active_spotlights.is_none());
}

#[test]
fn speed_boundaries_resolve_on_exact_tick_clock() {
    let (mut cut, takes) = sample_fixture();
    let clip = &mut cut.clips[0];
    clip.chapter = None;
    // 87ms * 24 ticks/ms + (565 - 87)ms * 4 ticks/ms = 2088 + 1912 = 4000 ticks = frame 5 exactly.
    clip.compression = vec![CompressionSpan {
        start_ms: 87,
        end_ms: 565,
        rate: 6.0,
    }];
    cut.normalize().unwrap();

    let comp = compose(&cut, &takes).unwrap();
    let f4 = comp.frame_at_index(4).unwrap();
    assert_eq!(f4.rate, 6.0);
    assert!(f4.accelerated);

    let f5 = comp.frame_at_index(5).unwrap();
    assert_eq!(f5.source_ms, 565.0);
    assert_eq!(f5.rate, 1.0);
    assert!(!f5.accelerated);

    // Millisecond round-trip at the repeating-decimal frame timestamp (500/3 ms) agrees too.
    let f5_ms = comp.frame_at(4000.0 / 24.0).unwrap();
    assert_eq!(f5_ms.source_ms, 565.0);
    assert_eq!(f5_ms.rate, 1.0);
    assert!(!f5_ms.accelerated);
}
