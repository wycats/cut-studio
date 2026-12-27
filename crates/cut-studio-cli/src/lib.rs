//! Native Cut Studio CLI library: `cut-studio.toml` discovery/validation, `ProjectStore`,
//! Studio HTTP server with embedded UI & sample take, macOS VS Code stage manager, and
//! `cut-studio record` IPC supervisor.

pub mod assets;
pub mod config;
pub mod error;
pub mod ipc;
pub mod project;
pub mod record;
pub mod stage;
pub mod studio;

use std::env;
use std::fs;
use std::io::{IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use clap::{Args, Parser, Subcommand};
use cut_studio_core::{CompositionDiagnostic, compose};
use cut_studio_media::{ExportOptions, ExportProgress, export_composition};

use crate::config::{
    EnvOverrides, load_project_config, require_config, resolve_cli_path, resolve_project_paths,
    resolve_studio_port,
};
use crate::error::{CliError, Result};
use crate::project::{ProjectStore, assert_saved_cut_exists, init_cut, list_takes_in_root};
use crate::record::{RecordCommandOptions, run_record_command};
use crate::stage::{StageManager, StageOpenOptions};
use crate::studio::start_studio;

#[derive(Debug, Parser)]
#[command(
    name = "cut-studio",
    version,
    about = "Native Cut Studio CLI — record, review, validate, and export product demos"
)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Debug, Subcommand)]
pub enum Commands {
    /// Record a scene declared in cut-studio.toml via the project-local Capture SDK worker.
    Record {
        /// Scene ID declared under [scenes.<id>] in cut-studio.toml.
        scene: String,
        /// Attach to an existing Chromium / VS Code CDP loopback URL.
        #[arg(long)]
        cdp: Option<String>,
        /// Run in rehearsal mode (requires `rehearse = true` on the scene in cut-studio.toml).
        #[arg(long)]
        rehearse: bool,
        /// Override fixture name (under fixtures_dir) or path to a fixture JSON file.
        #[arg(long)]
        fixture: Option<String>,
        /// Override artifact root directory.
        #[arg(long)]
        root: Option<String>,
        /// Explicit path to cut-studio.toml.
        #[arg(long)]
        config: Option<String>,
    },

    /// List scenes declared in cut-studio.toml.
    Scenes {
        /// Explicit path to cut-studio.toml.
        #[arg(long)]
        config: Option<String>,
    },

    /// Manage cut manifests under <root>/cuts/.
    Cut {
        #[command(subcommand)]
        action: CutAction,
    },

    /// Manage configured VS Code recording stages declared under [stage.vscode].
    Stage {
        #[command(subcommand)]
        action: StageAction,
    },

    /// Launch the local Cut Studio editor HTTP server with embedded Studio UI.
    Studio {
        /// Optional cut name and/or <scene>@<id> pins.
        positionals: Vec<String>,
        /// Override artifact root directory.
        #[arg(long)]
        root: Option<String>,
        /// Loopback port to bind (defaults to PORT env or 4178).
        #[arg(long)]
        port: Option<u16>,
        /// Explicit path to cut-studio.toml.
        #[arg(long)]
        config: Option<String>,
    },

    /// Export a cut to a fast-start BT.709 H.264 MP4 and WebVTT sidecar natively.
    Export {
        /// Optional cut name and/or <scene>@<id> pins.
        positionals: Vec<String>,
        /// Override artifact root directory.
        #[arg(long)]
        root: Option<String>,
        /// Output MP4 destination path (defaults to <root>/exports/<cut>.mp4).
        #[arg(long)]
        out: Option<String>,
        /// Explicit path to cut-studio.toml.
        #[arg(long)]
        config: Option<String>,
    },

    /// Validate a saved cut manifest and print composition summary and advisory warnings.
    Validate {
        /// Optional cut name (defaults to default_cut).
        cut: Option<String>,
        /// Override artifact root directory.
        #[arg(long)]
        root: Option<String>,
        /// Explicit path to cut-studio.toml.
        #[arg(long)]
        config: Option<String>,
    },

    /// List recorded takes under <root>/takes/.
    Takes {
        /// Override artifact root directory.
        #[arg(long)]
        root: Option<String>,
        /// Include the embedded studio@example sample take.
        #[arg(long)]
        sample: bool,
        /// Explicit path to cut-studio.toml.
        #[arg(long)]
        config: Option<String>,
    },

