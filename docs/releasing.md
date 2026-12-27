# Releasing Cut Studio

Cut Studio ships the npm Capture SDK (`cut-studio`) and the native `cut-studio`
CLI in **lockstep** from a single annotated git tag `vX.Y.Z`.

## Release architecture

Pushing a tag `vX.Y.Z` triggers three coordinated workflows:

1. **`.github/workflows/publish.yml` (npm via OIDC Trusted Publishing)**
   - Rebuilds WASM (`pnpm run build:wasm`), Capture SDK + Studio UI
     (`pnpm run build`), and the native binary (`cargo build -p cut-studio`).
   - Runs `pnpm run typecheck`, `pnpm run test`, and `pnpm run test:render`.
   - Asserts `v<package.json version> == $GITHUB_REF_NAME`.
   - Publishes `cut-studio@X.Y.Z` to npm with `--provenance --access public`
     (tag `latest`, or `alpha` / `next` for prereleases).

2. **`.github/workflows/release.yml` (`cargo-dist` native binaries & installers)**
   - Generated from `dist-workspace.toml` by `cargo-dist` (`dist generate`).
     **Never hand-edit `release.yml`.**
   - Builds `cut-studio` for all 5 targets (`aarch64-apple-darwin`,
     `x86_64-apple-darwin`, `x86_64-unknown-linux-gnu`,
     `aarch64-unknown-linux-gnu`, `x86_64-pc-windows-msvc`), running
     `.github/build-setup.yml` first so `dist/studio/` is freshly built before
     compilation embeds the Studio UI.
   - Publishes the GitHub Release with all 5 archives, SHA-256 checksums,
     `cut-studio-installer.sh`, `cut-studio-installer.ps1`, and `cut-studio.rb`.

3. **`.github/workflows/publish-homebrew.yml` (zero-expiry Homebrew tap)**
   - Triggers automatically via `workflow_run` when `Release` completes with
     `conclusion == 'success'` on a tag push (skipping drafts and prereleases).
   - Mints a short-lived, single-repo installation token (`Contents: write`) for
     `wycats/homebrew-tap` via `actions/create-github-app-token@v3` using the
     `wycats-homebrew-tap-publisher` GitHub App secrets (`HOMEBREW_TAP_APP_ID`
     and `HOMEBREW_TAP_APP_PRIVATE_KEY`), then revokes the token in the post step.
   - Downloads only this release's `*.rb` asset(s) into a temp directory, copies
     into `Formula/`, runs `brew style --fix`, commits idempotently as the App
     `[bot]` user, and pushes to `wycats/homebrew-tap`.

> **Important:** `publish-jobs = ["homebrew"]` is **intentionally omitted** from
> `dist-workspace.toml`. `cargo-dist`'s built-in Homebrew job hardcodes an
> expiring `HOMEBREW_TAP_TOKEN` PAT, which has been retired in favor of the
> zero-expiry GitHub App workflow in `.github/workflows/publish-homebrew.yml`.
> Ignore `cargo-dist`'s warning that the built-in Homebrew publish job is
> disabled — `cut-studio.rb` is still generated and attached to every Release.

## Cutting a release

### 1. Prepare and merge the version bump PR

Bump the version in lockstep across:

- `package.json` (`"version": "X.Y.Z"`)
- `Cargo.toml` (`[workspace.package] version = "X.Y.Z"`)
- `Cargo.lock` (updated automatically by `cargo check` / `cargo test`)

If `crates/cut-studio-core` or `crates/cut-studio-wasm` changed since the last
WASM build, run `pnpm run build:wasm` and commit the updated `src/wasm/` files.

Run the full local verification suite:

```sh
pnpm run build
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build -p cut-studio
pnpm run typecheck
pnpm run test
pnpm run test:render
dist generate --check
```

Open a PR, wait for `CI / verify`, `CI / verify-windows`, `Release / plan`,
Vercel preview, and code review to pass, then merge to `main`.

### 2. Tag and push

On the exact merged commit on `origin/main`, confirm the versions match and push
an annotated tag:

```sh
git fetch origin main
git checkout --detach origin/main
node -p "require('./package.json').version"
grep '^version = ' Cargo.toml | head -n 1

git tag -a vX.Y.Z -m "vX.Y.Z"
git push origin vX.Y.Z
```

### 3. Verify all three release channels

Wait for `Publish`, `Release`, and the chained `Publish Homebrew Formula` runs to
succeed, then verify each channel before sharing install commands:

```sh
# 1. npm
npm view cut-studio@X.Y.Z version

# 2. GitHub Release installers & archives
BASE="https://github.com/wycats/cut-studio/releases/download/vX.Y.Z"
for asset in \
  cut-studio-installer.sh \
  cut-studio-installer.ps1 \
  cut-studio.rb \
  cut-studio-aarch64-apple-darwin.tar.xz \
  cut-studio-x86_64-apple-darwin.tar.xz \
  cut-studio-x86_64-unknown-linux-gnu.tar.xz \
  cut-studio-aarch64-unknown-linux-gnu.tar.xz \
  cut-studio-x86_64-pc-windows-msvc.zip; do
  curl -sfIL "$BASE/$asset" >/dev/null && echo "OK: $asset"
done

# 3. Homebrew tap formula
gh api repos/wycats/homebrew-tap/contents/Formula/cut-studio.rb \
  --jq '.content' | base64 -d | grep -E 'version |url '
```

Run a clean-room smoke check against the published binary (`cut-studio --version`,
`cut-studio validate example`, `cut-studio export example --out ...`).

## Manual operations & recovery

- **Verify GitHub App auth without touching the tap:**
  ```sh
  gh workflow run publish-homebrew.yml --repo wycats/cut-studio --ref main -f dry_run=true
  ```
- **Re-publish a specific release's formula to `wycats/homebrew-tap`:**
  ```sh
  gh workflow run publish-homebrew.yml --repo wycats/cut-studio --ref main \
    -f dry_run=false -f tag=vX.Y.Z
  ```
- **Dry-run npm publish:**
  ```sh
  gh workflow run publish.yml --repo wycats/cut-studio --ref main -f dry_run=true
  ```
- **Updating `cargo-dist` config:** edit `dist-workspace.toml`, run
  `dist generate`, verify with `dist plan` and `dist generate --check`, and
  commit both `dist-workspace.toml` and `.github/workflows/release.yml`.
