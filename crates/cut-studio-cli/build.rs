use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn copy_or_fallback(src: &Path, dst: &Path, fallback: &[u8]) {
    if src.is_file() {
        fs::copy(src, dst).expect("failed to copy Studio UI asset into OUT_DIR");
    } else {
        fs::write(dst, fallback).expect("failed to write fallback Studio UI asset into OUT_DIR");
    }
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let repo_root = manifest_dir
        .parent()
        .and_then(Path::parent)
        .expect("crates/cut-studio-cli must live two levels under repo root");
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let studio_out = out_dir.join("studio");
    fs::create_dir_all(&studio_out).expect("failed to create OUT_DIR/studio");

    let dist_studio = repo_root.join("dist").join("studio");
    let src_html = repo_root.join("src").join("studio-ui").join("index.html");
    let wasm_src = repo_root
        .join("src")
        .join("wasm")
        .join("cut_studio_wasm_bg.wasm");

    let watch_paths = [
        dist_studio.join("index.html"),
        dist_studio.join("studio.css"),
        dist_studio.join("studio.js"),
        dist_studio.join("cut_studio_wasm_bg.wasm"),
        src_html.clone(),
        wasm_src.clone(),
        repo_root.join("sample/studio/example/take.json"),
        repo_root.join("sample/studio/example/events.jsonl"),
        repo_root.join("sample/studio/example/bounds.jsonl"),
        repo_root.join("sample/studio/example/code.json"),
        repo_root.join("sample/studio/example/capture.svg"),
    ];
    for path in &watch_paths {
        println!("cargo:rerun-if-changed={}", path.display());
    }

    let dist_html = dist_studio.join("index.html");
    let dist_css = dist_studio.join("studio.css");
    let dist_js = dist_studio.join("studio.js");
    let dist_wasm = dist_studio.join("cut_studio_wasm_bg.wasm");

    let profile = env::var("PROFILE").unwrap_or_default();
    if profile == "release" || profile == "dist" {
        for required in [&dist_html, &dist_css, &dist_js] {
            assert!(
                required.is_file(),
                "Missing compiled Studio UI asset {} for release build. Run `pnpm run build` first.",
                required.display()
            );
        }
    }

    let html_fallback = fs::read(&src_html)
        .unwrap_or_else(|_| b"<!doctype html><title>Cut Studio</title>".to_vec());
    copy_or_fallback(&dist_html, &studio_out.join("index.html"), &html_fallback);
    copy_or_fallback(
        &dist_css,
        &studio_out.join("studio.css"),
        b"/* Run `pnpm run build` before building cut-studio to embed compiled Studio CSS */\n",
    );
    copy_or_fallback(
        &dist_js,
        &studio_out.join("studio.js"),
        b"// Run `pnpm run build` before building cut-studio to embed compiled Studio JS\n",
    );

    let wasm_source = if dist_wasm.is_file() {
        dist_wasm
    } else {
        wasm_src
    };
    copy_or_fallback(
        &wasm_source,
        &studio_out.join("cut_studio_wasm_bg.wasm"),
        &[],
    );
}
