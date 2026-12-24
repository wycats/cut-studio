use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use cut_studio_core::evidence::validate_name;
use cut_studio_core::{
    BoundFrame, BuildInfo, CodeMap, EvidenceEvent, FPS, Media, PresentationPolicy, ProducerInfo,
    Provenance, StillMedia, Take, TakeManifestV2, merge_presentation_policy,
};
use cut_studio_media::{EncoderBackend, IngestConfig, IngestSession};
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::process::Command;
use tokio::time::timeout;
use uuid::Uuid;

use crate::config::{
    CutStudioConfig, LoadedProjectConfig, resolve_cli_path, resolve_config_path,
    resolve_project_paths,
};
use crate::error::{CliError, Result};
use crate::ipc::{
    AbortMessage, CommitMessage, ConfigMessage, FrameAckMessage, HelloMessage, IpcMessage,
    PROTOCOL_VERSION, ResultMessage, StageHandleConfig, read_ipc_message, write_ipc_message,
};
use crate::project::now_rfc3339;
use crate::stage::{BusyLock, StageHost, StageManager};

pub const CLI_VERSION: &str = env!("CARGO_PKG_VERSION");

/// RAII staging directory guard: removes `.recording-<uuid>` unless explicitly committed.
struct RecordingDirGuard {
    path: PathBuf,
    committed: bool,
}

