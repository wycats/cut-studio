use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cut_studio_cli::config::{
    EnvOverrides, VscodeProfileConfig, VscodeStageConfig, VsixRequirement, find_config_file,
    load_project_config_with_env, resolve_project_paths_with_env,
};
use cut_studio_cli::ipc::{
    AbortMessage, CommitMessage, EvidenceMessage, FrameMessage, HelloMessage, IpcMessage,
    PROTOCOL_VERSION, ResultMessage, SnapshotHeader, SnapshotMessage, StageHandleConfig,
    VideoStartMessage, read_ipc_message, write_ipc_message,
};
use cut_studio_cli::project::{
    ProjectStore, init_cut, list_takes_in_root, load_take_from_root, select_default_take_pins,
};
use cut_studio_cli::record::{
    RecordCommandOptions, RecordSupervisionContext, run_record_command, supervise_record_connection,
};
use cut_studio_cli::stage::{
    BoxFuture, BusyLock, InstalledExtension, StageHandle, StageHost, StageInspection, StageManager,
    StageOpenOptions, assert_user_data_socket_path, configure_settings, default_stage_settings,
    hash_vsix, read_vsix_package_json, stage_environment, validate_vsix_manifest,
    warm_do_not_disturb_cdp,
};
use cut_studio_cli::studio::start_studio;
use cut_studio_core::{
    BoundFrame, DisclosurePolicy, EvidenceEvent, Media, MediaScale, PacingPolicy, PaletteId,
    PresentationPolicy, ProducerInfo, Rect, StillFile,
};
use cut_studio_media::{EncoderBackend, Mp4Source};
use futures_util::{SinkExt, StreamExt};
use indexmap::IndexMap;
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;

fn minimal_png_bytes(width: u32, height: u32, rgba: [u8; 4]) -> Vec<u8> {
    // Encode a valid uncompressed/deflated RGBA PNG using minimal zlib (via zip's flate2 or raw stored deflate).
    // Even simpler: use tiny-skia/png via cut-studio-media? No, build a valid 8-bit RGBA PNG with stored zlib blocks!
    fn crc32(data: &[u8]) -> u32 {
        let mut crc = 0xFFFF_FFFFu32;
        for &byte in data {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
            }
        }
        !crc
    }

    fn adler32(data: &[u8]) -> u32 {
        let mut s1 = 1u32;
        let mut s2 = 0u32;
        for &b in data {
            s1 = (s1 + u32::from(b)) % 65521;
            s2 = (s2 + s1) % 65521;
        }
        (s2 << 16) | s1
    }

    fn chunk(kind: &[u8; 4], data: &[u8], out: &mut Vec<u8>) {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(data);
        let mut crc_input = Vec::with_capacity(4 + data.len());
        crc_input.extend_from_slice(kind);
        crc_input.extend_from_slice(data);
        out.extend_from_slice(&crc32(&crc_input).to_be_bytes());
    }

    let mut row = Vec::with_capacity(1 + width as usize * 4);
    row.push(0); // filter type None
    for _ in 0..width {
        row.extend_from_slice(&rgba);
    }
    let mut raw = Vec::with_capacity(height as usize * row.len());
    for _ in 0..height {
        raw.extend_from_slice(&row);
    }

    // Wrap raw scanlines in stored zlib blocks (max 65535 bytes per block).
    let mut zlib = Vec::with_capacity(raw.len() + 32);
    zlib.push(0x78);
    zlib.push(0x01);
    let mut offset = 0;
    while offset < raw.len() {
        let remaining = raw.len() - offset;
        let block_len = remaining.min(65535);
        let is_final = offset + block_len == raw.len();
        zlib.push(u8::from(is_final));
        let len_u16 = block_len as u16;
        zlib.extend_from_slice(&len_u16.to_le_bytes());
        zlib.extend_from_slice(&(!len_u16).to_le_bytes());
        zlib.extend_from_slice(&raw[offset..offset + block_len]);
        offset += block_len;
    }
    zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

    let mut png = Vec::new();
    png.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]);
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.push(8); // bit depth
    ihdr.push(6); // RGBA
    ihdr.push(0); // compression
    ihdr.push(0); // filter
    ihdr.push(0); // interlace
    chunk(b"IHDR", &ihdr, &mut png);
    chunk(b"IDAT", &zlib, &mut png);
    chunk(b"IEND", &[], &mut png);
    png
}

async fn send_http_request(
    port: u16,
    raw_request: &str,
) -> (u16, BTreeMap<String, String>, Vec<u8>) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    stream.write_all(raw_request.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();

    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.unwrap();

    let split = buf.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let header_str = std::str::from_utf8(&buf[..split]).unwrap();
    let mut lines = header_str.lines();
    let status_line = lines.next().unwrap();
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();

    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let body = buf[split + 4..].to_vec();
    (status, headers, body)
}

