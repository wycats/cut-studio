pub mod cdp;
pub mod extensions;
pub mod jsonc;
pub mod lock;
pub mod native_host;

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use cut_studio_core::evidence::validate_name;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::time::sleep;

use crate::config::{VscodeProfileConfig, VscodeStageConfig, home_dir, resolve_config_path};
use crate::error::{CliError, Result};

pub use cdp::{http_get_loopback, warm_do_not_disturb_cdp};
pub use extensions::{
    InstalledExtension, hash_vsix, read_bundled_extensions, read_installed_extensions,
    read_vscode_version, read_vsix_package_json, validate_vsix_manifest,
};
pub use jsonc::{configure_settings, publish_json, strip_jsonc};
pub use lock::BusyLock;
pub use native_host::NativeStageHost;

pub const DEFAULT_APP_CONTENTS: &str = "/Applications/Visual Studio Code.app/Contents";
const MACOS_SOCKET_PATH_LIMIT: usize = 103;
const VSCODE_SOCKET_SAMPLE: &str = "1.999-main.sock";

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StageHandle {
    pub profile: String,
    pub workspace: String,
    pub pid: u32,
    pub cdp_url: String,
    pub browser_path: String,
    pub vsix_sha256: Option<String>,
    pub vscode_version: String,
    pub extensions: Vec<InstalledExtension>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundled_extensions: Option<Vec<InstalledExtension>>,
}

