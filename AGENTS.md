# Working in `cut-studio`

Cut Studio has a single Rust core (`crates/cut-studio-core`) shared across the
native `cut-studio` binary (`crates/cut-studio-cli`, Cargo package name
`cut-studio`), the built-in H.264/MP4 + Geist rasterizer
(`crates/cut-studio-media`), and the WebAssembly package
(`crates/cut-studio-wasm` -> `src/wasm/`), plus a TypeScript Capture SDK and
Studio UI (`src/`).

## Repository layout

- `crates/cut-studio-core` — single source of truth for Evidence v2 & Cut v1
  schemas, exact 30 fps tick timeline (`TICKS_PER_MS = 12`), target resolution,
  Geist HVAR metrics, `OverlayScene`, SVG projection, and WebVTT export.
- `crates/cut-studio-wasm` — `wasm-bindgen` bindings built into `src/wasm/`.
- `crates/cut-studio-media` — H.264 encode/decode (VideoToolbox on macOS, Media
  Foundation on Windows, OpenH264 fallback), fast-start BT.709 MP4 mux/demux,
  Lanczos3 scaling, static still & overlay rasterization, and atomic file writes.
- `crates/cut-studio-cli` — Cargo package `cut-studio` (binary `cut-studio`):
  CLI, `cut-studio.toml` config, `ProjectStore`, embedded Studio HTTP server,
  macOS VS Code stage manager (`src/stage/`), and recording IPC supervisor.
- `src/core/` — thin WASM-backed JS facade (`index.ts` is browser-safe and
  Zod-free with explicit `await initCore(wasmUrl?)`; `node.ts` is the `"node"`
  package export condition that auto-initializes synchronously).
- `src/capture/`, `src/vscode/` — Node-only Capture SDK (`web.*`, `vscode.*`,
  `RecordTransport`, IPC worker, Monaco code map extraction).
- `src/studio-ui/` — browser Studio UI bundled into `dist/studio/` and embedded
  into the native binary at compile time via `crates/cut-studio-cli/build.rs`.

## Toolchain & validation

- Use `pnpm` (`pnpm-lock.yaml` is the lockfile) and Node 24+ native TypeScript
  execution (`node scripts/...`). Do not add `tsx`/`ts-node`.
- Keep `src/core/index.ts` and `dist/studio/studio.js` free of `zod` imports.
- Rebuild WASM whenever `crates/cut-studio-core` or `crates/cut-studio-wasm`
  changes:
  ```sh
  pnpm run build:wasm
  ```
- Standard local validation before opening or updating a PR:
  ```sh
  pnpm run build
  cargo fmt --all -- --check
  cargo clippy --workspace --all-targets -- -D warnings
  cargo test --workspace
  cargo build -p cut-studio
  pnpm run typecheck
  pnpm run test
  pnpm run test:render
  ```
- When changing `site/` or docs config, also verify `pnpm run site:build`.
- When changing `dist-workspace.toml`, regenerate `.github/workflows/release.yml`
  with `dist generate` (never hand-edit `release.yml`) and check with
  `dist generate --check`.

## Releases

See [docs/releasing.md](docs/releasing.md) for the complete lockstep release
process covering npm (`publish.yml`), GitHub Releases across all 5 `cargo-dist`
targets (`release.yml`), and automated zero-expiry Homebrew tap publishing to
`wycats/homebrew-tap` (`publish-homebrew.yml`).
