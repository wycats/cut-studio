---
title: "RFC 0005: Capture Semantics, Surface Enrichment, and Live Symbol Scopes"
category: RFCs
stage: proposal
---

# RFC 0005: Capture Semantics, Surface Enrichment, and Live Symbol Scopes

- **Status:** Proposal (Stage 1)
- **Target repository:** `wycats/cut-studio`
- **Target entry points:** `cut-studio-core` (Rust + WASM), `cut-studio` native CLI (`stage`, `record`, `validate`), `cut-studio` Capture SDK (`cut-studio/capture`, `cut-studio/vscode`), built-in VS Code Stage Observer extension, Studio UI (`src/studio-ui/`)

## Summary

Today `cut-studio` records crisp Retina footage and 30 Hz DOM region boxes (`bounds.jsonl`), yet its understanding of what sits inside an editor surface stops at a single end-of-take DOM scrape of visible Monaco lines and ten flat top-level regular expressions. That approximation holds for static single-file snapshots, but it breaks immediately on realistic walkthroughs where a file opens mid-take, an editor splits into two panes, a module scrolls to a nested method, or an author punches into a function body.

This RFC establishes one unifying architectural model for rich surface capture: **Regions are the universal spatial floor; typed Surface Enrichments layer host-native semantics on top, keeping pixel geometry (measured from the rendered DOM) cleanly separated from semantic structure (queried from the authoritative runtime).** For VS Code stages managed by `cut-studio stage`, that semantic authority is a tiny, built-in, zero-UI, read-only Stage Observer helper extension installed automatically into each isolated stage profile and queried over an authenticated loopback endpoint using VS Code's stable Extension API (`vscode.executeDocumentSymbolProvider`, document URIs, workspace-relative paths, and visible line ranges). For standalone web and Monaco captures running outside a VS Code Extension Host, the Capture SDK degrades to local AST/tree-sitter symbol parsing rather than flat indentation heuristics.

Every downstream change follows causally from separating spatial geometry from runtime semantics. Code evidence becomes time-indexed through additive change-keyed keyframes (`mode: 'timeline'`) resolved at the playhead through a time-aware, recursive symbol query surface. Each enriched code surface declares its owning `regionId` explicitly while a take-level `surfaces.json` manifest records captured capability and provenance metadata, replacing fragile midpoint containment guesses in Studio.

Taking rich code surfaces seriously also reshapes framing, editing, and verification. Whole-line Code Spotlights keep full-pane-width dim-veil bands, while Code Punch-ins frame the rendered text span and relax the `1:1` Retina pixel floor so `2×` captures genuinely zoom in. Deep LSP symbol trees stay navigable in Studio's Inspector through bounded, collapsible symbol ribbons that auto-expand the active selection's ancestor chain. One shared pure-Rust empirical validator in `cut-studio-core` then enforces coordinate, DPI, Monaco line-geometry, symbol-span, and surface-to-region invariants both before a take commits and offline via `cut-studio validate`.

As a Stage 1 proposal spanning capture runtime, evidence schemas, camera geometry, validation, and Studio UX, this RFC asks maintainers to commit to the structural model now—the built-in zero-UI VS Code Stage Observer, off-stage AST fallback, explicit `regionId` linkage, and the Spotlight-versus-Punch-in framing split. Specific wire details, parser packaging, cadence and margin constants, validation tolerances, and Inspector collapse thresholds are working defaults meant to earn their final values during Stage 2–3 dogfooding (detailed in **Unresolved Questions**).

## Motivation

`cut-studio@0.5.0` separates recording, editing, and native export cleanly across a Rust core and CLI (`crates/cut-studio-core`, `crates/cut-studio-cli`), a lean Playwright Capture SDK (`src/capture/`, `src/vscode/`), and a browser Studio UI (`src/studio-ui/`). On short web flows and static single-file snapshots, the existing Evidence v2 pipeline works smoothly. On real VS Code extension walkthroughs, however, five tightly coupled failures surface at once.

Consider a concrete scene, `env-approval-walkthrough`, recorded on an isolated `internal-preview` VS Code stage. At the start of the take, `src/server/auth.ts` is open in the sole editor group—a 180-line TypeScript module containing `class SessionManager` with nested methods, callbacks, and helper interfaces. The author submits a prompt in Copilot Chat, approves a tool call that creates and opens `.env.development.local` in a split right editor pane mid-take, and then scrolls `src/server/auth.ts` down to `validateToken`.

First, symbol extraction cannot see the structure of `src/server/auth.ts` at all. In `src/capture/monaco.ts`, `extractMonacoCodeMap` scrapes visible `.view-line` text from the DOM and hands it to `inferSymbolsFromLines`, which computes the minimum indentation across all visible non-empty lines (`minIndent`), skips every line indented deeper than `minIndent`, matches ten hardcoded regular expressions covering JS/TS, Rust, and Python, and assigns each symbol's `endLine` to `next.line - 1`. Every method inside `SessionManager`, every nested callback or helper inside `validateToken`, and every declaration in JSON, TOML, YAML, Markdown, CSS, Go, or `.env` files disappears. Blank lines, trailing comments, and closing braces are swallowed into the preceding symbol, and scrolling partway into a class body shifts `minIndent` and invents broken scope boundaries. Even the file path is scraped from the active tab's `aria-label` (`split(',')[0]`), collapsing `src/server/auth.ts` to `auth.ts` and falling back to `'editor'` whenever tab chrome is customized or hidden.

Second, code geometry is frozen to the last frame of the recording. In `src/capture/record.ts`, `runVideoRecording` samples DOM regions into `bounds.jsonl` at 30 Hz, yet invokes `resolveCodeMap` exactly once after `options.host.stop()` completes. Downstream in `crates/cut-studio-core/src/targets.rs`, `resolve_target` passes timestamp `t` into `box_at(&take.bounds, &id, t)` for regions while ignoring `t` altogether for code targets. Once `.env.development.local` opens in a split pane mid-take and `src/server/auth.ts` scrolls down to `validateToken`, `code.json` describes only the final scrolled two-pane screen. Every earlier timestamp points at missing panes, wrong line coordinates, or the wrong file.

Third, Studio has no authoritative record of which captured region owns which code surface, and no empirical guardrails verify capture geometry. In `src/studio-ui/stage/candidates.ts`, `containedCodeFiles(take, box)` guesses region-to-code ownership by testing whether the geometric midpoint of `codeLinesBox` lies inside each region box—causing `workbench`, `editor`, `editor-active`, and `editor-left` to claim the same pane simultaneously while misclassifying scrolled or partially occluded editors. Neither capture commit (`crates/cut-studio-cli/src/record.rs`) nor `cut-studio validate` (`crates/cut-studio-cli/src/lib.rs`) checks whether captured Monaco lines overlap vertically, whether `textX` lies within the pane, whether `.view-line` rows align with gutter line numbers, whether nested symbol spans obey containment, or whether a code pane fits inside its owning region.

Fourth, whole-line Code Punch-ins barely zoom at all, for two compounding reasons in `targets.rs` and `geometry.rs`. In `crates/cut-studio-core/src/targets.rs`, `code_lines_box` always spans the full Monaco pane width (`surface.x .. surface.x + surface.width`), which on a `1280×720` VS Code window with the sidebar collapsed is roughly `0.903`. Even for a narrow column selection or a split pane, `compute_geometry` in `crates/cut-studio-core/src/geometry.rs` enforces a `1:1` native Retina pixel floor (`fit = 0.90`, or `2304×1296` native pixels at `inset = 0.90`) on every `2560×1440` `2×` take—clamping zoom to `1.11×` before the `1.35×` ceiling can ever engage. Simply raising the zoom ceiling without relaxing that Retina floor would have zero effect.