impl RecordingDirGuard {
    fn create(parent: &Path) -> Result<Self> {
        fs::create_dir_all(parent)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
        let path = parent.join(format!(".recording-{}", Uuid::new_v4()));
        fs::create_dir(&path)?;
        Ok(Self {
            path,
            committed: false,
        })
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn commit_rename(&mut self, dest: &Path) -> Result<()> {
        fs::rename(&self.path, dest)?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for RecordingDirGuard {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

#[derive(Debug, Clone)]
pub struct RecordSupervisionContext {
    pub scene_id: String,
    pub module_path: PathBuf,
    pub profile: Option<String>,
    pub root: PathBuf,
    pub fixtures_dir: PathBuf,
    pub fixture_default: Option<String>,
    pub fixture_override: Option<String>,
    pub rehearse: bool,
    pub cdp: Option<String>,
    pub producer: Option<ProducerInfo>,
    pub policy: Option<PresentationPolicy>,
    pub stage_handle: Option<StageHandleConfig>,
    pub encoder_backend: EncoderBackend,
}

fn serialize_jsonl<T: serde::Serialize>(rows: &[T]) -> Result<String> {
    let mut out = String::new();
    for row in rows {
        out.push_str(&serde_json::to_string(row)?);
        out.push('\n');
    }
    Ok(out)
}

enum CaptureState {
    Idle,
    Video {
        ingest: IngestSession,
        last_seq: Option<u64>,
    },
    Snapshot {
        media: StillMedia,
    },
}

/// Run the full `protocolVersion: 1` recording supervisor state machine over any full-duplex
/// async stream (`UnixStream`, Windows named pipe, or in-memory `tokio::io::duplex` in tests).
pub async fn supervise_record_connection<S>(
    stream: &mut S,
    ctx: &RecordSupervisionContext,
) -> Result<String>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    validate_name(&ctx.scene_id)?;

    // 1. Handshake (`hello` from worker -> validate protocolVersion -> `hello` + `config` to worker).
    let Some(first) = read_ipc_message(stream).await? else {
        return Err(CliError::Ipc(
            "Capture worker disconnected before sending hello handshake.".into(),
        ));
    };

    let worker_hello = match first {
        IpcMessage::Hello(h) => h,
        IpcMessage::Abort(abort) => {
            return Err(CliError::Ipc(abort.message));
        }
        other => {
            return Err(CliError::Ipc(format!(
                "Expected hello handshake from worker, got {other:?}"
            )));
        }
    };

    if worker_hello.protocol_version != PROTOCOL_VERSION {
        let guidance = if worker_hello.protocol_version < PROTOCOL_VERSION {
            "Upgrade your project's local `cut-studio` npm package to match this CLI."
        } else {
            "Upgrade your global `cut-studio` binary to match the project's `cut-studio` npm package."
        };
        let message = format!(
            "Incompatible Capture SDK IPC protocol: worker reported protocolVersion {}, CLI requires protocolVersion {} (CLI {CLI_VERSION}, SDK {}). {guidance}",
            worker_hello.protocol_version,
            PROTOCOL_VERSION,
            worker_hello.sdk_version.as_deref().unwrap_or("unknown"),
        );
        let _ = write_ipc_message(
            stream,
            &IpcMessage::Abort(AbortMessage {
                message: message.clone(),
                code: Some("PROTOCOL_MISMATCH".into()),
            }),
        )
        .await;
        return Err(CliError::Ipc(message));
    }

    write_ipc_message(
        stream,
        &IpcMessage::Hello(HelloMessage {
            protocol_version: PROTOCOL_VERSION,
            sdk_version: None,
            cli_version: Some(CLI_VERSION.to_string()),
            runtime: Some("rust".to_string()),
        }),
    )
    .await?;

    let config_msg = ConfigMessage {
        scene_id: ctx.scene_id.clone(),
        module_path: ctx.module_path.to_string_lossy().into_owned(),
        profile: ctx.profile.clone(),
        root: ctx.root.to_string_lossy().into_owned(),
        fixtures_dir: ctx.fixtures_dir.to_string_lossy().into_owned(),
        fixture_default: ctx.fixture_default.clone(),
        fixture_override: ctx.fixture_override.clone(),
        rehearse: ctx.rehearse,
        cdp: ctx.cdp.clone(),
        stage_handle: ctx.stage_handle.clone(),
    };
    write_ipc_message(stream, &IpcMessage::Config(Box::new(config_msg))).await?;

    // 2. Create atomic staging directory only after protocol negotiation succeeds.
    let takes_parent = ctx.root.join("takes").join(&ctx.scene_id);
    let mut staging = RecordingDirGuard::create(&takes_parent)?;

    let mut state = CaptureState::Idle;
    let mut events: Vec<EvidenceEvent> = Vec::new();
    let mut bounds: Vec<BoundFrame> = Vec::new();
    let mut code: Option<CodeMap> = None;
    let mut metadata: BTreeMap<String, Value> = BTreeMap::new();
    let mut worker_build: Option<BuildInfo> = None;

    // 3. Process streaming capture, evidence, and commit messages.
    loop {
        let Some(msg) = read_ipc_message(stream).await? else {
            return Err(CliError::Ipc(
                "Capture worker disconnected before committing take.".into(),
            ));
        };

        match msg {
            IpcMessage::VideoStart(vs) => {
                if !matches!(state, CaptureState::Idle) {
                    return abort_and_err(
                        stream,
                        "Received duplicate video_start or snapshot message",
                    )
                    .await;
                }
                if vs.fps != FPS {
                    return abort_and_err(stream, &format!("Video fps must be {FPS}")).await;
                }
                if !(2..=16384).contains(&vs.width) || !(2..=16384).contains(&vs.height) {
                    return abort_and_err(stream, "Media dimensions must be in 2..=16384").await;
                }
                let ingest_cfg = IngestConfig::new(vs.width, vs.height, vs.scale)
                    .with_backend(ctx.encoder_backend);
                let ingest = match IngestSession::new(ingest_cfg) {
                    Ok(session) => session,
                    Err(err) => return abort_and_err(stream, &err.to_string()).await,
                };
                state = CaptureState::Video {
                    ingest,
                    last_seq: None,
                };
            }

            IpcMessage::Frame(frame) => {
                let CaptureState::Video {
                    ref mut ingest,
                    ref mut last_seq,
                } = state
                else {
                    return abort_and_err(stream, "Received frame before video_start").await;
                };

                if let Some(prev) = *last_seq
                    && frame.seq <= prev
                {
                    return abort_and_err(stream, "Non-monotonic frame sequence number").await;
                }
                *last_seq = Some(frame.seq);

                if let Err(err) = ingest.push_png_frame(&frame.png_bytes, frame.elapsed_ms) {
                    return abort_and_err(stream, &err.to_string()).await;
                }

                write_ipc_message(
                    stream,
                    &IpcMessage::FrameAck(FrameAckMessage { seq: frame.seq }),
                )
                .await?;
            }

            IpcMessage::Snapshot(snap) => {
                if !matches!(state, CaptureState::Idle) {
                    return abort_and_err(
                        stream,
                        "Received snapshot after capture already started",
                    )
                    .await;
                }
                let media = StillMedia {
                    file: snap.header.file,
                    width: snap.header.width,
                    height: snap.header.height,
                    scale: snap.header.scale,
                    duration_ms: snap.header.duration_ms,
                };
                if let Err(err) = media.validate() {
                    return abort_and_err(stream, &err.to_string()).await;
                }
                if snap.bytes.is_empty() {
                    return abort_and_err(stream, "Missing snapshot capture bytes").await;
                }
                fs::write(staging.path().join(media.file.as_str()), &snap.bytes)?;
                state = CaptureState::Snapshot { media };
            }

            IpcMessage::Evidence(ev) => {
                if let Some(new_events) = ev.events {
                    for mut item in new_events {
                        if let Err(err) = item.normalize() {
                            return abort_and_err(stream, &err.to_string()).await;
                        }
                        events.push(item);
                    }
                }
                if let Some(new_bounds) = ev.bounds {
                    for frame in new_bounds {
                        if let Err(err) = frame.validate() {
                            return abort_and_err(stream, &err.to_string()).await;
                        }
                        bounds.push(frame);
                    }
                }
                if let Some(mut new_code) = ev.code {
                    if let Err(err) = new_code.normalize() {
                        return abort_and_err(stream, &err.to_string()).await;
                    }
                    code = Some(new_code);
                }
                if let Some(new_meta) = ev.metadata {
                    for (k, v) in new_meta {
                        if k == "rehearse" {
                            return abort_and_err(
                                stream,
                                "Scene metadata cannot use reserved key \"rehearse\".",
                            )
                            .await;
                        }
                        metadata.insert(k, v);
                    }
                }
                if let Some(mut build) = ev.build {
                    if let Err(err) = build.normalize() {
                        return abort_and_err(stream, &err.to_string()).await;
                    }
                    worker_build = Some(build);
                }
            }

            IpcMessage::Commit(commit) => {
                let media = match (commit, state) {
                    (CommitMessage::Video { end_ms }, CaptureState::Video { ingest, .. }) => {
                        let out_mp4 = staging.path().join("capture.mp4");
                        let res = match ingest.finish(end_ms + 1.0, &out_mp4) {
                            Ok(r) => r,
                            Err(err) => {
                                let _ = write_ipc_message(
                                    stream,
                                    &IpcMessage::Result(ResultMessage::err(err.to_string())),
                                )
                                .await;
                                return Err(err.into());
                            }
                        };
                        let meta = fs::metadata(&out_mp4)?;
                        if !meta.is_file() || meta.len() == 0 {
                            return Err(CliError::Message("Missing encoded capture".into()));
                        }
                        Media::Video(res.media)
                    }
                    (CommitMessage::Snapshot, CaptureState::Snapshot { media }) => {
                        let out_file = staging.path().join(media.file.as_str());
                        let meta = fs::metadata(&out_file)?;
                        if !meta.is_file() || meta.len() == 0 {
                            return Err(CliError::Message("Missing snapshot capture".into()));
                        }
                        Media::Still(media)
                    }
                    _ => {
                        let msg = "Commit kind does not match capture session mode";
                        let _ = write_ipc_message(
                            stream,
                            &IpcMessage::Result(ResultMessage::err(msg.into())),
                        )
                        .await;
                        return Err(CliError::Ipc(msg.into()));
                    }
                };

                if ctx.rehearse {
                    metadata.insert("rehearse".into(), Value::Bool(true));
                }

                let stage_build = ctx.stage_handle.as_ref().and_then(|sh| {
                    sh.vsix_sha256.as_ref().map(|sha| BuildInfo {
                        scope: sh.build_scope.clone(),
                        fingerprint: sha.clone(),
                    })
                });
                let build = stage_build.or(worker_build);

                let provenance = Provenance {
                    recorded_at: Some(now_rfc3339()),
                    producer: ctx.producer.clone(),
                    build,
                    metadata: if metadata.is_empty() {
                        None
                    } else {
                        Some(metadata)
                    },
                };

                let mut manifest = TakeManifestV2 {
                    schema_version: 2,
                    media: media.clone(),
                    provenance: provenance.clone(),
                    policy: ctx.policy.clone(),
                };
                if let Err(err) = manifest.normalize() {
                    let _ = write_ipc_message(
                        stream,
                        &IpcMessage::Result(ResultMessage::err(err.to_string())),
                    )
                    .await;
                    return Err(err.into());
                }

                let mut take = Take {
                    schema_version: 2,
                    media: manifest.media.clone(),
                    provenance: manifest.provenance.clone(),
                    policy: manifest.policy.clone(),
                    events,
                    bounds,
                    code,
                };
                if let Err(err) = take.normalize() {
                    let _ = write_ipc_message(
                        stream,
                        &IpcMessage::Result(ResultMessage::err(err.to_string())),
                    )
                    .await;
                    return Err(err.into());
                }

                fs::write(
                    staging.path().join("events.jsonl"),
                    serialize_jsonl(&take.events)?,
                )?;
                fs::write(
                    staging.path().join("bounds.jsonl"),
                    serialize_jsonl(&take.bounds)?,
                )?;
                let mut take_json = serde_json::to_string_pretty(&manifest)?;
                take_json.push('\n');
                fs::write(staging.path().join("take.json"), take_json)?;
                if let Some(ref cm) = take.code {
                    let mut code_json = serde_json::to_string_pretty(cm)?;
                    code_json.push('\n');
                    fs::write(staging.path().join("code.json"), code_json)?;
                }

                let take_id = Uuid::new_v4().to_string();
                let final_dir = takes_parent.join(&take_id);
                staging.commit_rename(&final_dir)?;

                let pin = format!("{}@{take_id}", ctx.scene_id);
                let _ =
                    write_ipc_message(stream, &IpcMessage::Result(ResultMessage::ok(pin.clone())))
                        .await;
                return Ok(pin);
            }

            IpcMessage::Abort(abort) => {
                return Err(CliError::Ipc(abort.message));
            }

            other => {
                return abort_and_err(
                    stream,
                    &format!("Unexpected IPC message from worker: {other:?}"),
                )
                .await;
            }
        }
    }
}

async fn abort_and_err<S: AsyncWrite + Unpin>(stream: &mut S, message: &str) -> Result<String> {
    let _ = write_ipc_message(
        stream,
        &IpcMessage::Abort(AbortMessage {
            message: message.to_string(),
            code: None,
        }),
    )
    .await;
    Err(CliError::Ipc(message.to_string()))
}

/// Locate the Capture SDK Node IPC worker script for a project.
pub fn resolve_worker_script(search_roots: &[&Path]) -> Option<PathBuf> {
    if let Ok(explicit) = env::var("CUT_STUDIO_WORKER")
        && !explicit.is_empty()
    {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Some(p);
        }
    }

    let relative_candidates = [
        Path::new("node_modules/cut-studio/dist/capture/ipc-worker.js"),
        Path::new("dist/capture/ipc-worker.js"),
        Path::new("src/capture/ipc-worker.ts"),
    ];

    for root in search_roots {
        let mut dir = Some(*root);
        while let Some(current) = dir {
            for rel in &relative_candidates {
                let candidate = current.join(rel);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
            if current.join(".git").exists() {
                break;
            }
            dir = current.parent();
        }
    }

    None
}

pub struct RecordCommandOptions {
    pub scene_id: String,
    pub cdp: Option<String>,
    pub rehearse: bool,
    pub fixture: Option<String>,
    pub root_override: Option<String>,
    pub cwd: PathBuf,
    pub stage_host: Option<Arc<dyn StageHost>>,
}

/// Execute `cut-studio record <scene>`: validate config, acquire stage `.busy` lock if VS Code
/// scene, bind local IPC transport, spawn Node worker, supervise capture, and commit take.
pub async fn run_record_command(
    loaded: &LoadedProjectConfig,
    config: &CutStudioConfig,
    options: RecordCommandOptions,
) -> Result<String> {
    let scene = config
        .scenes
        .get(&options.scene_id)
        .ok_or_else(|| CliError::Config(format!("Unknown scene: {}", options.scene_id)))?;

    if options.rehearse && !scene.rehearse {
        return Err(CliError::Config(format!(
            "Scene \"{}\" does not support --rehearse.",
            options.scene_id
        )));
    }

    let config_dir = loaded
        .config_dir
        .as_deref()
        .unwrap_or(options.cwd.as_path());
    let paths =
        resolve_project_paths(loaded, options.root_override.as_deref(), None, &options.cwd)?;
    let module_path = resolve_config_path(&scene.file, config_dir)?;
    if !module_path.is_file() {
        return Err(CliError::Config(format!(
            "Scene module not found for \"{}\": {}",
            options.scene_id,
            module_path.display()
        )));
    }

    // If this scene targets a VS Code stage profile, verify the stage and acquire `.busy` before
    // spawning Node so the supervisor owns the lock for the entire recording.
    let mut _busy_lock: Option<BusyLock> = None;
    let mut stage_handle_cfg: Option<StageHandleConfig> = None;
    let effective_policy: Option<PresentationPolicy>;

    if let Some(ref profile_name) = scene.profile {
        let vscode_cfg = config
            .stage
            .as_ref()
            .and_then(|s| s.vscode.as_ref())
            .ok_or_else(|| {
                CliError::Config(format!(
                    "Scene \"{}\" targets stage profile \"{profile_name}\", but no [stage.vscode] is configured.",
                    options.scene_id
                ))
            })?;
        let profile_cfg = vscode_cfg.profiles.get(profile_name).ok_or_else(|| {
            CliError::Config(format!(
                "Unknown stage profile \"{profile_name}\" for scene \"{}\".",
                options.scene_id
            ))
        })?;
        effective_policy = merge_presentation_policy(
            profile_cfg.policy.as_ref(),
            scene.policy.as_ref(),
            Some(&options.scene_id),
            Some(profile_name),
        )?;

        let manager = StageManager::from_config(vscode_cfg, config_dir, options.stage_host)?;
        let (handle, lock) = manager.acquire_for_recording(profile_name).await?;
        if let Some(ref expected_cdp) = options.cdp
            && expected_cdp != &handle.cdp_url
        {
            return Err(CliError::Stage(format!(
                "Wrong stage endpoint (expected {}, got {expected_cdp})",
                handle.cdp_url
            )));
        }
        let settings = manager.effective_settings(profile_name)?;
        let build_scope = profile_cfg
            .build_scope
            .clone()
            .unwrap_or_else(|| profile_name.clone());

        stage_handle_cfg = Some(StageHandleConfig {
            profile: handle.profile,
            cdp_url: handle.cdp_url,
            browser_path: handle.browser_path,
            workspace: handle.workspace,
            app_contents_path: manager.app_contents_path.to_string_lossy().into_owned(),
            vsix_sha256: handle.vsix_sha256,
            vscode_version: handle.vscode_version,
            extensions: handle.extensions,
            bundled_extensions: handle.bundled_extensions,
            build_scope,
            settings,
        });
        _busy_lock = Some(lock);
    } else {
        effective_policy = scene.policy.clone();
    }

    let worker_script = resolve_worker_script(&[config_dir, options.cwd.as_path()]).ok_or_else(|| {
        CliError::Ipc(
            "Could not find the project-local `cut-studio` Capture SDK worker (`node_modules/cut-studio/dist/capture/ipc-worker.js`). Run `pnpm install` (or `npm install`) in your project before recording.".into(),
        )
    })?;

    let fixture_override = options.fixture.map(|value| {
        if value.contains('/') || value.contains('\\') || value.ends_with(".json") {
            resolve_cli_path(&value, &options.cwd)
                .to_string_lossy()
                .into_owned()
        } else {
            value
        }
    });

    let ctx = RecordSupervisionContext {
        scene_id: options.scene_id.clone(),
        module_path,
        profile: scene.profile.clone(),
        root: paths.root,
        fixtures_dir: paths.fixtures_dir,
        fixture_default: scene.fixture.clone(),
        fixture_override,
        rehearse: options.rehearse,
        cdp: options.cdp,
        producer: config.producer.clone(),
        policy: effective_policy,
        stage_handle: stage_handle_cfg,
        encoder_backend: EncoderBackend::Auto,
    };

    run_worker_over_ipc(&worker_script, config_dir, &ctx).await
}

#[cfg(unix)]
async fn run_worker_over_ipc(
    worker_script: &Path,
    working_dir: &Path,
    ctx: &RecordSupervisionContext,
) -> Result<String> {
    use std::os::unix::fs::PermissionsExt;
    use tokio::net::UnixListener;

    // macOS sockaddr_un.sun_path is limited to 104 bytes including NUL, and TMPDIR under
    // /var/folders/... can exceed 50 bytes. Use a short socket name and fall back to /tmp
    // whenever env::temp_dir() would push the path near the limit.
    let short_id = &Uuid::new_v4().simple().to_string()[..16];
    let dir_name = format!("cs-{short_id}");
    let mut base_dir = env::temp_dir();
    if base_dir
        .join(&dir_name)
        .join("r.sock")
        .to_string_lossy()
        .len()
        >= 96
    {
        base_dir = PathBuf::from("/tmp");
    }
    let ipc_dir = base_dir.join(dir_name);
    fs::create_dir(&ipc_dir)?;
    let _ = fs::set_permissions(&ipc_dir, fs::Permissions::from_mode(0o700));
    let sock_path = ipc_dir.join("r.sock");

    struct SocketDirGuard(PathBuf);
    impl Drop for SocketDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let _sock_guard = SocketDirGuard(ipc_dir);

    let listener = UnixListener::bind(&sock_path)?;
    let _ = fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600));

    let node_bin = env::var("CUT_STUDIO_NODE").unwrap_or_else(|_| "node".to_string());
    let mut child = Command::new(&node_bin)
        .arg(worker_script)
        .current_dir(working_dir)
        .env("CUT_STUDIO_IPC", &sock_path)
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                CliError::Ipc(
                    "Node.js (`node`) was not found on PATH. Install Node >= 22.18.0 and run `pnpm install` before running `cut-studio record`.".into(),
                )
            } else {
                CliError::Io(err)
            }
        })?;

    // Wait for worker connection, early child exit, or Ctrl+C.
    let accept_res = tokio::select! {
        accepted = timeout(Duration::from_secs(30), listener.accept()) => {
            match accepted {
                Ok(Ok((stream, _))) => Ok(stream),
                Ok(Err(err)) => Err(CliError::Io(err)),
                Err(_) => Err(CliError::Ipc("Timed out waiting for Capture SDK worker to connect over IPC.".into())),
            }
        }
        status = child.wait() => {
            let status = status?;
            Err(CliError::Ipc(format!(
                "Capture SDK worker exited before connecting over IPC (status: {status})."
            )))
        }
        _ = tokio::signal::ctrl_c() => {
            let _ = child.kill().await;
            Err(CliError::Ipc("Recording cancelled by signal.".into()))
        }
    };

    let mut stream = match accept_res {
        Ok(s) => s,
        Err(err) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(err);
        }
    };

    let supervise_res = tokio::select! {
        res = supervise_record_connection(&mut stream, ctx) => res,
        _ = tokio::signal::ctrl_c() => {
            let _ = write_ipc_message(
                &mut stream,
                &IpcMessage::Abort(AbortMessage {
                    message: "Recording cancelled by signal.".into(),
                    code: Some("SIGINT".into()),
                }),
            ).await;
            let _ = child.kill().await;
            Err(CliError::Ipc("Recording cancelled by signal.".into()))
        }
    };

    // Give the worker a short window to exit cleanly after receiving `result` / `abort`.
    match timeout(Duration::from_secs(5), child.wait()).await {
        Ok(Ok(status)) => {
            if supervise_res.is_ok() && !status.success() {
                return Err(CliError::Ipc(format!(
                    "Capture SDK worker exited with non-zero status after commit: {status}"
                )));
            }
        }
        _ => {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
    }

    supervise_res
}