    /// Zero-config ad hoc macOS VS Code stage commands.
    Vscode {
        #[command(subcommand)]
        command: VscodeCommand,
    },
}

#[derive(Debug, Subcommand)]
pub enum CutAction {
    /// Initialize <root>/cuts/<cut>.json from explicit pins or latest recorded takes.
    Init {
        /// Optional cut name and/or <scene>@<id> pins.
        positionals: Vec<String>,
        /// Overwrite an existing cut file.
        #[arg(long)]
        force: bool,
        /// Override artifact root directory.
        #[arg(long)]
        root: Option<String>,
        /// Explicit path to cut-studio.toml.
        #[arg(long)]
        config: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
pub enum StageAction {
    /// Open an isolated VS Code stage for a configured profile.
    Open {
        profile: String,
        workspace: String,
        #[arg(long)]
        vsix: Option<String>,
        #[arg(long)]
        port: Option<u16>,
        #[arg(long)]
        config: Option<String>,
    },
    /// Check status of one or all configured VS Code stage profiles.
    Status {
        profile: Option<String>,
        #[arg(long)]
        config: Option<String>,
    },
    /// Close a running configured VS Code stage profile.
    Close {
        profile: String,
        #[arg(long)]
        config: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
pub enum VscodeCommand {
    /// Manage ad hoc VS Code stages without cut-studio.toml.
    Stage {
        #[command(subcommand)]
        action: AdHocStageAction,
    },
}

#[derive(Debug, Args)]
pub struct AdHocStageCommon {
    #[arg(long, default_value = "default")]
    pub profile: String,
    #[arg(long)]
    pub port: Option<u16>,
    #[arg(long = "stage-root")]
    pub stage_root: Option<String>,
}

#[derive(Debug, Subcommand)]
pub enum AdHocStageAction {
    Open {
        workspace: String,
        #[arg(long)]
        vsix: Option<String>,
        #[command(flatten)]
        common: AdHocStageCommon,
    },
    Status {
        #[command(flatten)]
        common: AdHocStageCommon,
    },
    Close {
        #[command(flatten)]
        common: AdHocStageCommon,
    },
}

pub fn parse_cut_and_pins(positionals: &[String]) -> (Option<&str>, Vec<String>) {
    if positionals.is_empty() {
        return (None, Vec::new());
    }
    if positionals[0].contains('@') {
        return (None, positionals.to_vec());
    }
    (Some(positionals[0].as_str()), positionals[1..].to_vec())
}

fn print_diagnostics(diagnostics: &[CompositionDiagnostic]) {
    for diag in diagnostics {
        match diag {
            CompositionDiagnostic::MixedBuild(d) => {
                eprintln!("Warning [mixed-build]: {}", d.message);
            }
            CompositionDiagnostic::RealtimeOverride(d) => {
                eprintln!("Warning [realtime-override]: {}", d.message);
            }
        }
    }
}

pub async fn run_cli(cli: Cli) -> Result<()> {
    let cwd = env::current_dir()?;
    run_cli_in(cli, &cwd).await
}

pub async fn run_cli_in(cli: Cli, cwd: &Path) -> Result<()> {
    match cli.command {
        Commands::Scenes { config } => {
            let loaded = load_project_config(config.as_deref(), cwd)?;
            let cfg = require_config(&loaded, "scenes")?;
            for (id, scene) in &cfg.scenes {
                let target = match scene.profile {
                    Some(ref profile) => format!("vscode:{profile}"),
                    None => "web".to_string(),
                };
                let mut extras = Vec::new();
                if let Some(ref fixture) = scene.fixture {
                    extras.push(format!("fixture:{fixture}"));
                }
                if scene.rehearse {
                    extras.push("rehearse".to_string());
                }
                if extras.is_empty() {
                    println!("{id}\t{target}");
                } else {
                    println!("{id}\t{target}\t{}", extras.join(" "));
                }
            }
            Ok(())
        }

        Commands::Record {
            scene,
            cdp,
            rehearse,
            fixture,
            root,
            config,
        } => {
            let loaded = load_project_config(config.as_deref(), cwd)?;
            let cfg = require_config(&loaded, "record")?;
            let pin = run_record_command(
                &loaded,
                cfg,
                RecordCommandOptions {
                    scene_id: scene,
                    cdp,
                    rehearse,
                    fixture,
                    root_override: root,
                    cwd: cwd.to_path_buf(),
                    stage_host: None,
                },
            )
            .await?;
            println!("Recorded {pin}");
            Ok(())
        }

        Commands::Takes {
            root,
            sample,
            config,
        } => {
            let loaded = load_project_config(config.as_deref(), cwd)?;
            let paths = resolve_project_paths(&loaded, root.as_deref(), None, cwd)?;
            let takes = list_takes_in_root(&paths.root, sample)?;
            for take in takes {
                let badges: Vec<String> = take
                    .badges
                    .iter()
                    .map(|b| format!("[{}]", b.label))
                    .collect();
                if badges.is_empty() {
                    println!("{}\t{}ms\t{}", take.pin, take.duration_ms, take.media);
                } else {
                    println!(
                        "{}\t{}ms\t{}\t{}",
                        take.pin,
                        take.duration_ms,
                        take.media,
                        badges.join(" ")
                    );
                }
            }
            Ok(())
        }

        Commands::Cut { action } => match action {
            CutAction::Init {
                positionals,
                force,
                root,
                config,
            } => {
                let (positional_cut, pins) = parse_cut_and_pins(&positionals);
                let loaded = load_project_config(config.as_deref(), cwd)?;
                let paths = resolve_project_paths(&loaded, root.as_deref(), positional_cut, cwd)?;
                let scene_order = loaded.scene_order();
                let res = init_cut(&paths.root, &paths.default_cut, &pins, &scene_order, force)?;
                println!(
                    "Initialized cut \"{}\" ({} clip(s)) at {}",
                    paths.default_cut,
                    res.cut.clips.len(),
                    res.path.display()
                );
                Ok(())
            }
        },

        Commands::Validate { cut, root, config } => {
            if let Some(ref c) = cut
                && c.contains('@')
            {
                return Err(CliError::Usage(
                    "Expected: cut-studio validate [cut] [--root <dir>] [--config <path>]".into(),
                ));
            }
            let loaded = load_project_config(config.as_deref(), cwd)?;
            let paths = resolve_project_paths(&loaded, root.as_deref(), cut.as_deref(), cwd)?;
            assert_saved_cut_exists(&paths.root, &paths.default_cut)?;

            let scene_order = loaded.scene_order();
            let store = ProjectStore::open(&paths.root, &paths.default_cut, &[], &scene_order)?;
            let project = store.snapshot().await;
            let composition = compose(&project.cut, &project.takes)?;
            print_diagnostics(&composition.diagnostics);
            let out = composition.output;
            println!(
                "Valid cut \"{}\": {} clip(s), {} frames ({}ms) at {}x{} ({}x)",
                paths.default_cut,
                composition.clips.len(),
                out.frame_count,
                composition.duration_ms,
                out.width,
                out.height,
                out.device_scale_factor.as_u32()
            );
            Ok(())
        }

        Commands::Studio {
            positionals,
            root,
            port,
            config,
        } => {
            let (positional_cut, pins) = parse_cut_and_pins(&positionals);
            let loaded = load_project_config(config.as_deref(), cwd)?;
            let paths = resolve_project_paths(&loaded, root.as_deref(), positional_cut, cwd)?;
            let scene_order = loaded.scene_order();
            let store = ProjectStore::open(&paths.root, &paths.default_cut, &pins, &scene_order)?;

            let env_overrides = EnvOverrides::from_process();
            let resolved_port = resolve_studio_port(port, &env_overrides)?;
            let server = start_studio(store, resolved_port).await?;
            println!("Cut Studio: {}", server.origin);

            tokio::signal::ctrl_c().await?;
            server.close().await;
            Ok(())
        }

        Commands::Export {
            positionals,
            root,
            out,
            config,
        } => {
            let (positional_cut, pins) = parse_cut_and_pins(&positionals);
            let loaded = load_project_config(config.as_deref(), cwd)?;
            let paths = resolve_project_paths(&loaded, root.as_deref(), positional_cut, cwd)?;
            if pins.is_empty() {
                assert_saved_cut_exists(&paths.root, &paths.default_cut)?;
            }

            let scene_order = loaded.scene_order();
            let store = ProjectStore::open(&paths.root, &paths.default_cut, &pins, &scene_order)?;

            let output = match out {
                Some(ref raw) => resolve_cli_path(raw, cwd),
                None => paths
                    .root
                    .join("exports")
                    .join(format!("{}.mp4", paths.default_cut)),
            };
            let output_str = output.to_string_lossy();
            if !output_str.ends_with(".mp4") {
                return Err(CliError::Usage("Expected MP4 destination".into()));
            }
            if let Some(parent) = output.parent() {
                fs::create_dir_all(parent)?;
            }
            let vtt_output = PathBuf::from(format!("{}.vtt", &output_str[..output_str.len() - 4]));

            let project = store.snapshot().await;
            let composition = compose(&project.cut, &project.takes)?;
            print_diagnostics(&composition.diagnostics);

            let (media_paths, _temp_guards) = store.materialize_media_paths(&composition).await?;
            let is_tty = std::io::stderr().is_terminal();
            let cut_label = paths.default_cut.clone();
            let last_milestone = Arc::new(AtomicU64::new(0));
            let progress_cb = Arc::new(move |p: ExportProgress| {
                let pct = (p.frames_done * 100)
                    .checked_div(p.total_frames)
                    .unwrap_or(100);
                let secs = p.elapsed.as_secs_f64();
                let fps = if secs > 0.05 {
                    (p.frames_done as f64) / secs
                } else {
                    0.0
                };
                if is_tty {
                    let eta_str = if fps > 0.5 && p.frames_done < p.total_frames {
                        let rem = ((p.total_frames - p.frames_done) as f64 / fps).ceil() as u64;
                        format!(", ETA {rem}s")
                    } else {
                        String::new()
                    };
                    let mut err = std::io::stderr().lock();
                    let _ = write!(
                        err,
                        "\r\x1b[2KExporting {cut_label}: {}/{} frames ({pct}%, {:.0} fps{eta_str})",
                        p.frames_done, p.total_frames, fps
                    );
                    let _ = err.flush();
                } else {
                    let milestone = (pct / 25) * 25;
                    let prev = last_milestone.load(Ordering::Relaxed);
                    if milestone > prev && milestone < 100 && p.total_frames >= 120 {
                        last_milestone.store(milestone, Ordering::Relaxed);
                        eprintln!(
                            "Exporting {cut_label}: {}/{} frames ({pct}%, {:.0} fps)",
                            p.frames_done, p.total_frames, fps
                        );
                    }
                }
            });

            let started = Instant::now();
            let export_opts = ExportOptions {
                vtt_output: Some(vtt_output),
                on_progress: Some(progress_cb),
                ..ExportOptions::default()
            };
            let export_result =
                export_composition(&composition, &media_paths, &output, &export_opts);
            if is_tty {
                let mut err = std::io::stderr().lock();
                let _ = write!(err, "\r\x1b[2K");
                let _ = err.flush();
            }
            let result = export_result?;
            let elapsed = started.elapsed().as_secs_f64();
            let avg_fps = if elapsed > 0.001 {
                (result.frame_count as f64) / elapsed
            } else {
                0.0
            };
            println!(
                "Rendered {} and WebVTT sidecar ({} frames in {:.1}s, {:.0} fps, {})",
                output.display(),
                result.frame_count,
                elapsed,
                avg_fps,
                result.encoder_backend
            );
            Ok(())
        }

        Commands::Stage { action } => run_configured_stage(action, cwd).await,
        Commands::Vscode { command } => match command {
            VscodeCommand::Stage { action } => run_ad_hoc_stage(action, cwd).await,
        },
    }
}

async fn run_configured_stage(action: StageAction, cwd: &Path) -> Result<()> {
    let (config_arg, action_name) = match &action {
        StageAction::Open { config, .. } => (config.as_deref(), "stage open"),
        StageAction::Status { config, .. } => (config.as_deref(), "stage status"),
        StageAction::Close { config, .. } => (config.as_deref(), "stage close"),
    };

    let loaded = load_project_config(config_arg, cwd)?;
    let cfg = require_config(&loaded, action_name)?;
    let vscode_cfg = cfg
        .stage
        .as_ref()
        .and_then(|s| s.vscode.as_ref())
        .ok_or_else(|| {
            CliError::Config(
                "No [stage.vscode] is configured in cut-studio.toml. Define [stage.vscode.profiles.<name>] or use \"cut-studio vscode stage\" for ad hoc stages.".into(),
            )
        })?;
    let config_dir = loaded.config_dir.as_deref().unwrap_or(cwd);
    let manager = StageManager::from_config(vscode_cfg, config_dir, None)?;

    match action {
        StageAction::Status { profile, .. } => {
            if let Some(profile_name) = profile {
                let handle = manager.status(&profile_name).await?;
                match handle {
                    Some(h) => println!("{profile_name}: {} (pid {})", h.cdp_url, h.pid),
                    None => println!("{profile_name}: closed"),
                }
                return Ok(());
            }

            let mut failures = Vec::new();
            for profile_name in manager.profile_names() {
                match manager.status(&profile_name).await {
                    Ok(Some(h)) => println!("{profile_name}: {} (pid {})", h.cdp_url, h.pid),
                    Ok(None) => println!("{profile_name}: closed"),
                    Err(err) => {
                        println!("{profile_name}: error ({err})");
                        failures.push(format!("{profile_name}: {err}"));
                    }
                }
            }
            if !failures.is_empty() {
                return Err(CliError::Stage(format!(
                    "Stage status check failed ({})",
                    failures.join("; ")
                )));
            }
            Ok(())
        }

        StageAction::Close { profile, .. } => {
            manager.close(&profile).await?;
            println!("{profile}: closed");
            Ok(())
        }

        StageAction::Open {
            profile,
            workspace,
            vsix,
            port,
            ..
        } => {
            let ws_path = resolve_cli_path(&workspace, cwd);
            let vsix_path = vsix.as_deref().map(|v| resolve_cli_path(v, cwd));
            println!("Opening isolated {profile} VS Code stage; startup may activate it.");
            let handle = manager
                .open(
                    &profile,
                    &ws_path,
                    &StageOpenOptions {
                        port,
                        vsix: vsix_path,
                    },
                )
                .await?;
            println!("Stage ready: {}", handle.cdp_url);
            Ok(())
        }
    }
}

async fn run_ad_hoc_stage(action: AdHocStageAction, cwd: &Path) -> Result<()> {
    match action {
        AdHocStageAction::Status { common } => {
            let stage_root = common
                .stage_root
                .as_deref()
                .map(|r| resolve_cli_path(r, cwd));
            let manager = StageManager::ad_hoc(
                &common.profile,
                common.port.unwrap_or(9322),
                stage_root,
                None,
            )?;
            let handle = manager.status(&common.profile).await?;
            match handle {
                Some(h) => println!("{}: {} (pid {})", common.profile, h.cdp_url, h.pid),
                None => println!("{}: closed", common.profile),
            }
            Ok(())
        }

        AdHocStageAction::Close { common } => {
            let stage_root = common
                .stage_root
                .as_deref()
                .map(|r| resolve_cli_path(r, cwd));
            let manager = StageManager::ad_hoc(
                &common.profile,
                common.port.unwrap_or(9322),
                stage_root,
                None,
            )?;
            manager.close(&common.profile).await?;
            println!("{}: closed", common.profile);
            Ok(())
        }

        AdHocStageAction::Open {
            workspace,
            vsix,
            common,
        } => {
            let stage_root = common
                .stage_root
                .as_deref()
                .map(|r| resolve_cli_path(r, cwd));
            let port = common.port.unwrap_or(9322);
            let manager = StageManager::ad_hoc(&common.profile, port, stage_root, None)?;
            let ws_path = resolve_cli_path(&workspace, cwd);
            let vsix_path = vsix.as_deref().map(|v| resolve_cli_path(v, cwd));
            println!(
                "Opening isolated {} VS Code stage; startup may activate it.",
                common.profile
            );
            let handle = manager
                .open(
                    &common.profile,
                    &ws_path,
                    &StageOpenOptions {
                        port: common.port,
                        vsix: vsix_path,
                    },
                )
                .await?;
            println!("Stage ready: {}", handle.cdp_url);
            Ok(())
        }
    }
}