#[test]
fn config_discovery_validation_and_precedence() {
    let tmp = TempDir::new().unwrap();
    fs::create_dir(tmp.path().join(".git")).unwrap();

    let nested = tmp.path().join("packages/demo/sub");
    fs::create_dir_all(&nested).unwrap();

    // 1. Legacy cut-studio.config.ts produces migration diagnostic instead of silent zero-config.
    let legacy_path = tmp.path().join("cut-studio.config.ts");
    fs::write(&legacy_path, "export default {};\n").unwrap();
    let err = find_config_file(&nested).unwrap_err().to_string();
    assert!(
        err.contains("cut-studio.toml"),
        "expected migration hint to cut-studio.toml, got: {err}"
    );
    fs::remove_file(&legacy_path).unwrap();

    // 2. Valid cut-studio.toml with IndexMap scene order, profile policy, and scene policy.
    let toml_content = r#"
root = "./.takes"
default_cut = "release-tour"
fixtures_dir = "./fixtures"

[producer]
name = "acme-demo"
version = "1.2.3"

[stage.vscode]
storage_root = "~/.cache/acme-stage"

[stage.vscode.profiles.internal-preview]
default_port = 9323
build_scope = "internal-preview"
proposed_api_extensions = ["acme.ext"]
vsix = { name = "acme-ext", publisher = "acme-preview", version = "1.2." }

[stage.vscode.profiles.internal-preview.policy.disclosure]
text = "Internal preview · Not in Marketplace"
tint = "preview"

[scenes.second-scene]
file = "./scenes/second.ts"

[scenes.first-scene]
file = "./scenes/first.ts"
profile = "internal-preview"
fixture = "linked"
rehearse = true

[scenes.first-scene.policy]
pacing = "strict"
"#;
    let config_path = tmp.path().join("cut-studio.toml");
    fs::write(&config_path, toml_content).unwrap();

    let loaded = load_project_config_with_env(None, &nested, &EnvOverrides::default()).unwrap();
    assert_eq!(loaded.config_path.as_deref(), Some(config_path.as_path()));
    assert_eq!(loaded.scene_order(), vec!["second-scene", "first-scene"]);

    // Precedence checks: --root > CUT_STUDIO_ROOT > config.root > cwd.
    let env_root = EnvOverrides {
        root: Some("env-takes".into()),
        cut: Some("env-cut".into()),
        ..EnvOverrides::default()
    };
    let resolved_env =
        resolve_project_paths_with_env(&loaded, None, None, &nested, &env_root).unwrap();
    assert_eq!(resolved_env.root, nested.join("env-takes"));
    assert_eq!(resolved_env.default_cut, "env-cut");

    let resolved_cli = resolve_project_paths_with_env(
        &loaded,
        Some("cli-takes"),
        Some("cli-cut"),
        &nested,
        &env_root,
    )
    .unwrap();
    assert_eq!(resolved_cli.root, nested.join("cli-takes"));
    assert_eq!(resolved_cli.default_cut, "cli-cut");

    let resolved_cfg =
        resolve_project_paths_with_env(&loaded, None, None, &nested, &EnvOverrides::default())
            .unwrap();
    assert_eq!(resolved_cfg.root, tmp.path().join("./.takes"));
    assert_eq!(resolved_cfg.fixtures_dir, tmp.path().join("./fixtures"));
    assert_eq!(resolved_cfg.default_cut, "release-tour");

    // 3. Reject unknown fields (`defaultCut`).
    let bad_unknown = tmp.path().join("unknown.toml");
    fs::write(&bad_unknown, "defaultCut = \"foo\"\n").unwrap();
    let err = load_project_config_with_env(
        Some(bad_unknown.to_str().unwrap()),
        tmp.path(),
        &EnvOverrides::default(),
    )
    .unwrap_err()
    .to_string();
    assert!(err.contains("unknown field"), "unexpected error: {err}");

    // 4. Reject policy redeclaration conflict between profile and scene.
    let bad_policy = tmp.path().join("conflict.toml");
    fs::write(
        &bad_policy,
        r#"
[stage.vscode.profiles.preview]
default_port = 9323

[stage.vscode.profiles.preview.policy.disclosure]
text = "Preview"
tint = "preview"

[scenes.demo]
file = "./demo.ts"
profile = "preview"

[scenes.demo.policy.disclosure]
text = "Override attempt"
"#,
    )
    .unwrap();
    let err = load_project_config_with_env(
        Some(bad_policy.to_str().unwrap()),
        tmp.path(),
        &EnvOverrides::default(),
    )
    .unwrap_err()
    .to_string();
    assert!(
        err.contains("policy.disclosure"),
        "expected policy.disclosure conflict, got: {err}"
    );

    // 5. Reject unknown profile with configured list.
    let bad_profile = tmp.path().join("bad-profile.toml");
    fs::write(
        &bad_profile,
        r#"
[stage.vscode.profiles.internal-preview]
default_port = 9323

[scenes.demo]
file = "./demo.ts"
profile = "internal"
"#,
    )
    .unwrap();
    let err = load_project_config_with_env(
        Some(bad_profile.to_str().unwrap()),
        tmp.path(),
        &EnvOverrides::default(),
    )
    .unwrap_err()
    .to_string();
    assert!(err.contains("internal-preview"), "unexpected error: {err}");
}

#[tokio::test]
async fn zero_config_cli_validate_takes_cut_init_export_and_legacy_v1() {
    let tmp = TempDir::new().unwrap();
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_cut-studio"));

    // 1. Zero-config `validate example` and `takes --sample` work with no config or files on disk.
    let out = std::process::Command::new(&bin)
        .current_dir(tmp.path())
        .args(["validate", "example"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "validate failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout.contains("Valid cut \"example\": 1 clip(s), 165 frames"),
        "unexpected validate output: {stdout}"
    );

    let out = std::process::Command::new(&bin)
        .current_dir(tmp.path())
        .args(["takes", "--sample"])
        .output()
        .unwrap();
    assert!(out.status.success());
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("studio@example"));

    // 2. Zero-config native `export example --out ...` produces valid MP4 + WebVTT sidecar.
    let mp4_out = tmp.path().join("out/example.mp4");
    let vtt_out = tmp.path().join("out/example.vtt");
    let out = std::process::Command::new(&bin)
        .current_dir(tmp.path())
        .args(["export", "example", "--out", mp4_out.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "export failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(mp4_out.is_file());
    assert!(vtt_out.is_file());
    let vtt_text = fs::read_to_string(&vtt_out).unwrap();
    assert!(vtt_text.starts_with("WEBVTT"));

    let mp4_src = Mp4Source::open(&mp4_out).unwrap();
    assert_eq!(mp4_src.info().width, 1280);
    assert_eq!(mp4_src.info().height, 720);
    assert_eq!(mp4_src.info().frame_count, 165);

    // 3. Read-only legacy v1 `provenance.json` take loading + `cut init` + `--force`.
    let v1_dir = tmp.path().join("takes/legacy-demo/take-1");
    fs::create_dir_all(&v1_dir).unwrap();
    fs::write(
        v1_dir.join("provenance.json"),
        serde_json::to_string_pretty(&json!({
            "schemaVersion": 1,
            "buildTarget": "internal-preview",
            "vsixSha256": "a".repeat(64),
            "vscodeVersion": "1.100.0",
            "copilotVersion": "0.25.0",
            "modelId": "claude-sonnet",
            "media": "capture.svg",
            "width": 1280,
            "height": 720,
            "deviceScaleFactor": 2,
            "durationMs": 3000,
            "fps": 30
        }))
        .unwrap(),
    )
    .unwrap();
    fs::write(v1_dir.join("events.jsonl"), "").unwrap();
    fs::write(
        v1_dir.join("bounds.jsonl"),
        "{\"schemaVersion\":1,\"tMs\":0,\"boxes\":{}}\n",
    )
    .unwrap();
    fs::write(
        v1_dir.join("capture.svg"),
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><rect width="1280" height="720" fill="#111"/></svg>"##,
    )
    .unwrap();

    let (loaded_v1, _) = load_take_from_root(tmp.path(), "legacy-demo@take-1").unwrap();
    assert_eq!(
        loaded_v1
            .policy
            .as_ref()
            .and_then(|p| p.disclosure.as_ref())
            .map(|d| d.tint),
        Some(Some(PaletteId::Preview))
    );
    let listed = list_takes_in_root(tmp.path(), false).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].pin, "legacy-demo@take-1");

    let selected = select_default_take_pins(tmp.path(), &[]).unwrap();
    assert_eq!(selected, vec!["legacy-demo@take-1"]);

    let init_res = init_cut(tmp.path(), "demo-cut", &[], &[], false).unwrap();
    assert_eq!(init_res.pins, vec!["legacy-demo@take-1"]);
    assert!(init_res.path.is_file());

    // Without --force fails; with --force succeeds.
    assert!(init_cut(tmp.path(), "demo-cut", &[], &[], false).is_err());
    init_cut(tmp.path(), "demo-cut", &[], &[], true).unwrap();
}

