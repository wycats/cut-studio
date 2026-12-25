use std::fs;
use std::path::Path;

use serde_json::{Map, Value};

use crate::error::{CliError, Result};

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

/// Atomically publish a pretty-printed JSON file with `0o600` permissions on Unix.
pub fn publish_json(path: &Path, data: &Value) -> Result<()> {
    let mut body = serde_json::to_string_pretty(data)?;
    body.push('\n');
    cut_studio_media::write_file_atomic_with_mode(path, body.as_bytes(), Some(0o600))?;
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
