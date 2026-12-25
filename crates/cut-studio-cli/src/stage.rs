use std::collections::BTreeMap;
use std::env;
use std::fs::{self, OpenOptions};
use std::future::Future;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use cut_studio_core::evidence::validate_name;
use futures_util::{SinkExt, StreamExt};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::Command;
use tokio::time::{sleep, timeout};
use tokio_tungstenite::tungstenite::Message;
use uuid::Uuid;
use zip::ZipArchive;

use crate::config::{
    VscodeProfileConfig, VscodeStageConfig, VsixRequirement, home_dir, resolve_config_path,
};
use crate::error::{CliError, Result};

pub const DEFAULT_APP_CONTENTS: &str = "/Applications/Visual Studio Code.app/Contents";
const MACOS_SOCKET_PATH_LIMIT: usize = 103;
const VSCODE_SOCKET_SAMPLE: &str = "1.999-main.sock";

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InstalledExtension {
    pub id: String,
    pub version: String,
}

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

/// RAII lock guard owning `<storage_root>/<profile>/.busy`.
pub struct BusyLock {
    path: PathBuf,
}

impl BusyLock {
    pub fn acquire(profile_dir: &Path) -> Result<Self> {
        fs::create_dir_all(profile_dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(profile_dir, fs::Permissions::from_mode(0o700));
        }
        let lock_path = profile_dir.join(".busy");
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock_path)
        {
            Ok(mut file) => {
                let _ = write!(file, "{}", std::process::id());
                Ok(Self { path: lock_path })
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                Err(CliError::Stage(format!(
                    "Stage is busy. Check the owning process in {}",
                    lock_path.display()
                )))
            }
            Err(err) => Err(err.into()),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for BusyLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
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

/// Strip JSONC (`//`, `/* */` comments and trailing commas) into strict JSON.
pub fn strip_jsonc(input: &str) -> String {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut no_comments = Vec::with_capacity(len);
    let mut i = 0;
    let mut in_string = false;
    let mut escaped = false;

    while i < len {
        let b = bytes[i];
        if in_string {
            no_comments.push(b);
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }

        if b == b'"' {
            in_string = true;
            no_comments.push(b);
            i += 1;
            continue;
        }

        if b == b'/' && i + 1 < len && bytes[i + 1] == b'/' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(len);
            continue;
        }

        no_comments.push(b);
        i += 1;
    }

    // Second pass: drop trailing commas before `}` or `]` outside strings.
    let mut out = Vec::with_capacity(no_comments.len());
    let mut j = 0;
    let n = no_comments.len();
    in_string = false;
    escaped = false;

    while j < n {
        let b = no_comments[j];
        if in_string {
            out.push(b);
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            j += 1;
            continue;
        }

        if b == b'"' {
            in_string = true;
            out.push(b);
            j += 1;
            continue;
        }

        if b == b',' {
            let mut k = j + 1;
            while k < n && no_comments[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < n && (no_comments[k] == b'}' || no_comments[k] == b']') {
                j += 1;
                continue;
            }
        }

        out.push(b);
        j += 1;
    }

    String::from_utf8_lossy(&out).into_owned()
}

pub fn publish_json(path: &Path, data: &Value) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let temp = path.with_file_name(format!(
        "{}.{}",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("tmp"),
        Uuid::new_v4()
    ));
    let mut body = serde_json::to_string_pretty(data)?;
    body.push('\n');

    let write_res = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .and_then(|mut file| {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
            }
            file.write_all(body.as_bytes())
        });

    if let Err(err) = write_res {
        let _ = fs::remove_file(&temp);
        return Err(err.into());
    }
    if let Err(err) = fs::rename(&temp, path) {
        let _ = fs::remove_file(&temp);
        return Err(err.into());
    }
    Ok(())
}

pub fn configure_settings(path: &Path, merged: &Map<String, Value>) -> Result<()> {
    let text = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => "{}".to_string(),
        Err(err) => return Err(err.into()),
    };

    let stripped = strip_jsonc(&text);
    let parsed: Value = serde_json::from_str(&stripped).map_err(|_| {
        CliError::Stage("Repair the stage profile settings before opening it".to_string())
    })?;
    let mut obj = parsed.as_object().cloned().ok_or_else(|| {
        CliError::Stage("Repair the stage profile settings before opening it".to_string())
    })?;

    for (k, v) in merged {
        obj.insert(k.clone(), v.clone());
    }

    publish_json(path, &Value::Object(obj))
}