impl StageHandle {
    pub fn validate(&self) -> Result<()> {
        validate_name(&self.profile)?;
        if self.workspace.is_empty() {
            return Err(CliError::Stage(
                "Stage handle workspace must not be empty".into(),
            ));
        }
        if self.pid == 0 {
            return Err(CliError::Stage("Stage handle pid must be positive".into()));
        }
        validate_loopback_endpoint(&self.cdp_url)?;
        validate_browser_path(&self.browser_path)?;
        if let Some(ref sha) = self.vsix_sha256
            && (sha.len() != 64 || !sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        {
            return Err(CliError::Stage(
                "Stage handle vsixSha256 must be 64 lowercase hex characters".into(),
            ));
        }
        if self.vscode_version.is_empty() {
            return Err(CliError::Stage(
                "Stage handle vscodeVersion must not be empty".into(),
            ));
        }
        for ext in &self.extensions {
            if ext.id.is_empty() || ext.version.is_empty() {
                return Err(CliError::Stage("Invalid installed extension entry".into()));
            }
        }
        if let Some(ref bundled) = self.bundled_extensions {
            for ext in bundled {
                if ext.id.is_empty() || ext.version.is_empty() {
                    return Err(CliError::Stage("Invalid bundled extension entry".into()));
                }
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct StageInspection {
    pub vscode_version: String,
    pub extensions: Vec<InstalledExtension>,
    pub bundled_extensions: Option<Vec<InstalledExtension>>,
}

#[derive(Debug, Clone, Default)]
pub struct StageOpenOptions {
    pub port: Option<u16>,
    pub vsix: Option<PathBuf>,
}

pub trait StageHost: Send + Sync {
    fn install<'a>(
        &'a self,
        profile: &'a str,
        args: &'a [String],
        vsix_path: &'a Path,
    ) -> BoxFuture<'a, Result<()>>;

    fn launch<'a>(&'a self, args: &'a [String], port: u16) -> BoxFuture<'a, Result<u32>>;

    fn running<'a>(&'a self, pid: u32, user_data: &'a Path) -> BoxFuture<'a, Result<bool>>;

    fn endpoint<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Option<String>>;

    fn stop<'a>(&'a self, pid: u32) -> BoxFuture<'a, Result<()>>;

    fn warm<'a>(&'a self, handle: &'a StageHandle) -> BoxFuture<'a, Result<()>>;

    fn inspect<'a>(&'a self, extensions_dir: &'a Path) -> BoxFuture<'a, Result<StageInspection>>;
}

pub fn default_storage_root() -> Result<PathBuf> {
    let home = home_dir().ok_or_else(|| {
        CliError::Stage("Could not determine home directory for default stage storage root".into())
    })?;
    Ok(home.join("Library/Application Support/cut-studio-vscode"))
}

pub fn default_stage_settings() -> Map<String, Value> {
    let mut map = Map::new();
    map.insert(
        "workbench.colorTheme".into(),
        Value::String("Default Dark Modern".into()),
    );
    map.insert(
        "workbench.startupEditor".into(),
        Value::String("none".into()),
    );
    map.insert("workbench.tips.enabled".into(), Value::Bool(false));
    map.insert(
        "git.openRepositoryInParentFolders".into(),
        Value::String("never".into()),
    );
    map.insert("git.autoRepositoryDetection".into(), Value::Bool(false));
    map.insert("window.commandCenter".into(), Value::Bool(true));
    map.insert("window.zoomLevel".into(), json!(0));
    map.insert(
        "window.newWindowDimensions".into(),
        Value::String("default".into()),
    );
    map.insert("window.restoreWindows".into(), Value::String("none".into()));
    map.insert("extensions.autoCheckUpdates".into(), Value::Bool(false));
    map.insert("extensions.autoUpdate".into(), Value::Bool(false));
    map.insert("extensions.ignoreRecommendations".into(), Value::Bool(true));
    map.insert("update.mode".into(), Value::String("none".into()));
    map.insert("update.showReleaseNotes".into(), Value::Bool(false));
    map.insert("settingsSync.enabled".into(), Value::Bool(false));
    map.insert("window.title".into(), Value::String("${rootName}".into()));
    map.insert(
        "telemetry.telemetryLevel".into(),
        Value::String("off".into()),
    );
    map
}

pub fn stage_environment(
    vars: impl IntoIterator<Item = (String, String)>,
) -> BTreeMap<String, String> {
    vars.into_iter()
        .filter(|(k, _)| k != "ELECTRON_RUN_AS_NODE" && !k.starts_with("VSCODE_"))
        .collect()
}

pub fn process_stage_environment() -> BTreeMap<String, String> {
    stage_environment(env::vars())
}

pub fn assert_user_data_socket_path(user_data_dir: &Path, is_darwin: bool) -> Result<()> {
    if !is_darwin {
        return Ok(());
    }
    let sample_socket_path = user_data_dir.join(VSCODE_SOCKET_SAMPLE);
    let sample_str = sample_socket_path.to_string_lossy();
    let byte_len = sample_str.len();
    if byte_len > MACOS_SOCKET_PATH_LIMIT {
        return Err(CliError::Stage(format!(
            "Stage user-data path \"{}\" exceeds macOS's {MACOS_SOCKET_PATH_LIMIT}-byte Unix socket limit for VS Code IPC ({byte_len} bytes for \"{sample_str}\"); configure a shorter storage_root (for example ~/.cache/<name>).",
            user_data_dir.display()
        )));
    }
    Ok(())
}

pub fn validate_loopback_endpoint(url: &str) -> Result<u16> {
    let Some(port_str) = url.strip_prefix("http://127.0.0.1:") else {
        return Err(CliError::Stage(format!(
            "Expected loopback endpoint http://127.0.0.1:<port>, got {url:?}"
        )));
    };
    if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
        return Err(CliError::Stage(format!(
            "Invalid loopback endpoint port in {url:?}"
        )));
    }
    let port: u16 = port_str
        .parse()
        .map_err(|_| CliError::Stage(format!("Loopback port out of range in {url:?}")))?;
    if port == 0 {
        return Err(CliError::Stage("Loopback port must be in 1..=65535".into()));
    }
    Ok(port)
}

pub fn validate_browser_path(path: &str) -> Result<()> {
    let Some(rest) = path.strip_prefix("/devtools/browser/") else {
        return Err(CliError::Stage(format!("Invalid browserPath: {path:?}")));
    };
    if rest.is_empty()
        || !rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(CliError::Stage(format!("Invalid browserPath: {path:?}")));
    }
    Ok(())
}

pub struct StageManager {
    pub storage_root: PathBuf,
    pub app_contents_path: PathBuf,
    pub settings: BTreeMap<String, Value>,
    pub profiles: IndexMap<String, VscodeProfileConfig>,
    host: Arc<dyn StageHost>,
    startup_timeout: Duration,
    stop_timeout: Duration,
    poll_interval: Duration,
}

impl StageManager {
    pub fn from_config(
        cfg: &VscodeStageConfig,
        config_dir: &Path,
        host: Option<Arc<dyn StageHost>>,
    ) -> Result<Self> {
        if cfg.profiles.is_empty() {
            return Err(CliError::Stage(
                "At least one stage profile must be configured".into(),
            ));
        }
        for name in cfg.profiles.keys() {
            validate_name(name)?;
        }

        let storage_root = match cfg.storage_root {
            Some(ref raw) => resolve_config_path(raw, config_dir)?,
            None => default_storage_root()?,
        };
        let app_contents_path = PathBuf::from(
            cfg.app_contents_path
                .as_deref()
                .unwrap_or(DEFAULT_APP_CONTENTS),
        );

        let host = host.unwrap_or_else(|| {
            Arc::new(NativeStageHost::new(
                app_contents_path.clone(),
                cfg.profiles.clone(),
                cfg.settings.clone(),
            ))
        });

        Ok(Self {
            storage_root,
            app_contents_path,
            settings: cfg.settings.clone(),
            profiles: cfg.profiles.clone(),
            host,
            startup_timeout: Duration::from_secs(45),
            stop_timeout: Duration::from_secs(30),
            poll_interval: Duration::from_millis(250),
        })
    }