Fifth, bringing real nested LSP symbols into Studio without rethinking the Inspector creates an immediate usability failure. A real 180-line TypeScript module produces 25–45 nested symbols across three or four levels; in `src/studio-ui/views/inspector.ts`, `rebuildSymbols` renders every node of `buildSymbolTree` permanently expanded inside `#code-symbols`, pushing `Start`, `End`, and `Snap to event` below the fold, while `enrichmentForCode` in `candidates.ts` only counts top-level `surface.symbols.length` (reporting `1 symbol` when `class SessionManager` encloses thirty methods).

All five failures stem from one root cause: `cut-studio` currently treats rich interactive surfaces as an afterthought scraped from static DOM chrome at the end of a recording, rather than a first-class semantic layer grounded on explicit spatial regions, queried from the authoritative host runtime over time, and verified empirically.

## Guide-Level Explanation

### Regions as the floor, typed Enrichments on top

Every captured surface in `cut-studio` starts from one universal spatial floor: a **Region**, represented as a named normalized bounding box sampled continuously in `bounds.jsonl` (`editor-active`, `editor-left`, `editor-right`, `chat-confirmation`, `terminal`). Even when `cut-studio` knows nothing about what lives inside a rectangle, Studio can spotlight it, punch into it, and show its `□` Region badge.