#[tokio::test]
async fn studio_http_server_security_etag_conflict_and_range_support() {
    let tmp = TempDir::new().unwrap();
    let store = ProjectStore::open(tmp.path(), "example", &[], &[]).unwrap();
    let server = start_studio(store, 0).await.unwrap();
    let port = server.port;
    let host = format!("127.0.0.1:{port}");

    // 1. Reject disallowed Host and disallowed Origin.
    let (status, headers, _) = send_http_request(
        port,
        "GET /api/project HTTP/1.1\r\nHost: evil.com\r\nConnection: close\r\n\r\n",
    )
    .await;
    assert_eq!(status, 403);
    assert_eq!(
        headers.get("x-content-type-options").map(String::as_str),
        Some("nosniff")
    );
    assert_eq!(
        headers
            .get("cross-origin-resource-policy")
            .map(String::as_str),
        Some("same-origin")
    );

    let (status, _, _) = send_http_request(
        port,
        &format!(
            "GET /api/project HTTP/1.1\r\nHost: {host}\r\nOrigin: http://evil.com\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(status, 403);

    // Accept *.localhost host & origin.
    let (status, _, _) = send_http_request(
        port,
        &format!(
            "GET /api/takes HTTP/1.1\r\nHost: demo.localhost:{port}\r\nOrigin: http://demo.localhost:{port}\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(status, 200);

    // 2. Embedded static assets including `/geist.woff2` and both WASM aliases.
    for (route, expected_ct) in [
        ("/", "text/html; charset=utf-8"),
        ("/studio.css", "text/css"),
        ("/studio.js", "text/javascript"),
        ("/geist.woff2", "font/woff2"),
        ("/cut_studio_wasm_bg.wasm", "application/wasm"),
        ("/cut-studio-core.wasm", "application/wasm"),
    ] {
        let (status, headers, body) = send_http_request(
            port,
            &format!("GET {route} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"),
        )
        .await;
        assert_eq!(status, 200, "route {route} failed");
        assert_eq!(
            headers.get("content-type").map(String::as_str),
            Some(expected_ct)
        );
        assert!(!body.is_empty(), "route {route} returned empty body");
    }

    // 3. GET /api/project ETag + If-None-Match 304.
    let (status, headers, body) = send_http_request(
        port,
        &format!("GET /api/project HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"),
    )
    .await;
    assert_eq!(status, 200);
    let etag = headers.get("etag").unwrap().clone();
    assert_eq!(etag.len(), 18); // `"<16 hex>"`
    let project: Value = serde_json::from_slice(&body).unwrap();
    let cut = project.get("cut").unwrap().clone();

    let (status, _, _) = send_http_request(
        port,
        &format!(
            "GET /api/project HTTP/1.1\r\nHost: {host}\r\nIf-None-Match: {etag}\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(status, 304);

    // 4. PUT /api/cut requires Origin + application/json, enforces If-Match 409 Conflict.
    let mut updated_cut = cut.clone();
    updated_cut["inset"] = json!(0.9);
    let cut_json = serde_json::to_string(&updated_cut).unwrap();

    // Missing Origin -> 403.
    let (status, _, _) = send_http_request(
        port,
        &format!(
            "PUT /api/cut HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{cut_json}",
            cut_json.len()
        ),
    )
    .await;
    assert_eq!(status, 403);

    // Valid save -> 200 with new ETag.
    let (status, headers, _) = send_http_request(
        port,
        &format!(
            "PUT /api/cut HTTP/1.1\r\nHost: {host}\r\nOrigin: http://{host}\r\nContent-Type: application/json\r\nIf-Match: {etag}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{cut_json}",
            cut_json.len()
        ),
    )
    .await;
    assert_eq!(status, 200);
    let new_etag = headers.get("etag").unwrap().clone();
    assert_ne!(new_etag, etag);

    // Stale If-Match -> 409 Conflict returning current cut + revision.
    let (status, _, body) = send_http_request(
        port,
        &format!(
            "PUT /api/cut HTTP/1.1\r\nHost: {host}\r\nOrigin: http://{host}\r\nContent-Type: application/json\r\nIf-Match: {etag}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{cut_json}",
            cut_json.len()
        ),
    )
    .await;
    assert_eq!(status, 409);
    let conflict: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(conflict["cut"]["inset"], json!(0.9));
    assert_eq!(
        format!("\"{}\"", conflict["revision"].as_str().unwrap()),
        new_etag
    );

    // 5. GET /media/studio%40example with Range 206 + immutable cache + 416.
    let (status, headers, body) = send_http_request(
        port,
        &format!(
            "GET /media/studio%40example HTTP/1.1\r\nHost: {host}\r\nRange: bytes=0-63\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(status, 206);
    assert_eq!(body.len(), 64);
    assert_eq!(
        headers.get("cache-control").map(String::as_str),
        Some("private, max-age=3600, immutable")
    );
    assert!(
        headers
            .get("content-range")
            .unwrap()
            .starts_with("bytes 0-63/")
    );

    let (status, _, _) = send_http_request(
        port,
        &format!(
            "GET /media/studio%40example HTTP/1.1\r\nHost: {host}\r\nRange: bytes=99999999-\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(status, 416);

    // 6. Streamed disk-backed media spanning multiple 64 KiB chunks (full GET + partial Range).
    let big_dir = tmp.path().join("takes/big/take-1");
    fs::create_dir_all(&big_dir).unwrap();
    let big_svg = format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"640\" height=\"360\"><!-- {} --></svg>",
        "0123456789abcdef".repeat(13_000)
    );
    assert!(big_svg.len() > 192 * 1024);
    fs::write(big_dir.join("capture.svg"), &big_svg).unwrap();
    fs::write(
        big_dir.join("take.json"),
        serde_json::to_string_pretty(&json!({
            "schemaVersion": 2,
            "media": {
                "kind": "still",
                "file": "capture.svg",
                "width": 640,
                "height": 360,
                "scale": 1,
                "durationMs": 2000
            },
            "provenance": {}
        }))
        .unwrap(),
    )
    .unwrap();
    fs::write(big_dir.join("events.jsonl"), "").unwrap();
    fs::write(big_dir.join("bounds.jsonl"), "{\"tMs\":0,\"boxes\":{}}\n").unwrap();

    let (status, headers, body) = send_http_request(
        port,
        &format!("GET /media/big%40take-1 HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        headers.get("content-length").map(String::as_str),
        Some(big_svg.len().to_string().as_str())
    );
    assert_eq!(body, big_svg.as_bytes());

    let (status, headers, body) = send_http_request(
        port,
        &format!(
            "GET /media/big%40take-1 HTTP/1.1\r\nHost: {host}\r\nRange: bytes=1000-150999\r\nConnection: close\r\n\r\n"
        ),
    )
    .await;
    assert_eq!(status, 206);
    assert_eq!(body.len(), 150_000);
    assert_eq!(
        headers.get("content-range").map(String::as_str),
        Some(format!("bytes 1000-150999/{}", big_svg.len()).as_str())
    );
    assert_eq!(body, &big_svg.as_bytes()[1000..=150_999]);

    server.close().await;
}

struct FakeStageHost {
    running_pids: Mutex<Vec<u32>>,
    browser_path: Mutex<Option<String>>,
    installed: Mutex<Vec<PathBuf>>,
    warmed: Mutex<Vec<String>>,
    vsix_req: Option<VsixRequirement>,
}

impl FakeStageHost {
    fn new(vsix_req: Option<VsixRequirement>) -> Self {
        Self {
            running_pids: Mutex::new(Vec::new()),
            browser_path: Mutex::new(Some("/devtools/browser/test-id-123".into())),
            installed: Mutex::new(Vec::new()),
            warmed: Mutex::new(Vec::new()),
            vsix_req,
        }
    }
}

impl StageHost for FakeStageHost {
    fn install<'a>(
        &'a self,
        _profile: &'a str,
        _args: &'a [String],
        vsix_path: &'a Path,
    ) -> BoxFuture<'a, cut_studio_cli::error::Result<()>> {
        Box::pin(async move {
            if let Some(ref req) = self.vsix_req {
                let manifest = read_vsix_package_json(vsix_path)?;
                validate_vsix_manifest(&manifest, req, vsix_path)?;
            }
            self.installed.lock().unwrap().push(vsix_path.to_path_buf());
            Ok(())
        })
    }

    fn launch<'a>(
        &'a self,
        _args: &'a [String],
        _port: u16,
    ) -> BoxFuture<'a, cut_studio_cli::error::Result<u32>> {
        Box::pin(async move {
            self.running_pids.lock().unwrap().push(4242);
            Ok(4242)
        })
    }

    fn running<'a>(
        &'a self,
        pid: u32,
        _user_data: &'a Path,
    ) -> BoxFuture<'a, cut_studio_cli::error::Result<bool>> {
        Box::pin(async move { Ok(self.running_pids.lock().unwrap().contains(&pid)) })
    }

    fn endpoint<'a>(&'a self, _url: &'a str) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move { self.browser_path.lock().unwrap().clone() })
    }

    fn stop<'a>(&'a self, pid: u32) -> BoxFuture<'a, cut_studio_cli::error::Result<()>> {
        Box::pin(async move {
            self.running_pids.lock().unwrap().retain(|&p| p != pid);
            Ok(())
        })
    }

    fn warm<'a>(
        &'a self,
        handle: &'a StageHandle,
    ) -> BoxFuture<'a, cut_studio_cli::error::Result<()>> {
        Box::pin(async move {
            self.warmed.lock().unwrap().push(handle.profile.clone());
            Ok(())
        })
    }

    fn inspect<'a>(
        &'a self,
        _extensions_dir: &'a Path,
    ) -> BoxFuture<'a, cut_studio_cli::error::Result<StageInspection>> {
        Box::pin(async move {
            Ok(StageInspection {
                vscode_version: "1.100.0".into(),
                extensions: vec![InstalledExtension {
                    id: "acme-preview.acme-ext".into(),
                    version: "1.2.3".into(),
                }],
                bundled_extensions: None,
            })
        })
    }
}