    pub fn ad_hoc(
        profile: &str,
        default_port: u16,
        storage_root: Option<PathBuf>,
        host: Option<Arc<dyn StageHost>>,
    ) -> Result<Self> {
        validate_name(profile)?;
        if default_port == 0 {
            return Err(CliError::Stage("Port must be in 1..=65535".into()));
        }
        let mut profiles = IndexMap::new();
        profiles.insert(
            profile.to_string(),
            VscodeProfileConfig {
                default_port,
                build_scope: None,
                proposed_api_extensions: Vec::new(),
                vsix: None,
                settings: BTreeMap::new(),
                policy: None,
            },
        );
        let cfg = VscodeStageConfig {
            storage_root: storage_root.map(|p| p.to_string_lossy().into_owned()),
            app_contents_path: None,
            settings: BTreeMap::new(),
            profiles,
        };
        Self::from_config(&cfg, Path::new("."), host)
    }

    pub fn with_timings(mut self, startup_timeout: Duration, poll_interval: Duration) -> Self {
        self.startup_timeout = startup_timeout;
        self.poll_interval = poll_interval;
        self
    }

    pub fn profile_names(&self) -> Vec<String> {
        self.profiles.keys().cloned().collect()
    }

    pub fn effective_settings(&self, profile: &str) -> Result<Map<String, Value>> {
        let profile_cfg = self.require_profile(profile)?;
        let mut merged = default_stage_settings();
        for (k, v) in &self.settings {
            merged.insert(k.clone(), v.clone());
        }
        for (k, v) in &profile_cfg.settings {
            merged.insert(k.clone(), v.clone());
        }
        Ok(merged)
    }

    fn require_profile(&self, profile: &str) -> Result<&VscodeProfileConfig> {
        self.profiles.get(profile).ok_or_else(|| {
            let known: Vec<&str> = self.profiles.keys().map(String::as_str).collect();
            CliError::Stage(format!(
                "Unknown stage profile \"{profile}\" (configured: {})",
                known.join(", ")
            ))
        })
    }

    pub fn profile_dir(&self, profile: &str) -> Result<PathBuf> {
        self.require_profile(profile)?;
        Ok(self.storage_root.join(profile))
    }

    fn handle_path(&self, profile: &str) -> Result<PathBuf> {
        Ok(self.profile_dir(profile)?.join("stage-handle.json"))
    }

