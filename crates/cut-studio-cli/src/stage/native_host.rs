use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use indexmap::IndexMap;
use serde_json::Value;
use tokio::net::TcpListener;
use tokio::process::Command;
use tokio::time::timeout;

use crate::config::VscodeProfileConfig;
use crate::error::{CliError, Result};
use crate::stage::cdp::{http_get_loopback, warm_do_not_disturb_cdp};
use crate::stage::extensions::{
    read_bundled_extensions, read_installed_extensions, read_vscode_version,
    read_vsix_package_json, validate_vsix_manifest,
};
use crate::stage::{
    BoxFuture, StageHandle, StageHost, StageInspection, assert_user_data_socket_path,
    process_stage_environment,
};

pub struct NativeStageHost {
    app_contents_path: PathBuf,
    profiles: IndexMap<String, VscodeProfileConfig>,
    stage_settings: BTreeMap<String, Value>,
}

impl NativeStageHost {
    pub fn new(
        app_contents_path: PathBuf,
        profiles: IndexMap<String, VscodeProfileConfig>,
        stage_settings: BTreeMap<String, Value>,
    ) -> Self {
        Self {
            app_contents_path,
            profiles,
            stage_settings,
        }
    }

    fn code_bin(&self) -> PathBuf {
        self.app_contents_path.join("MacOS/Code")
    }

    fn app_resources(&self) -> PathBuf {
        self.app_contents_path.join("Resources/app")
    }

    fn status_bar_hidden(&self, profile: &str) -> bool {
        let profile_val = self
            .profiles
            .get(profile)
            .and_then(|p| p.settings.get("workbench.statusBar.visible"));
        let global_val = self.stage_settings.get("workbench.statusBar.visible");
        profile_val.or(global_val) == Some(&Value::Bool(false))
    }
}

impl StageHost for NativeStageHost {
    fn install<'a>(
        &'a self,
        profile: &'a str,
        args: &'a [String],
        vsix_path: &'a Path,
    ) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            if let Some(req) = self.profiles.get(profile).and_then(|p| p.vsix.as_ref()) {
                let manifest = read_vsix_package_json(vsix_path)?;
                validate_vsix_manifest(&manifest, req, vsix_path)?;
            }

            let code_cli = self.app_resources().join("bin/code");
            let mut cmd = Command::new(&code_cli);
            cmd.env_clear()
                .envs(process_stage_environment())
                .args(args)
                .arg("--install-extension")
                .arg(vsix_path)
                .arg("--force");

            let output = timeout(Duration::from_secs(120), cmd.output())
                .await
                .map_err(|_| CliError::Stage("Timed out installing VSIX".into()))??;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr);
                return Err(CliError::Stage(format!(
                    "Failed to install VSIX: {}",
                    stderr.trim()
                )));
            }
            Ok(())
        })
    }

    fn launch<'a>(&'a self, args: &'a [String], port: u16) -> BoxFuture<'a, Result<u32>> {
        Box::pin(async move {
            if let Some(user_data_arg) = args.iter().find(|a| a.starts_with("--user-data-dir=")) {
                let dir = Path::new(&user_data_arg["--user-data-dir=".len()..]);
                assert_user_data_socket_path(dir, cfg!(target_os = "macos"))?;
            }

            let listener = TcpListener::bind(("127.0.0.1", port)).await?;
            drop(listener);

            let mut cmd = Command::new(self.code_bin());
            cmd.env_clear()
                .envs(process_stage_environment())
                .args(args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());

            #[cfg(unix)]
            {
                cmd.process_group(0);
            }

            let child = cmd.spawn()?;
            child
                .id()
                .ok_or_else(|| CliError::Stage("VS Code did not start".into()))
        })
    }

    fn running<'a>(&'a self, pid: u32, user_data: &'a Path) -> BoxFuture<'a, Result<bool>> {
        Box::pin(async move {
            let output = Command::new("/bin/ps")
                .args(["-ww", "-p", &pid.to_string(), "-o", "command="])
                .output()
                .await?;
            if !output.status.success() {
                if output.status.code() == Some(1) {
                    return Ok(false);
                }
                return Err(CliError::Stage(format!(
                    "/bin/ps failed with status {}",
                    output.status
                )));
            }
            let stdout = String::from_utf8_lossy(&output.stdout);
            let code_prefix = format!("{} ", self.code_bin().display());
            let user_data_flag = format!("--user-data-dir={} ", user_data.display());
            Ok(stdout.starts_with(&code_prefix) && stdout.contains(&user_data_flag))
        })
    }

    fn endpoint<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move {
            let bytes = http_get_loopback(url, "/json/version", Duration::from_secs(1))
                .await
                .ok()?;
            let info: Value = serde_json::from_slice(&bytes).ok()?;
            let ws_url = info.get("webSocketDebuggerUrl")?.as_str()?;
            let after_scheme = ws_url
                .strip_prefix("ws://")
                .or_else(|| ws_url.strip_prefix("wss://"))?;
            let path_idx = after_scheme.find('/')?;
            Some(after_scheme[path_idx..].to_string())
        })
    }

    fn stop<'a>(&'a self, pid: u32) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            #[cfg(unix)]
            {
                let status = Command::new("/bin/kill")
                    .args(["-TERM", &pid.to_string()])
                    .status()
                    .await?;
                if !status.success() {
                    return Err(CliError::Stage(format!(
                        "Failed to send SIGTERM to stage pid {pid}"
                    )));
                }
                Ok(())
            }
            #[cfg(not(unix))]
            {
                let _ = pid;
                Err(CliError::Stage(
                    "VS Code stage stop is only supported on Unix/macOS".into(),
                ))
            }
        })
    }

    fn warm<'a>(&'a self, handle: &'a StageHandle) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            if self.status_bar_hidden(&handle.profile) {
                return Ok(());
            }
            warm_do_not_disturb_cdp(&handle.cdp_url).await
        })
    }

    fn inspect<'a>(&'a self, extensions_dir: &'a Path) -> BoxFuture<'a, Result<StageInspection>> {
        Box::pin(async move {
            let app_resources = self.app_resources();
            let vscode_version = read_vscode_version(&app_resources)?;
            let extensions = read_installed_extensions(extensions_dir)?;
            let bundled_extensions = read_bundled_extensions(&app_resources)?;
            Ok(StageInspection {
                vscode_version,
                extensions,
                bundled_extensions: Some(bundled_extensions),
            })
        })
    }
}