#[cfg(windows)]
async fn run_worker_over_ipc(
    worker_script: &Path,
    working_dir: &Path,
    ctx: &RecordSupervisionContext,
) -> Result<String> {
    use tokio::net::windows::named_pipe::ServerOptions;

    let pipe_name = format!(r"\\.\pipe\cut-studio-{}", Uuid::new_v4());
    let mut server = ServerOptions::new()
        .first_pipe_instance(true)
        .create(&pipe_name)?;

    let node_bin = env::var("CUT_STUDIO_NODE").unwrap_or_else(|_| "node".to_string());
    let mut child = Command::new(&node_bin)
        .arg(worker_script)
        .current_dir(working_dir)
        .env("CUT_STUDIO_IPC", &pipe_name)
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                CliError::Ipc(
                    "Node.js (`node`) was not found on PATH. Install Node >= 22.18.0 and run `pnpm install` before running `cut-studio record`.".into(),
                )
            } else {
                CliError::Io(err)
            }
        })?;

    let connect_res = tokio::select! {
        res = timeout(Duration::from_secs(30), server.connect()) => {
            match res {
                Ok(Ok(())) => Ok(()),
                Ok(Err(err)) => Err(CliError::Io(err)),
                Err(_) => Err(CliError::Ipc("Timed out waiting for Capture SDK worker to connect over IPC.".into())),
            }
        }
        status = child.wait() => {
            let status = status?;
            Err(CliError::Ipc(format!(
                "Capture SDK worker exited before connecting over IPC (status: {status})."
            )))
        }
        _ = tokio::signal::ctrl_c() => {
            let _ = child.kill().await;
            Err(CliError::Ipc("Recording cancelled by signal.".into()))
        }
    };

    if let Err(err) = connect_res {
        let _ = child.kill().await;
        let _ = child.wait().await;
        return Err(err);
    }

    let supervise_res = tokio::select! {
        res = supervise_record_connection(&mut server, ctx) => res,
        _ = tokio::signal::ctrl_c() => {
            let _ = write_ipc_message(
                &mut server,
                &IpcMessage::Abort(AbortMessage {
                    message: "Recording cancelled by signal.".into(),
                    code: Some("SIGINT".into()),
                }),
            ).await;
            let _ = child.kill().await;
            Err(CliError::Ipc("Recording cancelled by signal.".into()))
        }
    };

    match timeout(Duration::from_secs(5), child.wait()).await {
        Ok(Ok(status)) => {
            if supervise_res.is_ok() && !status.success() {
                return Err(CliError::Ipc(format!(
                    "Capture SDK worker exited with non-zero status after commit: {status}"
                )));
            }
        }
        _ => {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
    }

    supervise_res
}