    fn user_data_dir(&self, profile: &str) -> Result<PathBuf> {
        Ok(self.profile_dir(profile)?.join("user-data"))
    }

    async fn current(&self, profile: &str) -> Result<Option<StageHandle>> {
        let path = self.handle_path(profile)?;
        let raw = match fs::read_to_string(&path) {
            Ok(content) => content,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err.into()),
        };

        let handle: StageHandle = serde_json::from_str(&raw)?;
        handle.validate()?;
        if handle.profile != profile {
            return Err(CliError::Stage("Stage profile mismatch".into()));
        }

        let user_data = self.user_data_dir(profile)?;
        if self.host.running(handle.pid, &user_data).await? {
            Ok(Some(handle))
        } else {
            Ok(None)
        }
    }

    async fn stop_pid(&self, profile: &str, pid: u32) -> Result<()> {
        let user_data = self.user_data_dir(profile)?;
        if !self.host.running(pid, &user_data).await? {
            return Ok(());
        }

        self.host.stop(pid).await?;
        let started = Instant::now();
        let deadline = started + self.stop_timeout;
        let retry_at = started + self.stop_timeout / 3;
        let mut retried = false;

        while Instant::now() < deadline {
            if !self.host.running(pid, &user_data).await? {
                return Ok(());
            }
            if !retried && Instant::now() >= retry_at {
                retried = true;
                // Electron on macOS can defer or drop an early SIGTERM during startup/focus handoff;
                // send one follow-up SIGTERM if the process is still alive after the initial grace window.
                let _ = self.host.stop(pid).await;
            }
            sleep(self.poll_interval).await;
        }

        if !self.host.running(pid, &user_data).await? {
            return Ok(());
        }

        Err(CliError::Stage(
            "Stage is still running; close it manually".into(),
        ))
    }

    pub async fn status(&self, profile: &str) -> Result<Option<StageHandle>> {
        let Some(handle) = self.current(profile).await? else {
            return Ok(None);
        };
        if self.host.endpoint(&handle.cdp_url).await.as_deref()
            != Some(handle.browser_path.as_str())
        {
            return Err(CliError::Stage(format!("Lost {profile} stage endpoint")));
        }
        Ok(Some(handle))
    }