fn create_test_vsix(path: &Path, name: &str, publisher: &str, version: &str) {
    let file = fs::File::create(path).unwrap();
    let mut writer = zip::ZipWriter::new(file);
    let opts = zip::write::SimpleFileOptions::default();
    writer.start_file("extension/package.json", opts).unwrap();
    let body = serde_json::to_string(&json!({
        "name": name,
        "publisher": publisher,
        "version": version,
    }))
    .unwrap();
    writer.write_all(body.as_bytes()).unwrap();
    writer.finish().unwrap();
}

#[tokio::test]
async fn stage_manager_env_socket_jsonc_vsix_busy_and_lifecycle() {
    // 1. Environment stripping.
    let env = stage_environment([
        ("PATH".into(), "/usr/bin".into()),
        ("ELECTRON_RUN_AS_NODE".into(), "1".into()),
        ("VSCODE_IPC_HOOK".into(), "/tmp/hook".into()),
        ("VSCODE_PID".into(), "99".into()),
        ("HOME".into(), "/tmp/home".into()),
    ]);
    assert!(env.contains_key("PATH"));
    assert!(env.contains_key("HOME"));
    assert!(!env.contains_key("ELECTRON_RUN_AS_NODE"));
    assert!(!env.contains_key("VSCODE_IPC_HOOK"));
    assert!(!env.contains_key("VSCODE_PID"));

    // 2. macOS 103-byte Unix socket limit.
    let long_dir = PathBuf::from(format!("/tmp/{}/user-data", "a".repeat(90)));
    assert!(assert_user_data_socket_path(&long_dir, true).is_err());
    assert!(assert_user_data_socket_path(&long_dir, false).is_ok());

    // 3. JSONC settings merge.
    let tmp = TempDir::new().unwrap();
    let settings_path = tmp.path().join("settings.json");
    fs::write(
        &settings_path,
        r#"{
            // existing comment
            "editor.fontSize": 15,
            /* block comment */
            "workbench.colorTheme": "Old Theme",
        }"#,
    )
    .unwrap();
    configure_settings(&settings_path, &default_stage_settings()).unwrap();
    let merged: Value = serde_json::from_str(&fs::read_to_string(&settings_path).unwrap()).unwrap();
    assert_eq!(merged["editor.fontSize"], json!(15));
    assert_eq!(merged["workbench.colorTheme"], json!("Default Dark Modern"));

    // 4. Native ZIP .vsix inspection + version validation + lifecycle.
    let ws = tmp.path().join("demo-ws");
    fs::create_dir(&ws).unwrap();
    let good_vsix = tmp.path().join("good.vsix");
    create_test_vsix(&good_vsix, "acme-ext", "acme-preview", "1.2.3");
    let bad_vsix = tmp.path().join("bad.vsix");
    create_test_vsix(&bad_vsix, "acme-ext", "wrong-pub", "1.2.3");

    let vsix_req = VsixRequirement {
        name: "acme-ext".into(),
        publisher: "acme-preview".into(),
        version: Some("1.2.".into()),
    };

    let mut profiles = IndexMap::new();
    profiles.insert(
        "preview".into(),
        VscodeProfileConfig {
            default_port: 9323,
            build_scope: Some("internal-preview".into()),
            proposed_api_extensions: vec!["acme-preview.acme-ext".into()],
            vsix: Some(vsix_req.clone()),
            settings: BTreeMap::new(),
            policy: None,
        },
    );
    let stage_cfg = VscodeStageConfig {
        storage_root: Some(tmp.path().join("stage-root").to_string_lossy().into_owned()),
        app_contents_path: None,
        settings: BTreeMap::new(),
        profiles,
    };

    let host = Arc::new(FakeStageHost::new(Some(vsix_req)));
    let manager = StageManager::from_config(&stage_cfg, tmp.path(), Some(host.clone()))
        .unwrap()
        .with_timings(Duration::from_secs(2), Duration::from_millis(10));

    // Bad VSIX fails validation before launch.
    let err = manager
        .open(
            "preview",
            &ws,
            &StageOpenOptions {
                port: None,
                vsix: Some(bad_vsix),
            },
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(err.contains("identity mismatch"), "unexpected error: {err}");

    // Good VSIX succeeds, writes argv.json, vsix.json, stage-handle.json, and warms stage.
    let expected_sha = hash_vsix(&good_vsix).unwrap();
    let handle = manager
        .open(
            "preview",
            &ws,
            &StageOpenOptions {
                port: None,
                vsix: Some(good_vsix),
            },
        )
        .await
        .unwrap();
    assert_eq!(handle.vsix_sha256.as_deref(), Some(expected_sha.as_str()));
    assert_eq!(handle.pid, 4242);
    assert_eq!(host.warmed.lock().unwrap().as_slice(), &["preview"]);

    let argv: Value = serde_json::from_str(
        &fs::read_to_string(tmp.path().join("stage-root/preview/user-data/argv.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        argv["enable-proposed-api"],
        json!(["acme-preview.acme-ext"])
    );

    // .busy lock contention while acquired for recording.
    {
        let (rec_handle, _lock) = manager.acquire_for_recording("preview").await.unwrap();
        assert_eq!(rec_handle.cdp_url, "http://127.0.0.1:9323");
        let second = BusyLock::acquire(&manager.profile_dir("preview").unwrap());
        assert!(second.is_err());
    }

    // Status + lost endpoint detection + close.
    assert!(manager.status("preview").await.unwrap().is_some());
    *host.browser_path.lock().unwrap() = Some("/devtools/browser/other".into());
    assert!(manager.status("preview").await.is_err());
    *host.browser_path.lock().unwrap() = Some("/devtools/browser/test-id-123".into());

    manager.close("preview").await.unwrap();
    assert!(manager.status("preview").await.unwrap().is_none());
}

#[tokio::test]
async fn direct_loopback_cdp_do_not_disturb_warming() {
    // Spawn a minimal mock HTTP (/json/list) + WebSocket CDP server on loopback.
    let ws_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_port = ws_listener.local_addr().unwrap().port();
    let http_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http_port = http_listener.local_addr().unwrap().port();

    let commands_seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let commands_seen_ws = commands_seen.clone();

    let http_task = tokio::spawn(async move {
        if let Ok((mut stream, _)) = http_listener.accept().await {
            let mut req_buf = [0u8; 1024];
            let _ = stream.read(&mut req_buf).await;
            let body = serde_json::to_string(&json!([
                {
                    "type": "page",
                    "url": "vscode-file://vscode-app/out/vs/code/electron-sandbox/workbench/workbench.html",
                    "webSocketDebuggerUrl": format!("ws://127.0.0.1:{ws_port}/devtools/page/1")
                }
            ]))
            .unwrap();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes()).await;
        }
    });

    let ws_task = tokio::spawn(async move {
        let (stream, _) = ws_listener.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
        let mut dnd_enabled = false;
        let mut inserted_text = false;

        while let Some(Ok(Message::Text(text))) = ws.next().await {
            let msg: Value = serde_json::from_str(&text).unwrap();
            let id = msg["id"].as_u64().unwrap();
            let method = msg["method"].as_str().unwrap().to_string();
            commands_seen_ws.lock().unwrap().push(method.clone());

            let result = match method.as_str() {
                "Emulation.setFocusEmulationEnabled" | "Input.dispatchKeyEvent" => json!({}),
                "Input.insertText" => {
                    inserted_text = msg["params"]["text"]
                        .as_str()
                        .unwrap_or("")
                        .contains("Toggle Do Not Disturb Mode");
                    json!({})
                }
                "Input.dispatchMouseEvent" => {
                    if msg["params"]["type"] == "mouseReleased" && inserted_text {
                        dnd_enabled = true;
                    }
                    json!({})
                }
                "Runtime.evaluate" => {
                    let expr = msg["params"]["expression"].as_str().unwrap_or("");
                    let val = if expr.contains(".monaco-dialog-box")
                        || expr.contains("includes('bell-slash')")
                    {
                        json!(false)
                    } else if expr.contains("codicon-bell-slash") {
                        json!(dnd_enabled)
                    } else if expr.contains("monaco-list-row") {
                        json!({ "x": 400.0, "y": 120.0 })
                    } else {
                        json!(true)
                    };
                    json!({ "result": { "value": val } })
                }
                _ => json!({}),
            };

            let reply = json!({ "id": id, "result": result });
            let _ = ws.send(Message::Text(reply.to_string().into())).await;
        }
    });

    let cdp_url = format!("http://127.0.0.1:{http_port}");
    warm_do_not_disturb_cdp(&cdp_url).await.unwrap();

    http_task.await.unwrap();
    ws_task.await.unwrap();

    let seen = commands_seen.lock().unwrap().clone();
    assert!(seen.contains(&"Emulation.setFocusEmulationEnabled".to_string()));
    assert!(seen.contains(&"Input.dispatchKeyEvent".to_string()));
    assert!(seen.contains(&"Input.insertText".to_string()));
    assert!(seen.contains(&"Input.dispatchMouseEvent".to_string()));
}

#[tokio::test]
async fn record_ipc_protocol_mismatch_video_snapshot_and_abort_cleanup() {
    let tmp = TempDir::new().unwrap();

    let base_ctx = RecordSupervisionContext {
        scene_id: "demo-scene".into(),
        module_path: tmp.path().join("scene.ts"),
        profile: Some("preview".into()),
        root: tmp.path().to_path_buf(),
        fixtures_dir: tmp.path().join("fixtures"),
        fixture_default: None,
        fixture_override: None,
        rehearse: true,
        cdp: None,
        producer: Some(ProducerInfo {
            name: "acme".into(),
            version: Some("1.0.0".into()),
        }),
        policy: Some(PresentationPolicy {
            disclosure: Some(DisclosurePolicy {
                text: "Internal preview".into(),
                tint: Some(PaletteId::Preview),
            }),
            pacing: Some(PacingPolicy::Advisory),
        }),
        stage_handle: Some(StageHandleConfig {
            profile: "preview".into(),
            cdp_url: "http://127.0.0.1:9323".into(),
            browser_path: "/devtools/browser/abc".into(),
            workspace: "/tmp/ws".into(),
            app_contents_path: "/Applications/Visual Studio Code.app/Contents".into(),
            vsix_sha256: Some("b".repeat(64)),
            vscode_version: "1.100.0".into(),
            extensions: vec![],
            bundled_extensions: None,
            build_scope: "internal-preview".into(),
            settings: default_stage_settings(),
        }),
        encoder_backend: EncoderBackend::OpenH264,
    };

    // 1. Protocol version mismatch aborts immediately before creating any staging dir.
    {
        let (mut cli_end, mut worker_end) = tokio::io::duplex(64 * 1024);
        let ctx = base_ctx.clone();
        let worker = async {
            write_ipc_message(
                &mut worker_end,
                &IpcMessage::Hello(HelloMessage {
                    protocol_version: 99,
                    sdk_version: Some("9.0.0".into()),
                    cli_version: None,
                    runtime: Some("node".into()),
                }),
            )
            .await
            .unwrap();

            let reply = read_ipc_message(&mut worker_end).await.unwrap().unwrap();
            assert!(matches!(
                reply,
                IpcMessage::Abort(AbortMessage {
                    code: Some(ref c),
                    ..
                }) if c == "PROTOCOL_MISMATCH"
            ));
        };
        let (sup_res, ()) = tokio::join!(supervise_record_connection(&mut cli_end, &ctx), worker);
        let err = sup_res.unwrap_err().to_string();
        assert!(err.contains("protocolVersion 99"));
        assert!(!tmp.path().join("takes").exists());
    }

    // 2. Full video ingest over IPC -> verified MP4 + take.json + events.jsonl + bounds.jsonl.
    {
        let (mut cli_end, mut worker_end) = tokio::io::duplex(4 * 1024 * 1024);
        let ctx = base_ctx.clone();
        let worker = async {
            write_ipc_message(
                &mut worker_end,
                &IpcMessage::Hello(HelloMessage {
                    protocol_version: PROTOCOL_VERSION,
                    sdk_version: Some("0.3.0".into()),
                    cli_version: None,
                    runtime: Some("node".into()),
                }),
            )
            .await
            .unwrap();

            let cli_hello = read_ipc_message(&mut worker_end).await.unwrap().unwrap();
            assert!(matches!(cli_hello, IpcMessage::Hello(_)));
            let cfg = read_ipc_message(&mut worker_end).await.unwrap().unwrap();
            assert!(matches!(cfg, IpcMessage::Config(_)));

            write_ipc_message(
                &mut worker_end,
                &IpcMessage::VideoStart(VideoStartMessage {
                    width: 64,
                    height: 48,
                    scale: MediaScale::One,
                    fps: 30,
                }),
            )
            .await
            .unwrap();

            let png = minimal_png_bytes(64, 48, [30, 80, 160, 255]);
            for i in 1..=5u64 {
                write_ipc_message(
                    &mut worker_end,
                    &IpcMessage::Frame(FrameMessage {
                        seq: i,
                        elapsed_ms: ((i - 1) * 100) as f64,
                        png_bytes: png.clone(),
                    }),
                )
                .await
                .unwrap();
                let ack = read_ipc_message(&mut worker_end).await.unwrap().unwrap();
                assert!(matches!(ack, IpcMessage::FrameAck(a) if a.seq == i));
            }

            let mut boxes = BTreeMap::new();
            boxes.insert(
                "button".into(),
                Rect {
                    x: 0.1,
                    y: 0.1,
                    width: 0.2,
                    height: 0.1,
                },
            );
            let mut meta = BTreeMap::new();
            meta.insert("vscode".into(), json!({ "vscodeVersion": "1.100.0" }));

            write_ipc_message(
                &mut worker_end,
                &IpcMessage::Evidence(Box::new(EvidenceMessage {
                    events: Some(vec![EvidenceEvent::Marker {
                        at: 100,
                        name: "clicked".into(),
                        label: Some("Clicked".into()),
                    }]),
                    bounds: Some(vec![BoundFrame { t_ms: 0, boxes }]),
                    code: None,
                    metadata: Some(meta),
                    build: None,
                })),
            )
            .await
            .unwrap();

            write_ipc_message(
                &mut worker_end,
                &IpcMessage::Commit(CommitMessage::Video { end_ms: 500.0 }),
            )
            .await
            .unwrap();

            let res_msg = read_ipc_message(&mut worker_end).await.unwrap().unwrap();
            assert!(
                matches!(res_msg, IpcMessage::Result(ResultMessage::Ok { ok: true, ref pin }) if pin.starts_with("demo-scene@"))
            );
        };
        let (sup_res, ()) = tokio::join!(supervise_record_connection(&mut cli_end, &ctx), worker);
        let pin = sup_res.unwrap();

        let (take, media) = load_take_from_root(tmp.path(), &pin).unwrap();
        assert_eq!(take.provenance.producer.as_ref().unwrap().name, "acme");
        assert_eq!(
            take.provenance.build.as_ref().unwrap().scope,
            "internal-preview"
        );
        assert_eq!(
            take.provenance.metadata.as_ref().unwrap().get("rehearse"),
            Some(&json!(true))
        );
        let Media::Video(video) = &take.media else {
            panic!("expected video media");
        };
        assert_eq!(video.width, 64);
        assert_eq!(video.height, 48);
        assert!(video.frame_count >= 15);
        if let cut_studio_cli::project::TakeMedia::File { path, .. } = media {
            let mp4 = Mp4Source::open(&path).unwrap();
            mp4.verify_against(&path, video).unwrap();
        } else {
            panic!("expected file media");
        }
    }

    // 3. Full snapshot ingest + abort cleanup verification.
    {
        let (mut cli_end, mut worker_end) = tokio::io::duplex(256 * 1024);
        let mut ctx = base_ctx.clone();
        ctx.scene_id = "snap-scene".into();
        ctx.rehearse = false;
        let worker = async {
            write_ipc_message(
                &mut worker_end,
                &IpcMessage::Hello(HelloMessage {
                    protocol_version: PROTOCOL_VERSION,
                    sdk_version: Some("0.3.0".into()),
                    cli_version: None,
                    runtime: Some("node".into()),
                }),
            )
            .await
            .unwrap();
            let _ = read_ipc_message(&mut worker_end).await.unwrap();
            let _ = read_ipc_message(&mut worker_end).await.unwrap();

            let svg = br##"<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#222"/></svg>"##;
            write_ipc_message(
                &mut worker_end,
                &IpcMessage::Snapshot(SnapshotMessage {
                    header: SnapshotHeader {
                        file: StillFile::Svg,
                        width: 640,
                        height: 360,
                        scale: MediaScale::Two,
                        duration_ms: 4000,
                    },
                    bytes: svg.to_vec(),
                }),
            )
            .await
            .unwrap();
            write_ipc_message(
                &mut worker_end,
                &IpcMessage::Evidence(Box::new(EvidenceMessage {
                    events: Some(vec![]),
                    bounds: Some(vec![BoundFrame {
                        t_ms: 0,
                        boxes: BTreeMap::new(),
                    }]),
                    code: None,
                    metadata: None,
                    build: None,
                })),
            )
            .await
            .unwrap();
            write_ipc_message(
                &mut worker_end,
                &IpcMessage::Commit(CommitMessage::Snapshot),
            )
            .await
            .unwrap();

            let _ = read_ipc_message(&mut worker_end).await.unwrap();
        };
        let (sup_res, ()) = tokio::join!(supervise_record_connection(&mut cli_end, &ctx), worker);
        let pin = sup_res.unwrap();
        let (take, _) = load_take_from_root(tmp.path(), &pin).unwrap();
        assert!(matches!(take.media, Media::Still(ref s) if s.duration_ms == 4000));
    }

    // 4. Abort cleans up `.recording-*` staging directory completely.
    {
        let (mut cli_end, mut worker_end) = tokio::io::duplex(64 * 1024);
        let mut ctx = base_ctx.clone();
        ctx.scene_id = "aborted-scene".into();
        let worker = async {
            write_ipc_message(
                &mut worker_end,
                &IpcMessage::Hello(HelloMessage {
                    protocol_version: PROTOCOL_VERSION,
                    sdk_version: Some("0.3.0".into()),
                    cli_version: None,
                    runtime: Some("node".into()),
                }),
            )
            .await
            .unwrap();
            let _ = read_ipc_message(&mut worker_end).await.unwrap();
            let _ = read_ipc_message(&mut worker_end).await.unwrap();

            write_ipc_message(
                &mut worker_end,
                &IpcMessage::Abort(AbortMessage {
                    message: "simulated worker failure".into(),
                    code: None,
                }),
            )
            .await
            .unwrap();
        };
        let (sup_res, ()) = tokio::join!(supervise_record_connection(&mut cli_end, &ctx), worker);
        let err = sup_res.unwrap_err().to_string();
        assert!(err.contains("simulated worker failure"));

        let scene_dir = tmp.path().join("takes/aborted-scene");
        if scene_dir.exists() {
            let entries: Vec<_> = fs::read_dir(&scene_dir).unwrap().collect();
            assert!(
                entries.is_empty(),
                "leftover staging dir found: {entries:?}"
            );
        }
    }
}

#[tokio::test]
async fn real_node_worker_records_snapshot_scene_over_local_ipc() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    let worker_js = repo_root.join("dist/capture/ipc-worker.js");
    if !worker_js.is_file() {
        // When running bare `cargo test` without `pnpm run build`, skip the Node bridge check.
        return;
    }

    let to_file_url = |path: &Path| {
        let normalized = path.to_string_lossy().replace('\\', "/");
        if normalized.starts_with('/') {
            format!("file://{normalized}")
        } else {
            format!("file:///{normalized}")
        }
    };

    let tmp = TempDir::new().unwrap();
    let record_js = to_file_url(&repo_root.join("dist/capture/record.js"));
    let fixtures_js = to_file_url(&repo_root.join("dist/capture/fixtures.js"));
    let scene_file = tmp.path().join("snap-scene.mjs");
    fs::write(
        &scene_file,
        format!(
            r##"import {{ readFileSync }} from 'node:fs';
import {{ resolveFixturePath }} from {fixtures_js:?};
import {{ runSnapshotRecording }} from {record_js:?};
export default {{
  kind: 'web:snapshot',
  async execute(runtime) {{
    const fixturePath = resolveFixturePath(runtime.fixturesDir, runtime.fixtureOverride);
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
    return runSnapshotRecording(runtime, {{
      root: runtime.root,
      scene: runtime.sceneId,
      durationMs: 3500,
      capture: async () => ({{
        image: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#0f172a"/></svg>'),
        file: 'capture.svg',
        width: 320,
        height: 180,
        scale: 2,
        boxes: {{ hero: {{ x: 0.1, y: 0.1, width: 0.8, height: 0.8 }} }},
      }}),
      provenance: {{ metadata: {{ source: 'node-ipc-test', fixtureTag: fixture.tag }} }},
    }});
  }},
}};
"##
        ),
    )
    .unwrap();

    fs::write(
        tmp.path().join("cut-studio.toml"),
        r#"
root = "./artifacts"

[producer]
name = "ipc-test"
version = "0.3.0"

[scenes.node-snap]
file = "./snap-scene.mjs"
"#,
    )
    .unwrap();

    // Create a fixture override in a nested subdirectory and invoke `record` from that subdirectory
    // so relative `--fixture ./alt.json` must resolve against `options.cwd` rather than `config_dir`.
    let sub_dir = tmp.path().join("nested").join("caller");
    fs::create_dir_all(&sub_dir).unwrap();
    fs::write(sub_dir.join("alt.json"), r#"{"tag":"from-subdir"}"#).unwrap();

    // Link node_modules/cut-studio to the repo root so resolve_worker_script finds dist/capture/ipc-worker.js naturally.
    let node_modules = tmp.path().join("node_modules");
    fs::create_dir_all(&node_modules).unwrap();
    let link_target = node_modules.join("cut-studio");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&repo_root, &link_target).unwrap();
    #[cfg(windows)]
    {
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link_target)
            .arg(&repo_root)
            .status()
            .unwrap();
        assert!(
            status.success(),
            "failed to create directory junction for test"
        );
    }

    let loaded = load_project_config_with_env(None, &sub_dir, &EnvOverrides::default()).unwrap();
    let cfg = loaded.config.clone().unwrap();

    let pin = run_record_command(
        &loaded,
        &cfg,
        RecordCommandOptions {
            scene_id: "node-snap".into(),
            cdp: None,
            rehearse: false,
            fixture: Some("./alt.json".into()),
            root_override: None,
            cwd: sub_dir,
            stage_host: None,
        },
    )
    .await
    .unwrap();

    assert!(pin.starts_with("node-snap@"));
    let (take, _) = load_take_from_root(&tmp.path().join("artifacts"), &pin).unwrap();
    assert_eq!(take.provenance.producer.as_ref().unwrap().name, "ipc-test");
    assert_eq!(
        take.provenance.metadata.as_ref().unwrap().get("source"),
        Some(&json!("node-ipc-test"))
    );
    assert_eq!(
        take.provenance.metadata.as_ref().unwrap().get("fixtureTag"),
        Some(&json!("from-subdir"))
    );
    assert!(take.bounds[0].boxes.contains_key("hero"));
}