pub fn read_vsix_package_json(vsix_path: &Path) -> Result<Map<String, Value>> {
    let file = fs::File::open(vsix_path)?;
    let mut archive = ZipArchive::new(file).map_err(|err| {
        CliError::Stage(format!(
            "Failed to open VSIX archive \"{}\": {err}",
            vsix_path.display()
        ))
    })?;
    let mut entry = archive.by_name("extension/package.json").map_err(|err| {
        CliError::Stage(format!(
            "VSIX \"{}\" is missing extension/package.json: {err}",
            vsix_path.display()
        ))
    })?;
    let mut content = String::new();
    entry.read_to_string(&mut content)?;
    let parsed: Value = serde_json::from_str(&content)?;
    parsed.as_object().cloned().ok_or_else(|| {
        CliError::Stage(format!(
            "extension/package.json in \"{}\" must be a JSON object",
            vsix_path.display()
        ))
    })
}

pub fn validate_vsix_manifest(
    manifest: &Map<String, Value>,
    req: &VsixRequirement,
    vsix_path: &Path,
) -> Result<()> {
    let actual_name = manifest.get("name").and_then(Value::as_str).unwrap_or("");
    let actual_publisher = manifest
        .get("publisher")
        .and_then(Value::as_str)
        .unwrap_or("");
    let actual_version = manifest
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or("");

    if actual_name != req.name || actual_publisher != req.publisher {
        return Err(CliError::Stage(format!(
            "VSIX \"{}\" identity mismatch: expected {}.{}.*, got {}.{}",
            vsix_path.display(),
            req.publisher,
            req.name,
            actual_publisher,
            actual_name
        )));
    }

    if let Some(ref expected_version) = req.version
        && actual_version != expected_version
        && !actual_version.starts_with(expected_version.as_str())
    {
        return Err(CliError::Stage(format!(
            "VSIX \"{}\" version mismatch: expected prefix/exact {:?}, got {:?}",
            vsix_path.display(),
            expected_version,
            actual_version
        )));
    }

    Ok(())
}

pub fn hash_vsix(vsix_path: &Path) -> Result<String> {
    let mut file = fs::File::open(vsix_path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

pub fn read_installed_extensions(extensions_dir: &Path) -> Result<Vec<InstalledExtension>> {
    let path = extensions_dir.join("extensions.json");
    let raw = match fs::read_to_string(&path) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err.into()),
    };

    let entries: Vec<Value> = serde_json::from_str(&raw)?;
    let mut out = Vec::with_capacity(entries.len());
    for item in entries {
        let id = item
            .get("identifier")
            .and_then(|v| v.get("id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| CliError::Stage("Invalid extensions.json identifier.id".into()))?;
        let version = item
            .get("version")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| CliError::Stage("Invalid extensions.json version".into()))?;
        out.push(InstalledExtension {
            id: id.to_string(),
            version: version.to_string(),
        });
    }
    Ok(out)
}

pub fn read_vscode_version(app_resources_dir: &Path) -> Result<String> {
    let raw = fs::read_to_string(app_resources_dir.join("package.json"))?;
    let parsed: Value = serde_json::from_str(&raw)?;
    parsed
        .get("version")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| CliError::Stage("Missing VS Code version in package.json".into()))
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

/// Minimal raw HTTP/1.1 GET client restricted strictly to loopback (`127.0.0.1:<port>`).
///
/// Chromium's DevTools HTTP server (`net::HttpServer`) ignores `Connection: close` and keeps the
/// TCP connection open after sending `Content-Length` bytes, so this reader parses headers
/// incrementally and stops as soon as the declared `Content-Length` (or terminating chunk) arrives.
pub async fn http_get_loopback(url: &str, path: &str, req_timeout: Duration) -> Result<Vec<u8>> {
    let port = validate_loopback_endpoint(url)?;
    let addr = format!("127.0.0.1:{port}");

    timeout(req_timeout, async move {
        let mut stream = TcpStream::connect(&addr).await?;
        let request = format!(
            "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nAccept: application/json\r\n\r\n"
        );
        stream.write_all(request.as_bytes()).await?;
        stream.flush().await?;

        let mut raw = Vec::new();
        let mut buf = [0u8; 4096];
        let header_end = loop {
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos;
            }
            let n = stream.read(&mut buf).await?;
            if n == 0 {
                return Err(CliError::Stage(
                    "Malformed HTTP response from loopback endpoint".into(),
                ));
            }
            raw.extend_from_slice(&buf[..n]);
        };

        let header_text = std::str::from_utf8(&raw[..header_end])
            .map_err(|_| CliError::Stage("Non-UTF8 HTTP headers from loopback endpoint".into()))?;
        let status_line = header_text.lines().next().unwrap_or("");
        let status_code = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(0);
        if !(200..300).contains(&status_code) {
            return Err(CliError::Stage(format!(
                "Loopback HTTP {path} returned status {status_code}"
            )));
        }

        let mut content_length: Option<usize> = None;
        let mut is_chunked = false;
        for line in header_text.lines().skip(1) {
            let lower = line.to_ascii_lowercase();
            if let Some(rest) = lower.strip_prefix("content-length:") {
                content_length = rest.trim().parse::<usize>().ok();
            } else if lower.starts_with("transfer-encoding:") && lower.contains("chunked") {
                is_chunked = true;
            }
        }

        let body_start = header_end + 4;
        if is_chunked {
            loop {
                if let Some(decoded) = try_decode_chunked_body(&raw[body_start..])? {
                    return Ok(decoded);
                }
                let n = stream.read(&mut buf).await?;
                if n == 0 {
                    return Err(CliError::Stage("Truncated chunked HTTP body".into()));
                }
                raw.extend_from_slice(&buf[..n]);
            }
        }

        if let Some(expected_len) = content_length {
            while raw.len() - body_start < expected_len {
                let n = stream.read(&mut buf).await?;
                if n == 0 {
                    return Err(CliError::Stage(
                        "Truncated HTTP body from loopback endpoint".into(),
                    ));
                }
                raw.extend_from_slice(&buf[..n]);
            }
            return Ok(raw[body_start..body_start + expected_len].to_vec());
        }

        stream.read_to_end(&mut raw).await?;
        Ok(raw[body_start..].to_vec())
    })
    .await
    .map_err(|_| CliError::Stage(format!("Timed out fetching {url}{path}")))?
}