    pub async fn close(&self, profile: &str) -> Result<()> {
        let profile_dir = self.profile_dir(profile)?;
        let _lock = BusyLock::acquire(&profile_dir)?;

        if let Some(handle) = self.current(profile).await? {
            self.stop_pid(profile, handle.pid).await?;
        }
        let handle_path = self.handle_path(profile)?;
        match fs::remove_file(&handle_path) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(err.into()),
        }
        Ok(())
    }

    pub async fn open(
        &self,
        profile: &str,
        workspace: &Path,
        options: &StageOpenOptions,
    ) -> Result<StageHandle> {
        let profile_cfg = self.require_profile(profile)?.clone();
        let profile_dir = self.profile_dir(profile)?;
        let _lock = BusyLock::acquire(&profile_dir)?;

        let folder = fs::canonicalize(workspace)?;
        let meta = fs::metadata(&folder)?;
        let is_workspace_file = meta.is_file()
            && folder
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.ends_with(".code-workspace"));
        if !meta.is_dir() && !is_workspace_file {
            return Err(CliError::Stage(
                "Expected a workspace directory or .code-workspace file".into(),
            ));
        }

        if self.current(profile).await?.is_some() {
            return Err(CliError::Stage("Close the existing stage first".into()));
        }

        let port = options.port.unwrap_or(profile_cfg.default_port);
        if port == 0 {
            return Err(CliError::Stage("Port must be in 1..=65535".into()));
        }
        let cdp_url = format!("http://127.0.0.1:{port}");
        let extensions_dir = profile_dir.join("extensions");
        let user_data = self.user_data_dir(profile)?;
        let user_dir = user_data.join("User");
        fs::create_dir_all(&user_dir)?;
        fs::create_dir_all(&extensions_dir)?;

        let merged_settings = self.effective_settings(profile)?;
        configure_settings(&user_dir.join("settings.json"), &merged_settings)?;

        let argv_json = if profile_cfg.proposed_api_extensions.is_empty() {
            json!({})
        } else {
            json!({ "enable-proposed-api": profile_cfg.proposed_api_extensions })
        };
        publish_json(&user_data.join("argv.json"), &argv_json)?;

        let base_args = vec![
            format!("--user-data-dir={}", user_data.display()),
            format!("--extensions-dir={}", extensions_dir.display()),
        ];

        let receipt_path = profile_dir.join("vsix.json");
        if let Some(ref vsix_path) = options.vsix {
            let abs_vsix = if vsix_path.is_absolute() {
                vsix_path.clone()
            } else {
                env::current_dir()?.join(vsix_path)
            };
            let sha = hash_vsix(&abs_vsix)?;
            self.host.install(profile, &base_args, &abs_vsix).await?;
            publish_json(&receipt_path, &Value::String(sha))?;
        }

        let vsix_sha256: Option<String> = match fs::read_to_string(&receipt_path) {
            Ok(content) => serde_json::from_str(&content)?,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(err) => return Err(err.into()),
        };

        let inspected = self.host.inspect(&extensions_dir).await?;

        let mut launch_args = base_args;
        launch_args.extend([
            "--new-window".into(),
            "--skip-welcome".into(),
            "--skip-release-notes".into(),
            "--disable-updates".into(),
            "--sync".into(),
            "off".into(),
            "--remote-debugging-address=127.0.0.1".into(),
            format!("--remote-debugging-port={port}"),
        ]);
        for ext_id in &profile_cfg.proposed_api_extensions {
            launch_args.push(format!("--enable-proposed-api={ext_id}"));
        }
        launch_args.push(folder.to_string_lossy().into_owned());

        let pid = self.host.launch(&launch_args, port).await?;

        let startup_result: Result<StageHandle> = async {
            let deadline = Instant::now() + self.startup_timeout;
            while Instant::now() < deadline {
                if !self.host.running(pid, &user_data).await? {
                    return Err(CliError::Stage("VS Code exited during startup".into()));
                }

                if let Some(browser_path) = self.host.endpoint(&cdp_url).await {
                    let handle = StageHandle {
                        profile: profile.to_string(),
                        workspace: folder.to_string_lossy().into_owned(),
                        pid,
                        cdp_url: cdp_url.clone(),
                        browser_path,
                        vsix_sha256: vsix_sha256.clone(),
                        vscode_version: inspected.vscode_version.clone(),
                        extensions: inspected.extensions.clone(),
                        bundled_extensions: inspected.bundled_extensions.clone(),
                    };
                    handle.validate()?;
                    self.host.warm(&handle).await?;
                    publish_json(&self.handle_path(profile)?, &serde_json::to_value(&handle)?)?;
                    return Ok(handle);
                }

                sleep(self.poll_interval).await;
            }

            Err(CliError::Stage("Timed out warming VS Code".into()))
        }
        .await;

        match startup_result {
            Ok(handle) => Ok(handle),
            Err(err) => {
                let _ = self.stop_pid(profile, pid).await;
                Err(err)
            }
        }
    }

    /// Acquire the profile `.busy` lock and verify the stage handle + live CDP endpoint for
    /// `cut-studio record`, returning `(handle, lock)` so the supervisor holds `.busy` for the
    /// entire recording while the Node Capture SDK attaches lock-free.
    pub async fn acquire_for_recording(&self, profile: &str) -> Result<(StageHandle, BusyLock)> {
        let profile_dir = self.profile_dir(profile)?;
        let lock = BusyLock::acquire(&profile_dir)?;
        let handle = match self.status(profile).await? {
            Some(handle) => handle,
            None => {
                return Err(CliError::Stage(format!(
                    "Open the \"{profile}\" stage first"
                )));
            }
        };
        Ok((handle, lock))
    }
}