#[test]
fn validate_reports_realtime_override_warnings_and_enforces_strict_pacing() {
    let tmp = TempDir::new().unwrap();
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_cut-studio"));

    let write_take = |scene: &str, pacing: &str| {
        let dir = tmp.path().join(format!("takes/{scene}/take-1"));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("take.json"),
            serde_json::to_string_pretty(&json!({
                "schemaVersion": 2,
                "media": {
                    "kind": "still",
                    "file": "capture.svg",
                    "width": 640,
                    "height": 360,
                    "scale": 1,
                    "durationMs": 4000
                },
                "provenance": {},
                "policy": { "pacing": pacing }
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            dir.join("events.jsonl"),
            concat!(
                "{\"kind\":\"protect-start\",\"at\":500,\"reason\":\"live stream\"}\n",
                "{\"kind\":\"protect-end\",\"at\":2500}\n",
            ),
        )
        .unwrap();
        fs::write(dir.join("bounds.jsonl"), "{\"tMs\":0,\"boxes\":{}}\n").unwrap();
        fs::write(
            dir.join("capture.svg"),
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#111"/></svg>"##,
        )
        .unwrap();
    };

    write_take("warn-scene", "advisory");
    write_take("strict-scene", "strict");

    fs::create_dir_all(tmp.path().join("cuts")).unwrap();
    let write_cut = |name: &str, pin: &str| {
        fs::write(
            tmp.path().join(format!("cuts/{name}.json")),
            serde_json::to_string_pretty(&json!({
                "schemaVersion": 1,
                "clips": [{
                    "take": pin,
                    "compression": [{
                        "startMs": 0,
                        "endMs": 4000,
                        "rate": 4
                    }]
                }]
            }))
            .unwrap(),
        )
        .unwrap();
    };
    write_cut("warn-cut", "warn-scene@take-1");
    write_cut("strict-cut", "strict-scene@take-1");

    // `warn` policy exits 0 and prints a realtime-override warning to stderr.
    let warn_out = std::process::Command::new(&bin)
        .current_dir(tmp.path())
        .args(["validate", "warn-cut"])
        .output()
        .unwrap();
    assert!(
        warn_out.status.success(),
        "expected warn cut to succeed: {}",
        String::from_utf8_lossy(&warn_out.stderr)
    );
    let warn_stderr = String::from_utf8_lossy(&warn_out.stderr);
    assert!(
        warn_stderr.contains("Warning [realtime-override]:"),
        "expected realtime-override warning on stderr, got: {warn_stderr}"
    );

    // `strict` policy exits non-zero.
    let strict_out = std::process::Command::new(&bin)
        .current_dir(tmp.path())
        .args(["validate", "strict-cut"])
        .output()
        .unwrap();
    assert!(
        !strict_out.status.success(),
        "expected strict cut to fail validation"
    );
}

#[tokio::test]
async fn http_get_loopback_handles_keepalive_content_length_and_chunked_without_eof() {
    use cut_studio_cli::stage::http_get_loopback;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    // 1. Keep-alive server sending Content-Length across split writes and holding the socket open
    //    (mirroring Chromium/Electron DevTools net::HttpServer ignoring Connection: close).
    let cl_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cl_port = cl_listener.local_addr().unwrap().port();
    let (cl_release_tx, cl_release_rx) = tokio::sync::oneshot::channel::<()>();
    let cl_server = tokio::spawn(async move {
        let (mut socket, _) = cl_listener.accept().await.unwrap();
        let mut req = [0u8; 1024];
        let _ = socket.read(&mut req).await.unwrap();
        let body = br#"{"webSocketDebuggerUrl":"ws://127.0.0.1:19322/devtools/browser/abc"}"#;
        let headers = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\n\r\n",
            body.len()
        );
        socket.write_all(headers.as_bytes()).await.unwrap();
        socket.flush().await.unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        socket.write_all(&body[..20]).await.unwrap();
        socket.flush().await.unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        socket.write_all(&body[20..]).await.unwrap();
        socket.flush().await.unwrap();
        // Keep the connection open until the test completes.
        let _ = cl_release_rx.await;
    });

    let cl_bytes = http_get_loopback(
        &format!("http://127.0.0.1:{cl_port}"),
        "/json/version",
        Duration::from_secs(1),
    )
    .await
    .unwrap();
    let _ = cl_release_tx.send(());
    cl_server.await.unwrap();
    let cl_json: Value = serde_json::from_slice(&cl_bytes).unwrap();
    assert_eq!(
        cl_json["webSocketDebuggerUrl"],
        "ws://127.0.0.1:19322/devtools/browser/abc"
    );

    // 2. Keep-alive server sending Transfer-Encoding: chunked without closing the socket.
    let ch_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ch_port = ch_listener.local_addr().unwrap().port();
    let (ch_release_tx, ch_release_rx) = tokio::sync::oneshot::channel::<()>();
    let ch_server = tokio::spawn(async move {
        let (mut socket, _) = ch_listener.accept().await.unwrap();
        let mut req = [0u8; 1024];
        let _ = socket.read(&mut req).await.unwrap();
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{\"ok\":t\r\n")
            .await
            .unwrap();
        socket.flush().await.unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        socket.write_all(b"4\r\nrue}\r\n0\r\n\r\n").await.unwrap();
        socket.flush().await.unwrap();
        let _ = ch_release_rx.await;
    });

    let ch_bytes = http_get_loopback(
        &format!("http://127.0.0.1:{ch_port}"),
        "/json/list",
        Duration::from_secs(1),
    )
    .await
    .unwrap();
    let _ = ch_release_tx.send(());
    ch_server.await.unwrap();
    assert_eq!(ch_bytes, br#"{"ok":true}"#);
}

#[tokio::test]
async fn native_stage_host_inspects_bundled_extensions() {
    use cut_studio_cli::stage::{NativeStageHost, read_bundled_extensions};
    use indexmap::IndexMap;

    let tmp = tempfile::tempdir().unwrap();
    let app_contents = tmp.path().join("Visual Studio Code.app/Contents");
    let app_resources = app_contents.join("Resources/app");
    let bundled_root = app_resources.join("extensions");
    let profile_exts = tmp.path().join("profile-extensions");

    fs::create_dir_all(bundled_root.join("copilot")).unwrap();
    fs::create_dir_all(bundled_root.join("git")).unwrap();
    fs::create_dir_all(bundled_root.join("legacy-ext")).unwrap();
    fs::create_dir_all(bundled_root.join("node_modules/helper")).unwrap();
    fs::create_dir_all(bundled_root.join("no-package")).unwrap();
    fs::create_dir_all(&profile_exts).unwrap();

    fs::write(
        app_resources.join("package.json"),
        r#"{"name":"code-oss","version":"1.150.0"}"#,
    )
    .unwrap();
    fs::write(
        bundled_root.join("copilot/package.json"),
        r#"{"name":"copilot-chat","publisher":"GitHub","version":"0.79.0"}"#,
    )
    .unwrap();
    fs::write(
        bundled_root.join("git/package.json"),
        r#"{"name":"git","publisher":"vscode","version":"10.0.0"}"#,
    )
    .unwrap();
    fs::write(
        bundled_root.join("legacy-ext/package.json"),
        r#"{"name":"custom-bundled","version":"1.2.3"}"#,
    )
    .unwrap();
    fs::write(
        bundled_root.join("node_modules/helper/package.json"),
        r#"{"name":"helper","publisher":"ignored","version":"0.1.0"}"#,
    )
    .unwrap();
    fs::write(
        profile_exts.join("extensions.json"),
        r#"[{"identifier":{"id":"acme.demo"},"version":"2.0.0"}]"#,
    )
    .unwrap();

    let bundled = read_bundled_extensions(&app_resources).unwrap();
    assert_eq!(
        bundled,
        vec![
            InstalledExtension {
                id: "custom-bundled".into(),
                version: "1.2.3".into(),
            },
            InstalledExtension {
                id: "GitHub.copilot-chat".into(),
                version: "0.79.0".into(),
            },
            InstalledExtension {
                id: "vscode.git".into(),
                version: "10.0.0".into(),
            },
        ]
    );

    let host = NativeStageHost::new(app_contents, IndexMap::new(), BTreeMap::new());
    let inspected = host.inspect(&profile_exts).await.unwrap();
    assert_eq!(inspected.vscode_version, "1.150.0");
    assert_eq!(
        inspected.extensions,
        vec![InstalledExtension {
            id: "acme.demo".into(),
            version: "2.0.0".into(),
        }]
    );
    assert_eq!(inspected.bundled_extensions, Some(bundled));
}