fn try_decode_chunked_body(mut input: &[u8]) -> Result<Option<Vec<u8>>> {
    let mut out = Vec::new();
    loop {
        let Some(crlf) = input.windows(2).position(|w| w == b"\r\n") else {
            return Ok(None);
        };
        let size_line = std::str::from_utf8(&input[..crlf])
            .map_err(|_| CliError::Stage("Invalid chunked size line".into()))?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| CliError::Stage("Invalid hex chunk size".into()))?;
        input = &input[crlf + 2..];
        if size == 0 {
            // Wait for the terminating CRLF (or trailer CRLFCRLF).
            if input.starts_with(b"\r\n") || input.windows(4).any(|w| w == b"\r\n\r\n") {
                return Ok(Some(out));
            }
            return Ok(None);
        }
        if input.len() < size + 2 {
            return Ok(None);
        }
        if &input[size..size + 2] != b"\r\n" {
            return Err(CliError::Stage("Malformed chunked HTTP terminator".into()));
        }
        out.extend_from_slice(&input[..size]);
        input = &input[size + 2..];
    }
}

struct CdpClient {
    ws: tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>,
    next_id: u64,
}

impl CdpClient {
    async fn connect(ws_url: &str) -> Result<Self> {
        let (ws, _) = tokio_tungstenite::connect_async(ws_url)
            .await
            .map_err(|err| CliError::Stage(format!("CDP WebSocket connect failed: {err}")))?;
        Ok(Self { ws, next_id: 1 })
    }