When the capture host understands the internal semantics of a surface, it layers a **typed Surface Enrichment** on top of that floor. The architecture keeps two distinct responsibilities strictly apart: **pixel geometry** comes from the rendered Chromium or Electron DOM (`x`, `width`, `textX`, `charWidth`, and per-line `y` and `height`), while **semantic structure** comes from the authoritative runtime (VS Code's Extension Host and language servers on managed stages, or a local AST parser on standalone web/Monaco pages). Each enrichment record binds directly to its owning spatial floor via `regionId`, while a compact take-level `surfaces.json` manifest records which enrichment kinds and provenance sources the take captured:

```text
  bounds.jsonl (30 Hz)                code.json (static / multi / change-keyed timeline)
  ┌──────────────────────────┐        ┌───────────────────────────────────────────────────┐
  │ editor-left  [x,y,w,h]   │◀───────│ keyframe t=6420 · pane "left"                     │
  │ editor-right [x,y,w,h]   │◀───────│   regionId: "editor-left"                         │
  │ chat         [x,y,w,h]   │        │   file: "src/server/auth.ts"                      │
  │ terminal     [x,y,w,h]   │        │   lines: [{ line, y, height, text }, ...]         │
  └──────────────────────────┘        │   symbols: LSP DocumentSymbol tree (31 nodes)     │
               ▲                      └───────────────────────────────────────────────────┘
               │                                               ▲
               └─────────────── surfaces.json ─────────────────┘
                 take-level capability & provenance manifest
                 (per-timestamp ownership & counts resolved at t)
```

Notice why `surfaces.json` stays take-level rather than asserting one static file-to-region mapping for the entire clip. In a dynamic recording like `env-approval-walkthrough`, `src/server/auth.ts` occupies `editor-active` at `t = 0` and shifts to `editor-left` at `t = 6420` when `.env.development.local` opens in `editor-right`. Keeping `surfaces.json` focused on take-level capability and provenance metadata while resolving live region ownership, active filenames, and recursive symbol counts through `cut-studio-core` at playhead timestamp `t` keeps the evidence model self-consistent across arbitrary pane splits, tab switches, and scrolls.

### Walking through `env-approval-walkthrough` end to end

#### Opening the VS Code stage with the built-in Stage Observer

From the author's perspective, opening a VS Code stage looks identical to today: `cut-studio stage open internal-preview ./demo-workspace --vsix ./preview.vsix`. Because `cut-studio stage` already owns the isolated user-data and extensions directories for each profile, it automatically installs or updates the embedded, read-only `cut-studio.stage-observer` helper extension alongside the product VSIX, passes a fresh per-session bearer token via environment variables, launches VS Code as a normal production workbench, and verifies the observer's loopback health endpoint before reporting the stage ready.

On camera, nothing changes. The Stage Observer registers zero views, status bar items, commands, settings, or notifications, so workbench blocker checks stay clean and product extension behavior is untouched. Its endpoint is recorded separately from product extension provenance so upgrading `cut-studio` never perturbs the product VSIX fingerprint or triggers spurious `mixed-build` diagnostics across clips.

#### Recording a dynamic multi-file VS Code take

The scene module requires no extra ceremony because `vscode.scene` already observes Monaco editors by default:

```ts
// scenes/env-approval-walkthrough.ts
import { copilotChat, vscode } from 'cut-studio/vscode';

export default vscode.scene({
  use: [copilotChat()],
  async run({ page, chat, realtime, hold, mark }) {
    const turn = await chat.submit('Add token rotation and write local env defaults');
    const confirm = await turn.waitForConfirmation({ match: /Write \.env\.development\.local/ });
    await realtime('approval').run(() => confirm.allow());
    await turn.waitForResponse();
    mark('env-opened', 'Env file opened');
    await hold(1200);

    // Focus the left editor and scroll down to `validateToken`.
    await page.locator('.editor-group-container').first().click();
    await page.mouse.wheel(0, 720);
    await hold(1200);
  },
});
```

When `cut-studio record env-approval-walkthrough` starts, the Capture SDK pairs Monaco DOM measurement with Stage Observer queries. Right after the first compositor frame (`t = 0 ms`), `src/server/auth.ts` is visible in the sole editor group (`editor-active`). The observer supplies its canonical URI, workspace-relative path (`src/server/auth.ts`), visible line range (`L1–L42`), and nested `DocumentSymbol` tree (`SessionManager` enclosing `constructor`, `validateToken` enclosing `verifySignature`, `refreshSession`, and sibling helpers), which the Capture SDK joins to DOM line coordinates and emits as keyframe `0` linked explicitly to `regionId: "editor-active"`.

While Copilot streams its response and the editor remains idle, a lightweight fingerprint check detects no pane, file, or scroll change and writes nothing. At `t = 6420 ms`, after the developer approves the tool call, `.env.development.local` opens in a right split pane (`editor-right`) while `src/server/auth.ts` moves into `editor-left`. The fingerprint changes immediately, emitting keyframe `1` with two panes (`left` linked to `editor-left` and `right` linked to `editor-right`). At `t = 8150 ms`, the scene scrolls `src/server/auth.ts` down to `L48–L89` around `validateToken`; because `documentVersion` did not change, the observer serves the cached LSP symbol tree in under a millisecond and the Capture SDK emits keyframe `2` with the new visible line coordinates. Before the Rust supervisor renames `.recording-<uuid>` into `<root>/takes/env-approval-walkthrough/<id>`, it runs `cut-studio-core`'s empirical measurement validator across the recorded media dimensions, `bounds.jsonl`, `code.json`, and `surfaces.json`.

#### Editing in Studio and re-verifying offline

Opening the recorded take in `cut-studio studio` shows how that richer capture changes day-to-day editing. At `t = 2.0 s`, Studio queries `cut-studio-core` at the playhead and displays one `</>` code surface (`src/server/auth.ts`) owned by `editor-active`; scrubbing past `t = 6.42 s` switches smoothly to both `left · src/server/auth.ts` and `right · .env.development.local`, with `editor-left` and `editor-right` each advertising only the code surface they actually own. Opening the `</>` capability popover on `src/server/auth.ts` reports the real runtime provenance and nested counts resolved at the current playhead (`Source: VS Code LSP`, `Tracked: 42 lines · 31 symbols (3 levels)`, `Keyframes: 3`, `Owning region: editor-left`).

In the Inspector's symbol picker, `SessionManager` appears as a top-level scope with a compact disclosure toggle (`▸ 8`) while distant sibling classes stay collapsed inside a bounded scroll container so `Start`, `End`, and `Snap to event` never drop off-screen. Clicking line `64` directly on the Stage resolves the deepest enclosing symbol (`SessionManager › validateToken › verifySignature`), expands only that ancestor chain, highlights the active path, and scrolls `verifySignature` into view. Adding a Spotlight on `validateToken` (`left:lines:52-78`) keeps the clean full-pane-width cutout across `editor-left` that reads well under a dim veil; adding a Punch-in on the same target frames only the non-empty rendered text span plus comfortable editorial margins and relaxes the `2×` Retina pixel floor, zooming smoothly to roughly `1.65×` so the function fills the Stage crisply.

Offline, any teammate or CI workflow can run the exact same measurement invariants without opening VS Code:

```bash
cut-studio validate release-tour
cut-studio validate --take env-approval-walkthrough@8f3a1c
```

### Edge cases and failure modes

Three operational edge cases show how the architecture degrades cleanly without corrupting footage or blocking authors.

First, language servers do not always warm up instantaneously on a freshly opened stage. If `vscode.executeDocumentSymbolProvider` returns empty or hits its bounded timeout on the first query for `src/server/auth.ts`, the Stage Observer reports `symbolStatus: 'lsp-timeout'` (or `'lsp-empty'`) rather than stalling the screencast loop. The Capture SDK immediately falls back to local AST parsing for that keyframe and records `symbolSource: 'ast'` on the `CodeSurface` (with `'lsp-timeout'` noted in `surfaces.json` provenance), so the take commits cleanly and Studio's `</>` capability popover transparently tells the author why a pane used AST symbols rather than LSP. If a later keyframe in the same take succeeds after the language server finishes warming up, subsequent keyframes carry `symbolSource: 'lsp'`.

Second, a developer may upgrade the `cut-studio` binary while keeping a long-lived `0.5.0` VS Code stage open whose `stage-handle.json` has no `observer` block, or encounter an observer activation failure during a fresh `stage open`. When recording against a legacy handle lacking an `observer` block, the Capture SDK logs a single clear advisory recommending `cut-studio stage close && cut-studio stage open` and falls back to DOM extraction plus local AST parsing so existing workflows do not abruptly break. By contrast, during a fresh `cut-studio stage open`, if `cut-studio.stage-observer` fails to publish its discovery file or respond to `/v1/health` within `startup_timeout`, `StageManager::open` fails fast with an actionable diagnostic (naming the profile directory and extension host log path) rather than silently handing back a degraded stage.

Third, standalone web pages and documentation embeds (`web.scene({ code: monaco() })` or an un-staged `--cdp` target) have no VS Code Extension Host at all. In those scenes, the Capture SDK skips observer lookup entirely, extracts Monaco DOM geometry directly, reads full model text when `monaco.editor.getModels()` is exposed or parses the visible DOM slice fault-tolerantly via the local AST fallback, and marks `symbolSource: 'ast'` (or `'heuristic'` for languages without a grammar, and `'author'` / `'mixed'` when the scene supplies explicit narrative spans).

## Reference-Level Explanation

### Host-native symbol acquisition: the Stage Observer and AST fallback

The Stage Observer extension is identified as `cut-studio.stage-observer` and ships embedded inside the native `cut-studio` CLI binary alongside embedded Studio UI assets (`crates/cut-studio-cli/src/assets.rs`) as a tiny, dependency-free CommonJS bundle plus `package.json` with zero runtime `node_modules`. When `StageManager::open` (`crates/cut-studio-cli/src/stage/mod.rs`) prepares an isolated profile under `<storage_root>/<profile>/`, it installs or updates `cut-studio.stage-observer` as a normal extension inside `<profile_dir>/extensions/`. Passing `--extensionDevelopmentPath` is explicitly avoided because it switches VS Code into Extension Development Host mode, mutates window titles (`[Extension Development Host]`), breaks `expectedWindowTitle(handle.workspace)` in `src/vscode/scene.ts`, and alters extension-host error reporting.

To keep helper upgrades completely isolated from product provenance, `StageManager::open` omits `cut-studio.stage-observer` from the product `extensions` array on `StageHandle`. Both `vsixSha256` and `Take.provenance.build` (`BuildInfo { scope, fingerprint }`) remain keyed strictly to the product `--vsix`, so upgrading `cut-studio` never triggers false `mixed-build` warnings in `crates/cut-studio-core/src/composition.rs`.

To guarantee that the observer can never pollute footage, trip `assertNoWorkbenchBlockers` (`src/vscode/workbench.ts`), or interfere with product VSIX tests, it enforces a strict zero-UI, read-only contract. Its `package.json` declares `contributes: {}`—no views, status bar items, menus, configuration settings, keybindings, or Command Palette commands—and its runtime never invokes modal dialogs, notifications, quick picks, or output channels. It never edits documents, alters selections, opens editors, or modifies settings, and it relies exclusively on stable VS Code Extension APIs (`vscode.window.visibleTextEditors`, `vscode.window.activeTextEditor`, `vscode.workspace.asRelativePath`, `vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', uri)`), requiring zero `--enable-proposed-api` entries. Whenever `CUT_STUDIO_OBSERVER_TOKEN` and `CUT_STUDIO_OBSERVER_DISCOVERY_PATH` are absent from the extension host environment, `activate()` returns immediately without opening any socket.

Discovery and transport build directly on `stage_environment` in `crates/cut-studio-cli/src/stage/mod.rs`, which strips `ELECTRON_RUN_AS_NODE` and `VSCODE_*` while preserving `CUT_STUDIO_*`. During `StageManager::open`, the CLI generates a 256-bit random hex bearer token and passes `CUT_STUDIO_OBSERVER_TOKEN` and `CUT_STUDIO_OBSERVER_DISCOVERY_PATH=<profile_dir>/stage-observer.json` into the launched VS Code process. On `onStartupFinished`, the extension binds Node's `http.createServer` strictly to `127.0.0.1:0`—an ephemeral loopback port that avoids macOS's 103-byte Unix socket path limit enforced by `assert_user_data_socket_path` and behaves identically on macOS, Linux, and Windows—and atomically writes `stage-observer.json` (`0o600` on Unix) with `{ protocolVersion, url, pid, observerVersion }`.

`StageManager::open` then waits within `startup_timeout` for the discovery file, probes `GET /v1/health` with `Authorization: Bearer <token>`, and persists an optional `observer` block (`{ url, token, protocolVersion, version }`) inside `stage-handle.json`, which already lives inside the `0o700` profile directory and is removed alongside `stage-observer.json` on `StageManager::close`. Every endpoint enforces constant-time bearer-token comparison (`401 Unauthorized` on mismatch) and rejects non-loopback `Host` headers.

| Endpoint | Purpose | Response summary |
| --- | --- | --- |
| `GET /v1/health` | Startup readiness probe | `{ "ok": true, "protocolVersion": 1, "version": "..." }` |
| `GET /v1/fingerprint` | Cheap change-detection poll during video capture | `{ "editors": [{ "uri", "viewColumn", "active", "version", "visibleRanges" }] }` |
| `GET /v1/editors?symbols=1` | Full editor and LSP symbol snapshot | Visible text editors with URI, workspace-relative path, `languageId`, `lineCount`, `documentVersion`, `visibleRanges`, and normalized `DocumentSymbol` tree |

Each visible editor returned by `GET /v1/editors?symbols=1` conforms to a compact TypeScript contract:

```ts
export interface ObserverSymbol {
  readonly name: string;
  readonly detail?: string;
  readonly kind: string;               // normalized lowercase SymbolKind (e.g. "class", "method", "function")
  readonly startLine: number;          // 1-based inclusive full range
  readonly endLine: number;            // 1-based inclusive full range
  readonly selectionStartLine: number; // 1-based inclusive identifier range
  readonly selectionEndLine: number;   // 1-based inclusive identifier range
  readonly children: readonly ObserverSymbol[];
}

export interface ObserverEditorSnapshot {
  readonly uri: string;
  readonly file: string;               // workspace-relative path when inside workspace, else basename/fsPath
  readonly languageId: string;
  readonly viewColumn: number | null;
  readonly active: boolean;
  readonly documentVersion: number;
  readonly lineCount: number;
  readonly visibleRanges: readonly { readonly startLine: number; readonly endLine: number }[];
  readonly symbols: readonly ObserverSymbol[];
  readonly symbolStatus: 'lsp' | 'lsp-empty' | 'lsp-timeout' | 'lsp-error';
}
```

Inside the observer extension, only successful non-empty (`'lsp'`) `executeDocumentSymbolProvider` results are cached by `(uri, documentVersion)` so scrolling a warmed file during a recording returns cached symbols in under a millisecond without re-invoking the language server. Empty or failed outcomes (`'lsp-empty'`, `'lsp-timeout'`, `'lsp-error'`) remain uncached (with a short retry floor) so a language server that finishes indexing mid-take upgrades subsequent keyframes to `'lsp'` automatically. Queries run under a bounded timeout (`750 ms` during live capture, `1500 ms` on static snapshots) and normalize legacy flat `vscode.SymbolInformation[]` responses into nested `ObserverSymbol[]` trees by range containment.

In `src/capture/monaco.ts`, the Capture SDK joins each DOM `.monaco-editor` measurement (`x`, `width`, `textX`, `charWidth`, visible lines, plus transient DOM `y`/`height` used only for capture-time pane ordering and matching rather than serialized onto `CodeSurface`) with an `ObserverEditorSnapshot` using a deterministic cascade. It first matches the DOM pane's visible `[firstLine, lastLine]` overlap and tab basename against `observer.visibleRanges` and `basename(observer.file)`, breaks same-file split-pane ties by comparing `.editor-group-container.active` against `observer.active` and visual layout order (`orderAndKeyPanes`) against `viewColumn`, and falls back to DOM filename plus local AST parsing for any Monaco widget that is not a VS Code `TextEditor` (such as a webview editor).

Outside managed VS Code stages, `extractMonacoCodeMap` runs a local AST/tree-sitter parser keyed by language or file extension over full Monaco model text when `monaco.editor.getModels()` is accessible, or fault-tolerantly over the visible DOM slice (`symbolSource: 'ast'`). It retains `inferSymbolsFromLines` only as a labeled `'heuristic'` last resort for unrecognized languages, while extending `monaco({ symbols })` with `'merge'` (default) and `'replace'` modes for author-supplied conceptual spans.

### Time-indexed code evidence and symbol-tree queries

To preserve full backward compatibility with Evidence v2 takes (`mode: 'static'` and `mode: 'multi'`) while representing dynamic editor timelines, `CodeMap` in `crates/cut-studio-core/src/evidence.rs` adds a single timeline variant, `TimelineCodeMap` (`mode: 'timeline'`), together with additive optional fields on `CodeSymbol` and `CodeSurface`:

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SymbolSource {
    Lsp,
    Ast,
    Heuristic,
    Author,
    Mixed,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeSymbol {
    pub name: String,
    pub kind: String,
    pub start_line: u32,
    pub end_line: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selection_start_line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selection_end_line: Option<u32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<CodeSymbol>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeSurface {
    pub file: String,
    pub x: f64,
    pub width: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub char_width: Option<f64>,
    pub lines: Vec<CodeLine>,
    #[serde(default)]
    pub symbols: Vec<CodeSymbol>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document_line_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol_source: Option<SymbolSource>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeKeyframe {
    pub t_ms: u64,
    pub panes: BTreeMap<String, CodeSurface>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_order: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineCodeMap {
    pub mode: String, // must be "timeline"
    pub keyframes: Vec<CodeKeyframe>, // non-empty, strictly increasing t_ms <= media duration
}
```

Every `CodeKeyframe` uses one uniform shape—`panes: BTreeMap<String, CodeSurface>` plus optional `pane_order`—so there is no split between single-pane and multi-pane keyframe representations. On `CodeSurface`, omitting `symbol_source` (`Option::None`) denotes a legacy take with unknown provenance, whereas `Some(SymbolSource::None)` explicitly records that symbol extraction was disabled or yielded no symbols. A single-pane keyframe stores one entry under `"main"`, and bare `lines:...` targets resolve through the exact same one-pane fallback `code_surface_for` already implements on `MultiCodeMap` (`panes.len() == 1`), while multi-pane keyframes use visual pane keys (`"left"`, `"right"`, `"top"`, `"bottom"`) ordered by `pane_order` rather than Rust's lexicographical `BTreeMap` iteration order (retiring the JS key-reordering workaround in `src/capture/monaco.ts`). Snapshots and video takes whose editor state never changes after `t = 0` continue emitting `mode: 'static'` or `mode: 'multi'`; `mode: 'timeline'` is written only when two or more distinct code states occur during a video take, allowing empty keyframes (`panes: {}`) whenever no editor is visible (either at `t = 0` before the first file opens or after all editors close) while still requiring at least one non-empty keyframe across the timeline.

During `runVideoRecording` (`src/capture/record.ts`), code capture runs as a change-keyed companion alongside the 30 Hz DOM bounds loop rather than duplicating full Monaco extraction at 30 Hz. Immediately after the first compositor frame (`t = 0`), the Capture SDK records keyframe `0` (mirroring `bounds: [{ tMs: 0, boxes }]`). While the scene executes, a cheap fingerprint check runs at roughly 5 Hz (every 200 ms) and triggers immediately on `mark()`, `press`, or editor-region box changes observed in `bounds.jsonl`, hashing `(paneCount, quantized editorRect, activeTab/URI, firstVisibleLine, lastVisibleLine, documentVersion)` per visible `.monaco-editor`.

Only when the fingerprint diverges from the last emitted keyframe does the SDK execute a full DOM + Stage Observer extraction stamped with `clock.elapsed()`. During rapid smooth-scrolling animations, transient keyframes shorter than `150 ms` are coalesced so a 400 ms scroll records its settled destination rather than a dozen half-scrolled intermediate frames, whereas tab switches and split-pane opens emit immediately with zero debounce. One final fingerprint pass runs immediately before `host.stop()` so late transitions right before the clip ends are never dropped.

Because code evidence now varies over time and symbols form nested trees, `crates/cut-studio-core/src/targets.rs` (and its `cut-studio-wasm` exports) introduces a canonical time-aware and recursive query surface to replace flat, timeless callers such as `describe_parsed_target` and Studio's `candidates.ts`:

```rust
pub fn code_at(code: &CodeMap, t_ms: f64) -> Option<&CodeKeyframe>; // stepwise binary search, no interpolation
pub fn code_panes_at(code: &CodeMap, t_ms: f64) -> Vec<CodePaneEntry>;
pub fn code_surface_at(code: Option<&CodeMap>, pane: Option<&str>, t_ms: f64) -> Option<CodeSurface>;
pub fn describe_target_at(value: &TargetValue, code: Option<&CodeMap>, t_ms: f64) -> String;

pub fn count_symbols(symbols: &[CodeSymbol]) -> u32;
pub fn max_symbol_depth(symbols: &[CodeSymbol]) -> u32;
pub fn find_symbol_exact(symbols: &[CodeSymbol], start_line: u32, end_line: u32) -> Option<&CodeSymbol>;
pub fn find_enclosing_symbol(symbols: &[CodeSymbol], start_line: u32, end_line: u32) -> Option<&CodeSymbol>;
```

Stepwise binary search selects the last keyframe with `(kf.t_ms as f64) <= t_ms` (returning `None` if `t_ms < keyframes[0].t_ms`, though recorded timelines always start at `t_ms: 0`) and never linearly interpolates across keyframes, because interpolating line `y` boxes across a tab switch or scroll jump produces nonsensical blended rectangles. `resolve_target(take, target, t)` switches `Target::Code` to `code_surface_at(take.code.as_ref(), pane.as_deref(), t)`. Punch-in pinning in `evaluate_resolved_ticks` (`crates/cut-studio-core/src/composition.rs`) stays intact because punch focus is resolved once at `p.start_ms as f64`, while `validate_cut` continues validating every spotlight and punch-in at `span.start_ms as f64`. Existing timeless functions (`code_panes`, `code_surface_for`, `describe_target`) delegate to `t_ms = 0.0` so static callers keep compiling without breaking changes, and recursive helpers (`count_symbols`, `max_symbol_depth`, `find_symbol_exact`, `find_enclosing_symbol`) work uniformly over both nested `children` trees and legacy flat `symbols` arrays—so `enrichmentForCode` in `candidates.ts` reports all 31 nested symbols in `src/server/auth.ts` instead of `surface.symbols.length === 1`.

### Surface enrichment contract and region linkage

To keep `take.json` (`TakeManifestV2`) lightweight for fast project indexing (`list_takes_in_root` in `crates/cut-studio-cli/src/project.rs`), take-level enrichment capabilities and provenance live in an optional additive sibling file `surfaces.json` inside `<root>/takes/<scene>/<id>/`, loaded alongside `code.json` by `load_take_from_root` and `parse_take_files`. Crucially, `surfaces.json` is strictly a **take-level capability and provenance index**—it never claims a single static `regionId`, file label, or symbol count for a dynamic take where panes split or switch files mid-clip:

```rust
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum SurfaceCapability {
    Region {
        tracked_regions: u32,
    },
    Code {
        lines: bool,
        columns: bool,
        text: bool,
        symbols: bool,
        symbol_sources: Vec<SymbolSource>,
        keyframes: u32,
    },
    // Reserved for future RFCs after dogfooding on real recordings:
    // Chat { ... },
    // Terminal { ... },
    // DomText { ... },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ObserverProvenance {
    pub version: String,
    pub protocol_version: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fallback_events: Vec<String>, // e.g. "lsp-timeout"
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TakeSurfaces {
    pub schema_version: u32, // 1
    pub capabilities: Vec<SurfaceCapability>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observer: Option<ObserverProvenance>,
}
```

Per-timestamp surface ownership, active file labels, and live symbol counts/depths are resolved directly from time-indexed evidence at playhead `t` via `code_panes_at(take.code, t)` and `CodeSurface.region_id` (with future time-varying enrichments such as `chat`, `terminal`, or `dom-text` following the exact same split: take-level capabilities in `surfaces.json`, live ownership in their timestamped evidence stream). Older takes without `surfaces.json` remain completely valid; `cut-studio-core` synthesizes a read-only `TakeSurfaces` summary on load from `bounds` and `code` so Studio only ever speaks one contract.

During DOM extraction in `src/capture/monaco.ts` and `src/vscode/regions.ts`, every captured Monaco editor resolves its `regionId` directly from DOM ancestry rather than post-hoc geometry:

- **Split VS Code editor groups:** When two groups are visible (`sampleVscodeEditorGroupBounds` emitting `editor-left`/`editor-right` or `editor-top`/`editor-bottom`), each `.monaco-editor`'s enclosing `.editor-group-container` binds directly to that group's region ID.
- **Single VS Code editor group:** `regionId` binds to `"editor-active"`, falling back to `"editor"` if `"editor-active"` was disabled.
- **Standalone web scenes:** `regionId` binds via `element.closest(...)` to the smallest enclosing captured selector or `[data-cut-region]` element.

In Studio (`src/studio-ui/stage/candidates.ts`), `candidateFor` and `evidenceAt` query `code_panes_at(take.code, view.sourceMs)` and match `pane.surface.regionId === target` directly—eliminating `containedCodeFiles`'s midpoint heuristic and its false multi-parent attribution across `workbench`, `editor`, and `editor-active` while retaining the midpoint fallback only for legacy takes lacking `regionId`.

### Spotlight and Code Punch-in framing

Spotlights and Code Punch-ins serve opposite visual purposes and need separate focus geometry in `crates/cut-studio-core/src/targets.rs` and `crates/cut-studio-core/src/geometry.rs`. A whole-line Spotlight cuts an un-dimmed window through a dark veil; keeping `code_lines_box` full-pane-width (`surface.x .. surface.x + surface.width`) produces crisp rectangular highlight bands instead of ragged cutouts over the editor background (while explicit column targets like `lines:52:8-52:24` continue spotlighting exact column spans via `code_range_boxes`). A Code Punch-in, by contrast, moves the camera to bring code closer to the viewer, so `ResolvedTarget` (or a dedicated `code_punch_box(surface, range)` invoked when resolving punch focus in `evaluate_resolved_ticks`) should frame only the non-empty rendered text span plus comfortable margins—and `compute_geometry` must fix the `fit` floor that currently blocks zooming on `2×` Retina captures.

As shown in `crates/cut-studio-core/src/geometry.rs`, `fit = 1.0.min((CANVAS_WIDTH * d * inset) / width).min((CANVAS_HEIGHT * d * inset) / height)` evaluates to `0.90` on a `2560×1440` (`d = 2.0`) capture at `inset = 0.90`, because `fit` floors the crop against `1:1` native Retina pixels (`2304×1296`). Inside `fit.max(1.0 / 1.35).max(focus.width).max(focus.height)`, that `0.90` floor dominates any smaller `1.0 / max_zoom` term, locking standard `2×` captures to `1.11×` zoom regardless of the ceiling constant. Relaxing the pixel-density floor to `fit / d` floors the crop against `1×` logical pixels (`1152×648` native source pixels at `inset = 0.90`), guaranteeing that every logical canvas pixel still has at least one native source pixel while letting SIMD Lanczos3 upscale smoothly to the `2×` export grid up to the editorial `max_zoom` ceiling:

```rust
// crates/cut-studio-core/src/targets.rs
pub fn code_punch_box(surface: &CodeSurface, range: &LineRangeTarget) -> Option<Rect> {
    let full = code_lines_box(surface, range.start_line, range.end_line)?;
    let cw = match surface.char_width {
        Some(cw) if cw > 0.0 => cw,
        _ => return Some(full),
    };
    let origin_x = surface.text_x.unwrap_or(surface.x);
    let pane_right = surface.x + surface.width;

    // Scan non-empty matched lines for 1-based UTF-16 [min_col, max_col]; fall back to full box if all blank.
    let Some((min_col, max_col, avg_line_h)) = non_empty_text_extents(surface, range) else {
        return Some(full);
    };
    let text_left = origin_x + ((min_col - 1) as f64) * cw;
    let text_right = origin_x + (max_col as f64) * cw;

    // Snap left edge to include the line-number gutter for low-indentation code.
    let left = if text_left - surface.x <= 8.0 * cw {
        surface.x
    } else {
        (text_left - 4.0 * cw).max(surface.x)
    };
    let right = (text_right + 6.0 * cw).min(pane_right);
    let top = (full.y - avg_line_h).max(0.0);
    let bottom = (full.y + full.height + avg_line_h).min(1.0);

    Some(Rect { x: left, y: top, width: (right - left).max(cw), height: bottom - top })
}

// crates/cut-studio-core/src/geometry.rs
// `is_code_punch` is true when every resolved target in the punch-in is `Target::Code`.
let max_zoom = match (take.media.scale(), is_code_punch) {
    (MediaScale::Two, true) => 1.85,
    _ => 1.35,
};
let pixel_floor = fit / d; // 0.45 on 2560x1440 (2x) at inset=0.90; 0.90 on 1280x720 (1x)
let min_ratio = pixel_floor.max(1.0 / max_zoom);
let ratio = 1.0_f64.min(min_ratio.max(focus.width).max(focus.height));
```

Relaxing `pixel_floor` to `fit / d` applies to all `2×` Retina punch-ins, not just code targets: narrow `2×` Region Punch-ins (previously stalled at `1.11×` by `fit = 0.90`) can now reach their existing `1.35×` ceiling cleanly, while `2×` Code Punch-ins can reach `1.85×`. Because `compute_geometry` centers the crop on `focus.x + focus.width / 2.0` and clamps within the source frame, the horizontal margins (`4 * cw` left or gutter-snapped to `surface.x`, `6 * cw` right, `1 * avg_line_h` top/bottom) widen `focus.width` enough that short statements never over-zoom awkwardly against a viewport bezel. Clamping `left` and `right` strictly to `[surface.x, surface.x + surface.width]` also handles horizontal scrolling and outlier long comment or URL lines gracefully: if a single long line spans past the visible pane edge or the pane is horizontally scrolled, the focus box smoothly widens up to the visible pane width without escaping the editor container or clipping off-screen coordinates. For multi-target Code Punch-ins (`['left:lines:8-24', 'right:lines:12-30']`), `union_rects` merges each target's punch focus box, and takes without `char_width` or line `text` (`includeText: false` or legacy takes) fall back transparently to `code_lines_box`. On a `1×` `1280×720` capture (`d = 1.0`), `fit / d` remains `0.90` so low-DPI text never upscales blurry pixels beyond `1:1`, while an oversized `1×` `1920×1080` capture (`fit = 0.60`) still respects the `1.35×` ceiling.

### Empirical measurement invariants

One pure-Rust validation module in `cut-studio-core` (`crates/cut-studio-core/src/verify.rs`) defines empirical measurement invariants over a `Take` and its optional capture metadata. Because it lives in `cut-studio-core`, the identical checks run in two places: at capture commit in `crates/cut-studio-cli/src/record.rs` right before atomically renaming `.recording-<uuid>` into `<root>/takes/<scene>/<id>` (where errors abort commit so corrupt geometry never lands on disk, and warnings print to stderr), and offline in `cut-studio validate` (`crates/cut-studio-cli/src/lib.rs`) across every take referenced by a cut or directly on a single take via `cut-studio validate --take <scene>@<id>` (working CLI spelling; see **Unresolved Questions**).

| Invariant family | Concrete check | Severity (working default) |
| --- | --- | --- |
| **Coordinate & DPI** | Every `Rect` in `bounds.jsonl` and `code.json` satisfies finite IEEE-754 bounds `0 <= x, y <= 1`, `0 < width, height <= 1`, `x + width <= 1.0`, `y + height <= 1.0`. | **Error** |
| **Coordinate & DPI** | When `provenance.metadata.captureViewport` (`{ width, height, deviceScaleFactor }`) is recorded, `media.width == even(width * scale)`, `media.height == even(height * scale)` (accounting for RFC 0004's `yuv420p` even-dimension padding on odd `1×` viewports), and `deviceScaleFactor == media.scale`. | **Error** |
| **Coordinate & DPI** | `events` timestamps are non-decreasing (`<= durationMs`), `bounds` `tMs` are strictly increasing (`<= durationMs`), and `TimelineCodeMap` keyframe `tMs` are strictly increasing (`<= durationMs`). | **Error** |
| **Monaco line geometry** | Within each `CodeSurface`, `lines` have strictly increasing positive `line` numbers (no duplicates) and strictly increasing `y` coordinates (`lines[i].y < lines[i+1].y`). | **Error** |
| **Monaco line geometry** | Positive, non-overlapping line heights: `lines[i].height > 0` and `lines[i].y + lines[i].height <= lines[i+1].y + 0.002` (small subpixel tolerance for fractional CSS line heights). | **Error** (`> 0.005`), **Warning** (`0.002..=0.005`) |
| **Monaco line geometry** | Text origin and glyph width bounds: if `text_x` is present, `x <= text_x < x + width`; if `char_width` is present, `0.001 <= char_width <= 0.1` and `char_width < width`. | **Error** on `text_x` outside pane or `char_width <= 0`; **Warning** on unusual `char_width` |
| **Monaco line geometry** | Capture-time gutter alignment: during DOM extraction, whenever `.margin-view-overlays .line-numbers` is visible, the Capture SDK checks that each matched `.view-line` vertical midpoint lies within `0.5 * lineHeight` of its gutter label and persists any mismatch count in `surfaces.json` diagnostics so `verify.rs` evaluates it uniformly at commit and offline. | **Warning** (or **Error** on unmatched visible rows after calibration) |
| **Symbol spans** | Every `CodeSymbol` satisfies `1 <= start_line <= end_line`; if `selection_start_line`/`selection_end_line` are present, `start_line <= selection_start_line <= selection_end_line <= end_line`. | **Error** |
| **Symbol spans** | Hierarchical containment: for every child in `symbol.children`, `parent.start_line <= child.start_line && child.end_line <= parent.end_line`. | **Error** |
| **Symbol spans** | Document/viewport overlap: if `document_line_count` is known, `end_line <= document_line_count`; when `symbols` is non-empty on a visible pane, at least one symbol overlaps or encloses `[first_visible_line, last_visible_line]`. | **Error** on `end_line > document_line_count`; **Warning** if zero symbols overlap visible range |
| **Surface-to-region consistency** | When a `CodeSurface` specifies `region_id`, that key exists in `bounds.jsonl` at the keyframe's `tMs`, and the pane's outer box (`x .. x+width`, `first_line.y .. last_line.bottom`) lies inside the owning region within a `0.005` chrome/border tolerance. | **Error** on missing `region_id`; **Warning** on containment drift `> 0.005` |

Pre-RFC-0005 takes omit `captureViewport`, `document_line_count`, and `region_id`; invariants conditioned on optional fields are skipped when absent, while all core coordinate, line-ordering, and symbol-span checks validate legacy takes immediately.

### Studio Inspector: collapsible symbol ribbons

`buildSymbolTree` in `src/studio-ui/symbol-tree.ts` currently infers nesting from a flat `CodeSymbol[]` list by finding the smallest strictly enclosing line range. With additive `children` on `CodeSymbol`, `buildSymbolTree` projects explicit `children` directly whenever present (preserving LSP sibling order and identical-range siblings), assigns `depth`, `path`, and a stable `nodeId` (`paneId + ':' + path.join('/') + ':' + startLine + '-' + endLine`), and falls back unchanged to range-containment inference on legacy flat takes.

To stop 25–45 nested LSP symbols from pushing timing controls off-screen in `src/studio-ui/views/inspector.ts`, `#code-symbols` renders inside a bounded scroll container (`max-height: min(34vh, 260px)`, `overflow-y: auto`, with subtle scroll-fade edges) so `Start`, `End`, and `Snap to event` stay permanently visible. Top-level scopes (`depth === 0`) always remain visible, and any parent renders a compact disclosure chevron (`▸` / `▾`) alongside a muted descendant count pill when collapsed (`SessionManager ▸ 8`). On small demo files (`<= 12` total symbols via `count_symbols` and `max_symbol_depth <= 1`), the ribbon stays fully expanded to preserve one-click ergonomics; once a pane exceeds that threshold, non-ancestor branches collapse by default while preserving transient user toggles per `(take, paneId)`.

Clicking or dragging a code range on the Stage—or selecting an existing Spotlight or Punch-in on Tracks—resolves the exact or deepest enclosing `SymbolNode` via `find_enclosing_symbol`. The Inspector then auto-expands only that symbol's ancestor chain (cleanly collapsing previously auto-expanded branches without discarding branches the user manually pinned open), marks `data-selected-path="true"`, and scrolls the active row into view.

Full tree keyboard navigation (`ArrowUp`/`ArrowDown` across visible rows, `ArrowRight` to expand or descend, `ArrowLeft` to collapse or ascend, `Enter`/`Space` to select) keeps the ribbon operable without a pointer, while `src/studio-ui/stage/target-browser.ts` consumes the same normalized tree.

Because the Stage Observer returns full-document LSP symbol trees even when a pane is scrolled to a slice such as `L48–L89`, `#code-symbols` distinguishes three visibility states against the active keyframe's visible line window `[firstVisibleLine, lastVisibleLine]`. Symbols fully inside the viewport remain normal targetable rows. Enclosing ancestors whose ranges span beyond the viewport—such as `class SessionManager` (`L12–L165`) around `validateToken` (`L52–L78`)—remain visible and expandable as structural context with a subtle partial-visibility indicator, targeting their visible clipped intersection (or showing that the outer span extends off-screen) so authors never lose orientation. Completely off-screen sibling symbols such as `refreshSession` (`L110–L140`) are non-targetable at that playhead—filtered out or shown muted/disabled—so an author can never create a broken target that fails to resolve at the current timestamp (leaving whether off-screen siblings are hidden behind a toggle or shown dimmed for Stage 3 ergonomics calibration).

### IPC protocol and native supervisor integration

The Rust supervisor and Node Capture SDK worker (`crates/cut-studio-cli/src/ipc.rs` and `src/capture/ipc-client.ts`) require only small additive extensions to carry observer discovery, take-level surface metadata, and capture viewport dimensions. `StageHandleConfig` gains an optional `observer` block populated by `StageManager::open`, while `EvidenceMessage` accepts `TimelineCodeMap` inside `code` alongside optional `surfaces` and `captureViewport`:

```json
// StageHandleConfig addition (CLI -> Worker)
{
  "observer": {
    "url": "http://127.0.0.1:51423",
    "token": "<64-hex-chars>",
    "protocolVersion": 1,
    "version": "0.6.0"
  }
}

// EvidenceMessage additions (Worker -> CLI)
{
  "surfaces": { "schemaVersion": 1, "capabilities": [ ... ], "observer": { ... } },
  "captureViewport": { "width": 1280, "height": 720, "deviceScaleFactor": 2 }
}
```

Because `StageHandleConfig` and `EvidenceMessage` deserialize JSON with `#[serde(default)]` optional fields, Stage 2 will decide whether to bump `PROTOCOL_VERSION` from `1` to `2` for crisp failure when mismatched CLI/SDK versions disagree on observer or surface support, or to keep `protocolVersion: 1` with explicit capability negotiation in `HelloMessage`.

## Drawbacks

Shipping `cut-studio.stage-observer` inside the `cut-studio` repository introduces a small VS Code extension build artifact embedded into `cut-studio-cli`, a loopback startup handshake in `StageManager::open`, and cross-platform integration tests verifying zero-UI behavior across VS Code updates. Even though it uses only stable Extension APIs, Extension Host activation timing across macOS, Linux, and Windows adds surface area that CI must exercise continuously.

Querying real language servers introduces readiness variance that synchronous DOM scraping did not have. On a cold stage, TypeScript, `rust-analyzer`, or Pylance may still be indexing when a fast scene starts recording, causing the first query to return empty or hit the timeout and fall back to AST symbols until indexing finishes. Scenes that require full LSP symbols from frame zero may need a short preflight wait or warmup barrier.

Time-indexed `mode: 'timeline'` code maps also grow evidence payloads on long, dynamic takes. Even with change-keyed emission and smooth-scroll coalescing, a recording that scrolls frequently through large modules writes substantially more JSON than a single end-of-take snapshot unless `symbolTables` deduplication is adopted when Stage 2–3 measurements warrant it.

Tightening horizontal text-span framing for Code Punch-ins and relaxing the `fit / d` pixel floor for `2×` Retina captures deliberately alters rendered punch-in crops compared to `0.5.0`—both for whole-line code punch-ins (up to `1.85×`) and for narrow `2×` region punch-ins (which can now reach their existing `1.35×` ceiling instead of stalling at `1.11×`). While the new framing matches author intent far better than a `1.11×` crop, re-exporting existing pre-`1.0` `2×` cuts under the new rules changes their camera framing unless explicitly gated.

Finally, collapsible symbol ribbons introduce transient disclosure state, auto-expansion/auto-collapse transitions, and an internal scroll container inside `#code-symbols`. If the auto-collapse rules feel either too eager or too sticky while clicking rapidly across lines on the Stage, navigating deep files could feel restless rather than calm.

## Rationale and Alternatives

### Scrape Monaco and the Outline view over CDP

The most tempting extension-free alternative is to keep `StageManager` free of any helper extension and extract richer semantics purely over Playwright/CDP—by probing renderer globals (`window.monaco`), briefly opening VS Code's Outline sidebar view to scrape its DOM rows, or reading `.monaco-breadcrumbs`. That approach avoids bundling an extension artifact, managing a loopback token, or touching `--extensions-dir`.

In practice, it fails on every hard requirement. VS Code's renderer deliberately isolates the Extension Host and does not expose `vscode.executeDocumentSymbolProvider` or a stable public `window.monaco` API to page scripts, so probing minified Electron/AMD internals breaks across routine point releases. Opening the Outline view visibly mutates the recorded workbench—violating clean camera footage and making mid-take queries during video recording impossible—while breadcrumbs expose only the cursor's single ancestor path with no sibling scopes, no line-range endpoints, and unreliable file paths. Because `cut-studio stage` already owns an isolated `--user-data-dir` and `--extensions-dir` per profile, installing a tiny, zero-UI, read-only Stage Observer uses VS Code's official stable API cleanly and stays invisible on camera across every language VS Code supports.

### Stream 30 Hz `code.jsonl` or keep static end-of-take `code.json`

Two simpler temporal models sit on either side of change-keyed keyframes: keeping static end-of-take `code.json` as today, or streaming `code.jsonl` at 30 Hz to mirror `bounds.jsonl`. Keeping static `code.json` adds zero schema complexity and works well for still snapshots, yet it remains fundamentally broken whenever a video take opens a file mid-take, switches tabs, or scrolls.

Streaming `code.jsonl` at 30 Hz offers a uniform conceptual model with `bounds.jsonl` and trivial frame alignment, but measuring Monaco DOM rows and querying observer endpoints thirty times per second competes directly with CDP screencasting for main-thread layout work and writes 900 near-identical copies of line text and nested symbol trees for a 30-second clip in which the editor changed three times. Change-keyed keyframes capture every genuine editor transition while collapsing unchanging takes back to today's compact `static` and `multi` formats.

### Specify `chat`, `terminal`, and `dom-text` enrichments upfront

Designing full schemas and target sub-grammars for Copilot Chat, xterm.js terminals, and structured web prose upfront would let Studio advertise all five surface types in one release. However, real recordings have not yet established which sub-targets authors actually reach for—such as whether terminal targets should address shell-integration command blocks or visual rows, or whether chat targets should address turns, markdown fences, or tool-call confirmation cards. Shipping `region` and `code` end-to-end inside an explicitly extensible `SurfaceCapability` union and per-timestamp `regionId` contract solves today's concrete failures while preventing speculative schema lock-in.

### Shrink Spotlights to text width or add a manual Punch-in zoom slider

Unifying Spotlights and Punch-ins around `minTextX..maxTextX` would eliminate the split between `code_lines_box` and `code_punch_box`, yet dimming everything to the right of a ragged function body inside a dark editor pane produces an awkward off-center dark box instead of a clean editorial highlight band. Conversely, leaving full-pane framing intact and adding a manual "Zoom %" slider on Punch-ins gives authors escape-hatch control while forcing them to adjust every single Code Punch-in manually just to overcome a broken `1.11×` default crop. Separating clean full-width Spotlight bands from tight text-span Code Punch-ins makes the default right immediately without foreclosing an optional framing override later.

### Do nothing

Leaving `cut-studio` as it stands keeps static single-file snapshots and web region demos working with zero extra code, but leaves real VS Code extension walkthroughs fundamentally brittle: nested methods remain invisible, mid-take file opens and scrolls silently desynchronize `code.json`, Code Punch-ins on `2×` Retina footage barely move the camera, and broken capture geometry is discovered only by eye after cutting a video.

## Prior Art

This design borrows from three established tool ecosystems. The Language Server Protocol (`textDocument/documentSymbol`) and VS Code's `vscode.executeDocumentSymbolProvider` establish the canonical hierarchical `DocumentSymbol` representation (`name`, `detail`, `kind`, `range`, `selectionRange`, `children`) across TypeScript, Rust, Python, Go, and dozens of other languages. Playwright Trace Viewer and Chrome DevTools Recorder show the value of pairing continuous lightweight frame and bounds timelines with discrete semantic snapshots and offline trace validation instead of reconstructing structure from pixels alone. Finally, VS Code's Outline view and JetBrains' Structure tool window establish the interaction model for deep symbol trees—following the active selection to expand only its enclosing ancestor chain while keeping distant sibling subtrees collapsed.

## Unresolved Questions

### Before Stage 2

**Symbol-tree deduplication in `TimelineCodeMap`.** On a take that scrolls ten times through the same unmodified 500-line file, repeating a 40-node `DocumentSymbol` tree inline inside every keyframe multiplies `code.json` size unnecessarily. Before Stage 2 implementation begins, we should decide whether `TimelineCodeMap` adds an optional top-level `symbolTables: BTreeMap<String, Vec<CodeSymbol>>` keyed by `(uri, documentVersion)` or keeps symbols inline per keyframe for v1 simplicity.

**Pre-`1.0` compatibility for `2×` Punch-in framing.** Relaxing the `fit / d` floor for all `2×` punch-ins and framing whole-line Code Punch-ins around `minTextX..maxTextX` changes rendered crops on existing `scale: 2` cuts (both code targets and narrow region targets previously capped at `1.11×`). We should decide whether to adopt the improved framing unconditionally as a pre-`1.0` bugfix, scope `fit / d` strictly to `is_code_punch`, or gate the new framing via an optional field on `PunchSpan` / `CutManifest` so older cuts render bit-for-bit identically.

**IPC `PROTOCOL_VERSION` bump versus additive negotiation.** Adding `observer`, `surfaces`, and `captureViewport` to `crates/cut-studio-cli/src/ipc.rs` and `src/capture/ipc-client.ts` can either bump `PROTOCOL_VERSION` from `1` to `2` for crisp mismatch errors or stay additive under `protocolVersion: 1` with explicit capability flags in `HelloMessage`.

### During Stage 2

**Stage Observer installation mechanism in `extensions_dir`.** `StageManager::open` can either invoke `bin/code --install-extension <temp.vsix>` for the embedded observer VSIX (guaranteeing native `extensions.json` compatibility across VS Code updates) or unpack the directory and register `extensions.json` directly (faster `stage open`, zero extra CLI spawn).

**AST parser packaging budget for standalone web/Monaco fallback.** The Capture SDK can either detect a consumer repository's installed `typescript` package dynamically alongside lightweight optional grammars, or bundle a curated WASM tree-sitter subset inside `cut-studio` / `cut-studio-cli` so non-TypeScript repositories get the same off-stage AST fidelity with zero external peers.

**`validate` CLI surface and exit policy.** We need to settle whether single-take validation lives on `cut-studio validate --take <pin>`, a dedicated `cut-studio takes verify` subcommand, or both, and how non-fatal measurement warnings interact with `cut-studio validate [cut]` exit codes in CI.

### Stage 3 dogfooding

**Keyframe cadence and scroll-coalescing thresholds.** Real VS Code recordings will test whether 5 Hz fingerprinting catches fast tab switches without capture jitter and whether `150 ms` or `250 ms` smooth-scroll coalescing yields the cleanest signal-to-noise ratio.

**Code Punch-in margins and `2×` zoom ceiling.** Real `2×` Retina TypeScript, Rust, and `.env` cuts will calibrate whether `4 * cw` left / `6 * cw` right padding, `8 * cw` gutter snapping, and a `1.85×` zoom ceiling (with `fit / d` pixel floor) read crisply across both narrow functions and dense multi-column code.

**Empirical measurement tolerances.** Running `verify.rs` across macOS, Linux, and Windows VS Code themes, zoom levels, and custom fonts will determine whether `0.002` line-height overlap tolerance and `0.005` surface-to-region containment tolerance hold without false positives, and which warnings should promote to hard commit errors.

**Inspector collapse rhythm and off-screen symbol presentation.** Dogfooding 30–50 symbol modules will test whether the `12`-symbol / `depth >= 2` auto-collapse threshold and auto-collapsing previously expanded branches feel calm during rapid Stage clicking, and whether completely off-screen sibling LSP symbols are clearer when hidden behind a toggle or shown muted in place.

## Future Possibilities

Once `region` and `code` are proven in production, the same `TakeSurfaces` capability registry, `regionId` spatial floor, Studio badge/popover UI, and `cut-studio validate` pipeline can absorb additional typed Surface Enrichments without altering the core floor. Natural candidates include Copilot Chat turns and tool-call cards (`chat`), xterm.js shell-integration command blocks (`terminal`), structured web prose (`dom-text`), and inline or side-by-side git diff hunks inside `code` surfaces.

Stable hierarchical symbols also open the door to semantic symbol targets (`symbol:SessionManager.validateToken`) that survive minor line shifts when a scene is re-recorded against an updated source file while keeping deterministic line-number fallback. Paired with optional LSP readiness barriers in `cut-studio stage`, CI recordings could wait cleanly for language-server symbol providers before frame zero.


