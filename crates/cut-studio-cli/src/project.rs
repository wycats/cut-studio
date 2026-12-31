use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

use cut_studio_core::evidence::{is_valid_name, validate_name, validate_pin};
use cut_studio_core::{
    Composition, CutManifest, MediaScale, StudioProject, Take, TakeSummary, initial_clip,
    parse_take_files, scene_title, summarize_take_manifest, take_for, validate_cut,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::assets::{
    SAMPLE_CAPTURE_SVG, SAMPLE_TAKE_PIN, load_embedded_sample_take, summarize_embedded_sample,
};
use crate::error::{CliError, Result};

#[derive(Debug, Clone)]
pub enum TakeMedia {
    File { path: PathBuf, media: String },
    Embedded { bytes: &'static [u8], media: String },
}

impl TakeMedia {
    pub fn media_file(&self) -> &str {
        match self {
            TakeMedia::File { media, .. } | TakeMedia::Embedded { media, .. } => media,
        }
    }

    pub fn content_type(&self) -> &'static str {
        match self.media_file() {
            "capture.mp4" => "video/mp4",
            "capture.png" => "image/png",
            "capture.svg" => "image/svg+xml",
            _ => "application/octet-stream",
        }
    }
}

/// RAII temporary file guard used when materializing embedded sample media for native export.
pub struct TempFileGuard {
    path: PathBuf,
}

impl TempFileGuard {
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub fn format_system_time_rfc3339(ts: SystemTime) -> String {
    OffsetDateTime::from(ts)
        .format(&Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string())
}

pub fn now_rfc3339() -> String {
    format_system_time_rfc3339(SystemTime::now())
}

pub fn cut_revision(cut: &CutManifest) -> Result<String> {
    let serialized = serde_json::to_string(cut)?;
    let digest = Sha256::digest(serialized.as_bytes());
    let mut hex = String::with_capacity(16);
    for byte in &digest[..8] {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

fn validated_child_file(root: &Path, parts: &[&str]) -> Result<PathBuf> {
    let canonical_root = fs::canonicalize(root)?;
    let mut candidate = root.to_path_buf();
    for part in parts {
        candidate.push(part);
    }
    let canonical_file = fs::canonicalize(&candidate)?;
    if !canonical_file.starts_with(&canonical_root) || !canonical_file.is_file() {
        return Err(CliError::Message("Invalid take file".to_string()));
    }
    Ok(canonical_file)
}

fn read_manifest_file(root: &Path, parts: &[&str]) -> Result<(Value, String)> {
    // Prefer v2 `take.json`; fall back to read-only v1 `provenance.json`.
    for name in ["take.json", "provenance.json"] {
        let mut full_parts = parts.to_vec();
        full_parts.push(name);
        match validated_child_file(root, &full_parts) {
            Ok(path) => {
                let content = fs::read_to_string(&path)?;
                let meta = fs::metadata(&path)?;
                let recorded_at = meta
                    .modified()
                    .map(format_system_time_rfc3339)
                    .unwrap_or_else(|_| now_rfc3339());
                let raw: Value = serde_json::from_str(&content)?;
                return Ok((raw, recorded_at));
            }
            Err(CliError::Io(err)) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => return Err(err),
        }
    }

    Err(CliError::NotFound("Missing take manifest".to_string()))
}

fn parse_jsonl_file(path: &Path, label: &str) -> Result<Vec<Value>> {
    let content = fs::read_to_string(path)?;
    let mut rows = Vec::new();
    for (idx, line) in content.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let parsed: Value = serde_json::from_str(line)
            .map_err(|_| CliError::Message(format!("Invalid JSON: {label}:{}", idx + 1)))?;
        rows.push(parsed);
    }
    Ok(rows)
}

pub fn resolve_take_media_from_root(root: &Path, pin: &str) -> Result<TakeMedia> {
    validate_pin(pin)?;

    if pin == SAMPLE_TAKE_PIN {
        let take = load_embedded_sample_take()?;
        return Ok(TakeMedia::Embedded {
            bytes: SAMPLE_CAPTURE_SVG,
            media: take.media.file_str().to_string(),
        });
    }

    let (scene, id) = pin
        .split_once('@')
        .ok_or_else(|| CliError::Message(format!("Invalid pin: {pin}")))?;

    let mut parts: Vec<&str> = if root.join("takes").join(scene).join(id).exists() {
        vec!["takes", scene, id]
    } else {
        vec![scene, id]
    };

    let (manifest, recorded_at) = read_manifest_file(root, &parts)?;
    let summary = summarize_take_manifest(manifest, pin, scene, &recorded_at)?;
    let media_file = summary.media;
    parts.push(media_file.as_str());
    let media_path = validated_child_file(root, &parts)?;

    Ok(TakeMedia::File {
        path: media_path,
        media: media_file,
    })
}

pub fn load_take_from_root(root: &Path, pin: &str) -> Result<(Take, TakeMedia)> {
    validate_pin(pin)?;

    if pin == SAMPLE_TAKE_PIN {
        let take = load_embedded_sample_take()?;
        let media = TakeMedia::Embedded {
            bytes: SAMPLE_CAPTURE_SVG,
            media: take.media.file_str().to_string(),
        };
        return Ok((take, media));
    }

    let (scene, id) = pin
        .split_once('@')
        .ok_or_else(|| CliError::Message(format!("Invalid pin: {pin}")))?;

    let parts: Vec<&str> = if root.join("takes").join(scene).join(id).exists() {
        vec!["takes", scene, id]
    } else {
        vec![scene, id]
    };

    let (manifest, recorded_at) = read_manifest_file(root, &parts)?;

    let mut events_parts = parts.clone();
    events_parts.push("events.jsonl");
    let events_path = validated_child_file(root, &events_parts)?;
    let events = parse_jsonl_file(&events_path, &format!("{pin}/events.jsonl"))?;

    let mut bounds_parts = parts.clone();
    bounds_parts.push("bounds.jsonl");
    let bounds_path = validated_child_file(root, &bounds_parts)?;
    let bounds = parse_jsonl_file(&bounds_path, &format!("{pin}/bounds.jsonl"))?;

    let mut code_parts = parts.clone();
    code_parts.push("code.json");
    let code = match validated_child_file(root, &code_parts) {
        Ok(path) => Some(serde_json::from_str::<Value>(&fs::read_to_string(path)?)?),
        Err(CliError::Io(err)) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => return Err(err),
    };

    let take = parse_take_files(manifest, events, bounds, code, Some(&recorded_at))?;

    let mut media_parts = parts;
    let media_file = take.media.file_str();
    media_parts.push(media_file);
    let media_path = validated_child_file(root, &media_parts)?;

    Ok((
        take,
        TakeMedia::File {
            path: media_path,
            media: media_file.to_string(),
        },
    ))
}

fn named_subdirectories(path: &Path) -> Result<Vec<String>> {
    let entries = match fs::read_dir(path) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err.into()),
    };

    let mut dirs = Vec::new();
    for entry in entries {
        let entry = entry?;
        if entry.file_type()?.is_dir()
            && let Some(name) = entry.file_name().to_str()
            && is_valid_name(name)
        {
            dirs.push(name.to_string());
        }
    }
    Ok(dirs)
}

#[derive(Debug, Clone)]
struct IndexedTake {
    summary: TakeSummary,
    scale: MediaScale,
}

fn manifest_scale(raw: &Value) -> Option<MediaScale> {
    let version = raw.get("schemaVersion").and_then(Value::as_u64);
    let raw_scale = if version == Some(2) {
        raw.get("media")
            .and_then(|m| m.get("scale"))
            .and_then(Value::as_u64)
    } else {
        raw.get("deviceScaleFactor").and_then(Value::as_u64)
    };
    match raw_scale {
        Some(1) => Some(MediaScale::One),
        Some(2) => Some(MediaScale::Two),
        _ => None,
    }
}

fn list_indexed_takes_in_root(root: &Path, include_sample: bool) -> Result<Vec<IndexedTake>> {
    let mut results = Vec::new();

    let takes_dir = root.join("takes");
    for scene in named_subdirectories(&takes_dir)? {
        for id in named_subdirectories(&takes_dir.join(&scene))? {
            if scene == "studio" && id == "example" {
                continue;
            }
            let pin = format!("{scene}@{id}");
            let parts = ["takes", scene.as_str(), id.as_str()];
            if let Ok((raw, recorded_at)) = read_manifest_file(root, &parts)
                && let Some(scale) = manifest_scale(&raw)
                && let Ok(summary) = summarize_take_manifest(raw, &pin, &scene, &recorded_at)
            {
                results.push(IndexedTake { summary, scale });
            }
        }
    }

    if include_sample && let Ok(summary) = summarize_embedded_sample() {
        let sample_take = load_embedded_sample_take()?;
        results.push(IndexedTake {
            summary,
            scale: sample_take.media.scale(),
        });
    }

    results.sort_by(|a, b| b.summary.recorded_at.cmp(&a.summary.recorded_at));
    Ok(results)
}

pub fn list_takes_in_root(root: &Path, include_sample: bool) -> Result<Vec<TakeSummary>> {
    Ok(list_indexed_takes_in_root(root, include_sample)?
        .into_iter()
        .map(|entry| entry.summary)
        .collect())
}

/// Pick the latest recorded take pin per scene under `<root>/takes/`.
/// Scenes listed in `scene_order` come first in declared order, followed by remaining
/// recorded scenes ordered chronologically. Takes whose device scale differs from the
/// first selected take are omitted.
pub fn select_default_take_pins(root: &Path, scene_order: &[String]) -> Result<Vec<String>> {
    let takes = list_indexed_takes_in_root(root, false)?;
    let mut latest_by_scene: BTreeMap<String, IndexedTake> = BTreeMap::new();
    for entry in takes {
        latest_by_scene
            .entry(entry.summary.scene.clone())
            .or_insert(entry);
    }

    let mut ordered: Vec<IndexedTake> = Vec::new();
    let mut included: BTreeSet<String> = BTreeSet::new();

    for scene in scene_order {
        if let Some(match_entry) = latest_by_scene.get(scene)
            && included.insert(scene.clone())
        {
            ordered.push(match_entry.clone());
        }
    }

    let mut remaining: Vec<IndexedTake> = latest_by_scene
        .into_values()
        .filter(|entry| !included.contains(&entry.summary.scene))
        .collect();
    remaining.sort_by(|a, b| {
        a.summary
            .recorded_at
            .cmp(&b.summary.recorded_at)
            .then_with(|| a.summary.scene.cmp(&b.summary.scene))
    });
    ordered.extend(remaining);

    let Some(anchor_scale) = ordered.first().map(|entry| entry.scale) else {
        return Ok(Vec::new());
    };

    Ok(ordered
        .into_iter()
        .filter(|entry| entry.scale == anchor_scale)
        .map(|entry| entry.summary.pin)
        .collect())
}

pub fn write_cut_atomic(path: &Path, cut: &CutManifest) -> Result<()> {
    let mut body = serde_json::to_string_pretty(cut)?;
    body.push('\n');
    cut_studio_media::write_file_atomic(path, body.as_bytes())?;
    Ok(())
}

pub struct InitCutResult {
    pub path: PathBuf,
    pub cut: CutManifest,
    pub pins: Vec<String>,
}

pub fn init_cut(
    root: &Path,
    name: &str,
    pins: &[String],
    scene_order: &[String],
    force: bool,
) -> Result<InitCutResult> {
    validate_name(name)?;
    let directory = root.join("cuts");
    let path = directory.join(format!("{name}.json"));
    if !force && path.exists() {
        return Err(CliError::Message(format!(
            "Cut \"{name}\" already exists at {}. Pass --force to overwrite it.",
            path.display()
        )));
    }

    let selected_pins = if !pins.is_empty() {
        pins.to_vec()
    } else {
        select_default_take_pins(root, scene_order)?
    };

    if selected_pins.is_empty() {
        return Err(CliError::Message(format!(
            "No recorded takes found under {}. Record a scene first with \"cut-studio record <scene>\" or pass explicit <scene>@<id> pins.",
            root.join("takes").display()
        )));
    }

    let mut takes: BTreeMap<String, Take> = BTreeMap::new();
    for pin in &selected_pins {
        if !takes.contains_key(pin) {
            let (take, _) = load_take_from_root(root, pin)?;
            takes.insert(pin.clone(), take);
        }
    }

    let mut clips = Vec::with_capacity(selected_pins.len());
    for (index, pin) in selected_pins.iter().enumerate() {
        let take = take_for(&takes, pin)?;
        let title = if index > 0 {
            Some(scene_title(pin))
        } else {
            None
        };
        clips.push(initial_clip(pin, take, title.as_deref())?);
    }

    let mut cut = CutManifest {
        schema_version: 1,
        inset: 0.88,
        clips,
    };
    cut.normalize()?;
    validate_cut(&cut, &takes)?;

    write_cut_atomic(&path, &cut)?;
    Ok(InitCutResult {
        path,
        cut,
        pins: selected_pins,
    })
}

pub fn assert_saved_cut_exists(root: &Path, name: &str) -> Result<()> {
    validate_name(name)?;
    let cut_path = root.join("cuts").join(format!("{name}.json"));
    if cut_path.is_file() {
        return Ok(());
    }

    let real_takes = list_takes_in_root(root, false)?;
    if name == "example" && real_takes.is_empty() {
        return Ok(());
    }

    let init_hint = if name == "default" {
        "cut-studio cut init".to_string()
    } else {
        format!("cut-studio cut init {name}")
    };
    Err(CliError::NotFound(format!(
        "Cut \"{name}\" not found at {}. Initialize it with \"{init_hint}\" or open \"cut-studio studio\" and save.",
        cut_path.display()
    )))
}

fn read_cut_file(path: &Path) -> Result<Option<CutManifest>> {
    match fs::read_to_string(path) {
        Ok(content) => {
            let mut cut: CutManifest = serde_json::from_str(&content)?;
            cut.normalize()?;
            Ok(Some(cut))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
    }
}

fn active_takes_for(cut: &CutManifest, cache: &BTreeMap<String, Take>) -> BTreeMap<String, Take> {
    let mut active = BTreeMap::new();
    for clip in &cut.clips {
        if let Some(take) = cache.get(&clip.take) {
            active.insert(clip.take.clone(), take.clone());
        }
    }
    active
}

struct ProjectStoreInner {
    root: PathBuf,
    cut_path: PathBuf,
    name: String,
    include_sample: bool,
    cut: CutManifest,
    revision: String,
    take_cache: BTreeMap<String, Take>,
    media_cache: BTreeMap<String, TakeMedia>,
}

impl ProjectStoreInner {
    fn snapshot(&self) -> StudioProject {
        StudioProject {
            name: self.name.clone(),
            cut: self.cut.clone(),
            takes: active_takes_for(&self.cut, &self.take_cache),
        }
    }

    fn ensure_take(&mut self, pin: &str) -> Result<Take> {
        if let Some(existing) = self.take_cache.get(pin) {
            return Ok(existing.clone());
        }
        let (take, media) = load_take_from_root(&self.root, pin)?;
        self.media_cache.insert(pin.to_string(), media);
        self.take_cache.insert(pin.to_string(), take.clone());
        Ok(take)
    }

    fn ensure_takes(&mut self, pins: &[String]) -> Result<()> {
        for pin in pins {
            self.ensure_take(pin)?;
        }
        Ok(())
    }

    fn refresh_from_disk(&mut self) -> Result<(StudioProject, String)> {
        let Some(on_disk) = read_cut_file(&self.cut_path)? else {
            return Ok((self.snapshot(), self.revision.clone()));
        };

        let pins: Vec<String> = on_disk.clips.iter().map(|c| c.take.clone()).collect();
        self.ensure_takes(&pins)?;
        validate_cut(&on_disk, &self.take_cache)?;
        self.revision = cut_revision(&on_disk)?;
        self.cut = on_disk;
        Ok((self.snapshot(), self.revision.clone()))
    }
}

#[derive(Clone)]
pub struct ProjectStore {
    inner: Arc<Mutex<ProjectStoreInner>>,
}

impl ProjectStore {
    pub fn open(root: &Path, name: &str, pins: &[String], scene_order: &[String]) -> Result<Self> {
        validate_name(name)?;
        let cut_path = root.join("cuts").join(format!("{name}.json"));
        let saved = read_cut_file(&cut_path)?;
        if saved.is_some() && !pins.is_empty() {
            return Err(CliError::Message(
                "Cut already exists. Omit pins to reopen it.".to_string(),
            ));
        }

        let selected: Vec<String> = if let Some(ref existing) = saved {
            existing.clips.iter().map(|c| c.take.clone()).collect()
        } else if !pins.is_empty() {
            pins.to_vec()
        } else {
            let discovered = select_default_take_pins(root, scene_order)?;
            if discovered.is_empty() {
                vec![SAMPLE_TAKE_PIN.to_string()]
            } else {
                discovered
            }
        };

        let mut take_cache = BTreeMap::new();
        let mut media_cache = BTreeMap::new();
        for pin in &selected {
            if !take_cache.contains_key(pin) {
                let (take, media) = load_take_from_root(root, pin)?;
                media_cache.insert(pin.clone(), media);
                take_cache.insert(pin.clone(), take);
            }
        }

        let cut = if let Some(existing) = saved {
            existing
        } else {
            let mut clips = Vec::with_capacity(selected.len());
            for (index, pin) in selected.iter().enumerate() {
                let take = take_for(&take_cache, pin)?;
                let title = if index > 0 {
                    Some(scene_title(pin))
                } else {
                    None
                };
                clips.push(initial_clip(pin, take, title.as_deref())?);
            }
            let mut manifest = CutManifest {
                schema_version: 1,
                inset: 0.88,
                clips,
            };
            manifest.normalize()?;
            manifest
        };

        validate_cut(&cut, &take_cache)?;
        let revision = cut_revision(&cut)?;
        let include_sample = selected.iter().any(|p| p == SAMPLE_TAKE_PIN);

        Ok(Self {
            inner: Arc::new(Mutex::new(ProjectStoreInner {
                root: root.to_path_buf(),
                cut_path,
                name: name.to_string(),
                include_sample,
                cut,
                revision,
                take_cache,
                media_cache,
            })),
        })
    }

    pub async fn snapshot(&self) -> StudioProject {
        self.inner.lock().await.snapshot()
    }

    pub async fn revision(&self) -> String {
        self.inner.lock().await.revision.clone()
    }

    pub async fn reload(&self) -> Result<(StudioProject, String)> {
        self.inner.lock().await.refresh_from_disk()
    }

    pub async fn list_takes(&self) -> Result<Vec<TakeSummary>> {
        let guard = self.inner.lock().await;
        list_takes_in_root(&guard.root, guard.include_sample)
    }

    pub async fn load_take(&self, pin: &str) -> Result<Take> {
        self.inner.lock().await.ensure_take(pin)
    }

    pub async fn media_for(&self, pin: &str) -> Result<TakeMedia> {
        let root = {
            let guard = self.inner.lock().await;
            if let Some(media) = guard.media_cache.get(pin) {
                return Ok(media.clone());
            }
            guard.root.clone()
        };
        // Browsing the media bin must not pollute `/api/project`'s active takes,
        // and resolving media paths must not parse full JSONL evidence or block the lock.
        let pin_owned = pin.to_string();
        let media =
            tokio::task::spawn_blocking(move || resolve_take_media_from_root(&root, &pin_owned))
                .await
                .map_err(|err| CliError::Message(format!("Media lookup failed: {err}")))??;

        let mut guard = self.inner.lock().await;
        guard.media_cache.insert(pin.to_string(), media.clone());
        Ok(media)
    }

    pub async fn save(
        &self,
        raw_cut: Value,
        expected_revision: Option<&str>,
    ) -> Result<(CutManifest, String)> {
        let mut guard = self.inner.lock().await;
        guard.refresh_from_disk()?;

        if let Some(expected) = expected_revision
            && !expected.is_empty()
            && expected != guard.revision
        {
            return Err(CliError::Conflict {
                current: Box::new(guard.cut.clone()),
                revision: guard.revision.clone(),
            });
        }

        let mut next: CutManifest = serde_json::from_value(raw_cut)?;
        next.normalize()?;

        let pins: Vec<String> = next.clips.iter().map(|c| c.take.clone()).collect();
        guard
            .ensure_takes(&pins)
            .map_err(|_| CliError::Message("Missing or invalid take".to_string()))?;
        validate_cut(&next, &guard.take_cache)?;

        write_cut_atomic(&guard.cut_path, &next)?;
        let revision = cut_revision(&next)?;
        guard.cut = next.clone();
        guard.revision = revision.clone();
        Ok((next, revision))
    }

    /// Resolve every take referenced by `composition` to an on-disk path suitable for
    /// `cut_studio_media::export_composition`, materializing embedded sample media into a
    /// temporary file guarded by `TempFileGuard` when needed.
    pub async fn materialize_media_paths(
        &self,
        composition: &Composition,
    ) -> Result<(BTreeMap<String, PathBuf>, Vec<TempFileGuard>)> {
        let mut paths = BTreeMap::new();
        let mut guards = Vec::new();
        let temp_dir = std::env::temp_dir();

        for resolved in &composition.clips {
            let pin = &resolved.clip.take;
            if paths.contains_key(pin) {
                continue;
            }
            match self.media_for(pin).await? {
                TakeMedia::File { path, .. } => {
                    paths.insert(pin.clone(), path);
                }
                TakeMedia::Embedded { bytes, media } => {
                    let ext = Path::new(&media)
                        .extension()
                        .and_then(|e| e.to_str())
                        .unwrap_or("bin");
                    let tmp = temp_dir.join(format!("cut-studio-sample-{}.{ext}", Uuid::new_v4()));
                    fs::write(&tmp, bytes)?;
                    paths.insert(pin.clone(), tmp.clone());
                    guards.push(TempFileGuard { path: tmp });
                }
            }
        }

        Ok((paths, guards))
    }
}