    async fn send(&mut self, method: &str, params: Value) -> Result<Value> {
        let id = self.next_id;
        self.next_id += 1;
        let msg = json!({ "id": id, "method": method, "params": params });
        self.ws
            .send(Message::Text(msg.to_string().into()))
            .await
            .map_err(|err| CliError::Stage(format!("CDP send {method} failed: {err}")))?;

        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let next = timeout(remaining, self.ws.next())
                .await
                .map_err(|_| CliError::Stage(format!("CDP call {method} timed out")))?;
            let Some(frame) = next else {
                return Err(CliError::Stage(format!(
                    "CDP WebSocket closed waiting for {method}"
                )));
            };
            let frame = frame
                .map_err(|err| CliError::Stage(format!("CDP read error for {method}: {err}")))?;
            if let Message::Text(text) = frame {
                let parsed: Value = serde_json::from_str(&text)?;
                if parsed.get("id").and_then(Value::as_u64) == Some(id) {
                    if let Some(err) = parsed.get("error") {
                        return Err(CliError::Stage(format!("CDP {method} error: {err}")));
                    }
                    return Ok(parsed.get("result").cloned().unwrap_or(Value::Null));
                }
            }
        }
        Err(CliError::Stage(format!("CDP call {method} timed out")))
    }

    async fn eval_value(&mut self, expression: &str) -> Result<Value> {
        let result = self
            .send(
                "Runtime.evaluate",
                json!({ "expression": expression, "returnByValue": true }),
            )
            .await?;
        if let Some(exc) = result.get("exceptionDetails") {
            return Err(CliError::Stage(format!("CDP evaluate exception: {exc}")));
        }
        Ok(result
            .get("result")
            .and_then(|r| r.get("value"))
            .cloned()
            .unwrap_or(Value::Null))
    }

    async fn close(mut self) {
        let _ = self.ws.close(None).await;
    }
}

/// Mirror `enableDoNotDisturb` from `src/vscode/workbench.ts` directly over loopback CDP without
/// Playwright or Node.
pub async fn warm_do_not_disturb_cdp(cdp_url: &str) -> Result<()> {
    validate_loopback_endpoint(cdp_url)?;

    let deadline = Instant::now() + Duration::from_secs(15);
    let ws_url = loop {
        if let Ok(bytes) = http_get_loopback(cdp_url, "/json/list", Duration::from_secs(2)).await
            && let Ok(targets) = serde_json::from_slice::<Vec<Value>>(&bytes)
        {
            let matching: Vec<&Value> = targets
                .iter()
                .filter(|t| {
                    let is_page = t.get("type").and_then(Value::as_str) == Some("page");
                    let url = t.get("url").and_then(Value::as_str).unwrap_or("");
                    is_page
                        && url.starts_with("vscode-file://vscode-app/")
                        && url.contains("/workbench.html")
                })
                .collect();
            if matching.len() == 1 {
                if let Some(ws) = matching[0]
                    .get("webSocketDebuggerUrl")
                    .and_then(Value::as_str)
                {
                    break ws.to_string();
                }
            } else if matching.len() > 1 {
                return Err(CliError::Stage(
                    "Expected exactly one VS Code workbench".to_string(),
                ));
            }
        }

        if Instant::now() >= deadline {
            return Err(CliError::Stage(
                "Expected exactly one VS Code workbench".to_string(),
            ));
        }
        sleep(Duration::from_millis(100)).await;
    };

    if !ws_url.starts_with("ws://127.0.0.1:") {
        return Err(CliError::Stage(format!(
            "Refusing non-loopback CDP WebSocket target: {ws_url}"
        )));
    }

    let mut cdp = CdpClient::connect(&ws_url).await?;
    let outcome = warm_do_not_disturb_session(&mut cdp).await;
    let _ = cdp
        .send(
            "Emulation.setFocusEmulationEnabled",
            json!({ "enabled": false }),
        )
        .await;
    cdp.close().await;
    outcome
}

