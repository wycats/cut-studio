use std::fs;
use std::io::Read;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use zip::ZipArchive;

use crate::config::VsixRequirement;
use crate::error::{CliError, Result};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InstalledExtension {
    pub id: String,
    pub version: String,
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

/// Inspect bundled extensions shipped inside `<app_resources_dir>/extensions/*/package.json`.
///
/// Each entry uses VS Code's canonical `<publisher>.<name>` identifier when both fields are
/// present (for example `GitHub.copilot-chat` inside `extensions/copilot/package.json`), falling
/// back to `name` or the directory name so consumers never need to re-scan the app bundle on disk.
pub fn read_bundled_extensions(app_resources_dir: &Path) -> Result<Vec<InstalledExtension>> {
    let dir = app_resources_dir.join("extensions");
    let entries = match fs::read_dir(&dir) {
        Ok(iter) => iter,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err.into()),
    };

    let mut out = Vec::new();
    for entry in entries {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let folder_name = entry.file_name().to_string_lossy().into_owned();
        if folder_name == "node_modules" || folder_name.starts_with('.') {
            continue;
        }

        let pkg_path = entry.path().join("package.json");
        let raw = match fs::read_to_string(&pkg_path) {
            Ok(content) => content,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => return Err(err.into()),
        };

        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(version) = parsed
            .get("version")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };

        let publisher = parsed
            .get("publisher")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let name = parsed
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());

        let id = match (publisher, name) {
            (Some(pub_name), Some(ext_name)) => format!("{pub_name}.{ext_name}"),
            (None, Some(ext_name)) => ext_name.to_string(),
            _ => folder_name,
        };

        out.push(InstalledExtension {
            id,
            version: version.to_string(),
        });
    }

    out.sort_by(|a, b| {
        a.id.to_ascii_lowercase()
            .cmp(&b.id.to_ascii_lowercase())
            .then_with(|| a.id.cmp(&b.id))
    });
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
