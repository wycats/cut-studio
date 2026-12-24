use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use cut_studio_core::evidence::{normalize_identifier, validate_name};
use cut_studio_core::{PresentationPolicy, ProducerInfo, merge_presentation_policy};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{CliError, Result};

pub const CONFIG_FILENAME: &str = "cut-studio.toml";

pub const LEGACY_CONFIG_FILENAMES: &[&str] = &[
    "cut-studio.config.ts",
    "cut-studio.config.mts",
    "cut-studio.config.mjs",
    "cut-studio.config.js",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VsixRequirement {
    pub name: String,
    pub publisher: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VscodeProfileConfig {
    pub default_port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_scope: Option<String>,
    #[serde(default)]
    pub proposed_api_extensions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vsix: Option<VsixRequirement>,
    #[serde(default)]
    pub settings: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<PresentationPolicy>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VscodeStageConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage_root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_contents_path: Option<String>,
    #[serde(default)]
    pub settings: BTreeMap<String, Value>,
    pub profiles: IndexMap<String, VscodeProfileConfig>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StageConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vscode: Option<VscodeStageConfig>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SceneConfig {
    pub file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fixture: Option<String>,
    #[serde(default)]
    pub rehearse: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<PresentationPolicy>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CutStudioConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_cut: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fixtures_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub producer: Option<ProducerInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<StageConfig>,
    #[serde(default)]
    pub scenes: IndexMap<String, SceneConfig>,
}

#[derive(Debug, Clone, Default)]
pub struct LoadedProjectConfig {
    pub config: Option<CutStudioConfig>,
    pub config_path: Option<PathBuf>,
    pub config_dir: Option<PathBuf>,
}

impl LoadedProjectConfig {
    pub fn scene_order(&self) -> Vec<String> {
        self.config
            .as_ref()
            .map(|cfg| cfg.scenes.keys().cloned().collect())
            .unwrap_or_default()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedProjectPaths {
    pub root: PathBuf,
    pub fixtures_dir: PathBuf,
    pub default_cut: String,
    pub config_path: Option<PathBuf>,
    pub config_dir: Option<PathBuf>,
}

#[derive(Debug, Clone, Default)]
pub struct EnvOverrides {
    pub config: Option<String>,
    pub root: Option<String>,
    pub cut: Option<String>,
    pub port: Option<String>,
}

impl EnvOverrides {
    pub fn from_process() -> Self {
        Self {
            config: env::var("CUT_STUDIO_CONFIG").ok().filter(|v| !v.is_empty()),
            root: env::var("CUT_STUDIO_ROOT").ok().filter(|v| !v.is_empty()),
            cut: env::var("CUT_STUDIO_CUT").ok().filter(|v| !v.is_empty()),
            port: env::var("PORT").ok().filter(|v| !v.is_empty()),
        }
    }
}

pub fn home_dir() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

/// Expand leading `~` or `~/` against the user's home directory, otherwise resolve relative
/// paths against `base_dir`.
pub fn resolve_config_path(raw: &str, base_dir: &Path) -> Result<PathBuf> {
    if raw == "~" {
        return home_dir()
            .ok_or_else(|| CliError::Config("Could not determine home directory for ~".into()));
    }
    if let Some(stripped) = raw.strip_prefix("~/") {
        let home = home_dir()
            .ok_or_else(|| CliError::Config("Could not determine home directory for ~/".into()))?;
        return Ok(home.join(stripped));
    }
    let path = Path::new(raw);
    if path.is_absolute() {
        Ok(path.to_path_buf())
    } else {
        Ok(base_dir.join(path))
    }
}

/// Resolve a CLI-supplied path argument against `cwd`.
pub fn resolve_cli_path(raw: &str, cwd: &Path) -> PathBuf {
    let path = Path::new(raw);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        cwd.join(path)
    }
}

/// Walk upward from `start_dir` checking for `cut-studio.toml` before `.git` in each directory.
/// If a legacy `cut-studio.config.{ts,mts,mjs,js}` is present without `cut-studio.toml`, fail
/// loudly with migration guidance rather than silently falling into zero-config mode.
pub fn find_config_file(start_dir: &Path) -> Result<Option<PathBuf>> {
    let mut directory = if start_dir.is_absolute() {
        start_dir.to_path_buf()
    } else {
        env::current_dir()?.join(start_dir)
    };

    loop {
        let candidate = directory.join(CONFIG_FILENAME);
        if candidate.is_file() {
            return Ok(Some(candidate));
        }

        for legacy in LEGACY_CONFIG_FILENAMES {
            let legacy_path = directory.join(legacy);
            if legacy_path.is_file() {
                return Err(CliError::Config(format!(
                    "Found legacy config \"{}\" without {CONFIG_FILENAME}. Cut Studio 0.3+ uses static {CONFIG_FILENAME} for project configuration; migrate your project metadata and scene declarations to {CONFIG_FILENAME}.",
                    legacy_path.display()
                )));
            }
        }

        if directory.join(".git").exists() {
            return Ok(None);
        }

        let Some(parent) = directory.parent() else {
            return Ok(None);
        };
        if parent == directory {
            return Ok(None);
        }
        directory = parent.to_path_buf();
    }
}

pub fn validate_project_config(config: &mut CutStudioConfig) -> Result<()> {
    if let Some(ref default_cut) = config.default_cut {
        validate_name(default_cut)?;
    }

    if let Some(ref mut producer) = config.producer {
        producer.normalize()?;
    }

    if let Some(ref mut stage) = config.stage
        && let Some(ref mut vscode) = stage.vscode
    {
        if vscode.profiles.is_empty() {
            return Err(CliError::Config(
                "At least one stage profile must be configured under [stage.vscode.profiles]."
                    .to_string(),
            ));
        }

        for (profile_name, profile) in &mut vscode.profiles {
            validate_name(profile_name)?;
            if profile.default_port == 0 {
                return Err(CliError::Config(format!(
                    "Stage profile \"{profile_name}\" default_port must be in 1..=65535."
                )));
            }
            if let Some(ref mut scope) = profile.build_scope {
                *scope = normalize_identifier(scope, "build_scope")?;
            }
            if let Some(ref vsix) = profile.vsix {
                if vsix.name.trim().is_empty() || vsix.publisher.trim().is_empty() {
                    return Err(CliError::Config(format!(
                        "Stage profile \"{profile_name}\" vsix requires non-empty name and publisher."
                    )));
                }
                if let Some(ref version) = vsix.version
                    && version.trim().is_empty()
                {
                    return Err(CliError::Config(format!(
                        "Stage profile \"{profile_name}\" vsix.version must not be empty."
                    )));
                }
            }
            if let Some(ref mut policy) = profile.policy {
                policy.normalize()?;
            }
        }
    }

    let vscode_profiles = config
        .stage
        .as_ref()
        .and_then(|s| s.vscode.as_ref())
        .map(|v| &v.profiles);

    for (scene_id, scene) in &mut config.scenes {
        validate_name(scene_id)?;
        if scene.file.trim().is_empty() {
            return Err(CliError::Config(format!(
                "Scene \"{scene_id}\" must declare a non-empty file path."
            )));
        }
        if let Some(ref mut policy) = scene.policy {
            policy.normalize()?;
        }

        if let Some(ref profile_name) = scene.profile {
            let Some(profiles) = vscode_profiles else {
                return Err(CliError::Config(format!(
                    "Scene \"{scene_id}\" targets stage profile \"{profile_name}\", but no [stage.vscode] is configured."
                )));
            };

            let Some(profile_cfg) = profiles.get(profile_name) else {
                let known: Vec<&str> = profiles.keys().map(String::as_str).collect();
                return Err(CliError::Config(format!(
                    "Scene \"{scene_id}\" targets unknown stage profile \"{profile_name}\" (configured: {}).",
                    known.join(", ")
                )));
            };

            merge_presentation_policy(
                profile_cfg.policy.as_ref(),
                scene.policy.as_ref(),
                Some(scene_id),
                Some(profile_name),
            )?;
        }
    }

    Ok(())
}

pub fn load_project_config(
    explicit_config: Option<&str>,
    cwd: &Path,
) -> Result<LoadedProjectConfig> {
    load_project_config_with_env(explicit_config, cwd, &EnvOverrides::from_process())
}

pub fn load_project_config_with_env(
    explicit_config: Option<&str>,
    cwd: &Path,
    env_overrides: &EnvOverrides,
) -> Result<LoadedProjectConfig> {
    let explicit = explicit_config.or(env_overrides.config.as_deref());
    let config_path = if let Some(raw) = explicit {
        let resolved = resolve_cli_path(raw, cwd);
        if !resolved.is_file() {
            return Err(CliError::Config(format!(
                "Config file not found: {}",
                resolved.display()
            )));
        }
        Some(resolved)
    } else {
        find_config_file(cwd)?
    };

    let Some(path) = config_path else {
        return Ok(LoadedProjectConfig::default());
    };

    let raw = fs::read_to_string(&path)?;
    let mut config: CutStudioConfig = toml::from_str(&raw)?;
    validate_project_config(&mut config)?;

    let config_dir = path.parent().map(Path::to_path_buf);
    Ok(LoadedProjectConfig {
        config: Some(config),
        config_path: Some(path),
        config_dir,
    })
}

pub fn resolve_project_paths(
    loaded: &LoadedProjectConfig,
    root_override: Option<&str>,
    cut_override: Option<&str>,
    cwd: &Path,
) -> Result<ResolvedProjectPaths> {
    resolve_project_paths_with_env(
        loaded,
        root_override,
        cut_override,
        cwd,
        &EnvOverrides::from_process(),
    )
}

pub fn resolve_project_paths_with_env(
    loaded: &LoadedProjectConfig,
    root_override: Option<&str>,
    cut_override: Option<&str>,
    cwd: &Path,
    env_overrides: &EnvOverrides,
) -> Result<ResolvedProjectPaths> {
    let config_dir = loaded.config_dir.as_deref().unwrap_or(cwd);

    let root = if let Some(override_root) = root_override {
        resolve_cli_path(override_root, cwd)
    } else if let Some(ref env_root) = env_overrides.root {
        resolve_cli_path(env_root, cwd)
    } else if let Some(cfg_root) = loaded.config.as_ref().and_then(|c| c.root.as_ref()) {
        resolve_config_path(cfg_root, config_dir)?
    } else {
        cwd.to_path_buf()
    };

    let fixtures_dir =
        if let Some(cfg_fix) = loaded.config.as_ref().and_then(|c| c.fixtures_dir.as_ref()) {
            resolve_config_path(cfg_fix, config_dir)?
        } else {
            root.join("fixtures")
        };

    let default_cut = cut_override
        .map(str::to_string)
        .or_else(|| env_overrides.cut.clone())
        .or_else(|| loaded.config.as_ref().and_then(|c| c.default_cut.clone()))
        .unwrap_or_else(|| {
            if loaded.config.is_some() {
                "default".to_string()
            } else {
                "example".to_string()
            }
        });

    Ok(ResolvedProjectPaths {
        root,
        fixtures_dir,
        default_cut,
        config_path: loaded.config_path.clone(),
        config_dir: loaded.config_dir.clone(),
    })
}

pub fn resolve_studio_port(
    port_override: Option<u16>,
    env_overrides: &EnvOverrides,
) -> Result<u16> {
    if let Some(port) = port_override {
        if port == 0 {
            return Err(CliError::Usage("Port must be in 1..=65535".to_string()));
        }
        return Ok(port);
    }

    if let Some(ref env_port) = env_overrides.port
        && let Ok(parsed) = env_port.parse::<u16>()
        && parsed > 0
    {
        return Ok(parsed);
    }

    Ok(4178)
}

pub fn require_config<'a>(
    loaded: &'a LoadedProjectConfig,
    command: &str,
) -> Result<&'a CutStudioConfig> {
    loaded.config.as_ref().ok_or_else(|| {
        CliError::Config(format!(
            "No {CONFIG_FILENAME} found for \"{command}\". Create a {CONFIG_FILENAME} or pass --config <path>."
        ))
    })
}