async fn warm_do_not_disturb_session(cdp: &mut CdpClient) -> Result<()> {
    cdp.send(
        "Emulation.setFocusEmulationEnabled",
        json!({ "enabled": true }),
    )
    .await?;

    // Wait for `.monaco-workbench` and `[id="status.notifications"] .codicon`.
    let ready_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let ready = cdp
            .eval_value(
                r#"Boolean(document.querySelector('.monaco-workbench') && document.querySelector('[id="status.notifications"] .codicon'))"#,
            )
            .await?;
        if ready == Value::Bool(true) {
            break;
        }
        if Instant::now() >= ready_deadline {
            return Err(CliError::Stage(
                "Timed out waiting for VS Code workbench notification bell".into(),
            ));
        }
        sleep(Duration::from_millis(100)).await;
    }

    let has_dialog = cdp
        .eval_value(
            r#"Array.from(document.querySelectorAll('.monaco-dialog-box')).some(el => el.checkVisibility ? el.checkVisibility({ checkVisibilityCSS: true }) : el.getBoundingClientRect().width > 0)"#,
        )
        .await?;
    if has_dialog == Value::Bool(true) {
        eprintln!("Complete stage setup off camera, then close and reopen the stage.");
        return Ok(());
    }

    let already_dnd = cdp
        .eval_value(
            r#"Boolean(document.querySelector('[id="status.notifications"] .codicon')?.className?.includes('bell-slash'))"#,
        )
        .await?;
    if already_dnd == Value::Bool(true) {
        return Ok(());
    }

    // Press F1 to open Command Palette.
    cdp.send(
        "Input.dispatchKeyEvent",
        json!({
            "type": "rawKeyDown",
            "key": "F1",
            "code": "F1",
            "windowsVirtualKeyCode": 112,
            "nativeVirtualKeyCode": 112,
        }),
    )
    .await?;
    cdp.send(
        "Input.dispatchKeyEvent",
        json!({
            "type": "keyUp",
            "key": "F1",
            "code": "F1",
            "windowsVirtualKeyCode": 112,
            "nativeVirtualKeyCode": 112,
        }),
    )
    .await?;

    // Wait for visible quick input and select all / clear before inserting command text.
    let input_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let focused = cdp
            .eval_value(
                r#"(() => {
                    const input = document.querySelector('.quick-input-widget input');
                    if (!input) return false;
                    const rect = input.getBoundingClientRect();
                    if (rect.width <= 0 || rect.height <= 0) return false;
                    input.focus();
                    input.select();
                    return true;
                })()"#,
            )
            .await?;
        if focused == Value::Bool(true) {
            break;
        }
        if Instant::now() >= input_deadline {
            return Err(CliError::Stage(
                "Timed out waiting for Command Palette input".into(),
            ));
        }
        sleep(Duration::from_millis(50)).await;
    }

    cdp.send(
        "Input.insertText",
        json!({ "text": ">Notifications: Toggle Do Not Disturb Mode" }),
    )
    .await?;

    // Locate the matching command row coordinates and click it.
    let row_deadline = Instant::now() + Duration::from_secs(10);
    let (click_x, click_y) = loop {
        let coords = cdp
            .eval_value(
                r#"(() => {
                    const rows = Array.from(document.querySelectorAll('.quick-input-list .monaco-list-row'));
                    for (const row of rows) {
                        if ((row.textContent || '').trim() === 'Notifications: Toggle Do Not Disturb Mode') {
                            const rect = row.getBoundingClientRect();
                            if (rect.width > 0 && rect.height > 0) {
                                return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                            }
                        }
                    }
                    return null;
                })()"#,
            )
            .await?;
        if let (Some(x), Some(y)) = (
            coords.get("x").and_then(Value::as_f64),
            coords.get("y").and_then(Value::as_f64),
        ) {
            break (x, y);
        }
        if Instant::now() >= row_deadline {
            return Err(CliError::Stage(
                "Timed out waiting for Do Not Disturb command row".into(),
            ));
        }
        sleep(Duration::from_millis(50)).await;
    };

    cdp.send(
        "Input.dispatchMouseEvent",
        json!({ "type": "mouseMoved", "x": click_x, "y": click_y }),
    )
    .await?;
    cdp.send(
        "Input.dispatchMouseEvent",
        json!({
            "type": "mousePressed",
            "x": click_x,
            "y": click_y,
            "button": "left",
            "clickCount": 1,
        }),
    )
    .await?;
    cdp.send(
        "Input.dispatchMouseEvent",
        json!({
            "type": "mouseReleased",
            "x": click_x,
            "y": click_y,
            "button": "left",
            "clickCount": 1,
        }),
    )
    .await?;

    // Wait for `.codicon-bell-slash`.
    let confirm_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let enabled = cdp
            .eval_value(r#"Boolean(document.querySelector('[id="status.notifications"] .codicon-bell-slash'))"#)
            .await?;
        if enabled == Value::Bool(true) {
            return Ok(());
        }
        if Instant::now() >= confirm_deadline {
            return Err(CliError::Stage(
                "Timed out waiting for Do Not Disturb bell icon".into(),
            ));
        }
        sleep(Duration::from_millis(100)).await;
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

            // Confirm port is free on loopback before spawning Code.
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
            let vscode_version = read_vscode_version(&self.app_resources())?;
            let extensions = read_installed_extensions(extensions_dir)?;
            Ok(StageInspection {
                vscode_version,
                extensions,
                bundled_extensions: None,
            })
        })
    }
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
