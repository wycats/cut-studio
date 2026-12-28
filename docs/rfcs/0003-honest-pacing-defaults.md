---
title: "RFC 0003: Honest Pacing Defaults and Post-Recording Speed Adjustments"
category: RFCs
stage: recommended
---

# RFC 0003: Honest Pacing Defaults and Post-Recording Speed Adjustments

- **Status:** Accepted
- **Target repository:** `wycats/cut-studio`
- **Target entry points:** `cut-studio`, `cut-studio/node`, `cut-studio/capture`, `cut-studio/vscode`, CLI, Studio UI

## Summary

This RFC aligns speed adjustment with the rest of `cut-studio`'s "record once, shape the cut in Studio" model while keeping the viewer-facing honesty guarantee unconditional. Recorded `idle(reason)` windows become default `4×` compression in initial cuts, editors can add or adjust `4×` spans anywhere in a take without re-recording, and speeding over a `realtime(reason)` beat emits a structured `realtime-override` diagnostic in Studio and the CLI rather than failing validation. Every accelerated frame continues to carry a non-toggleable `4×` badge in rendered output, and teams that need hard evidence-gated pacing can opt in with `policy: { pacing: 'strict' }`.

```ts
// Before: forgetting idle() around a dull setup step forced a re-recording,
// while recording idle() still opened the initial cut at 1× everywhere.
validateCut(cut, takes);
// -> Error: Compress only uninterrupted eligible latency

// After: idle() seeds initial 4× spans; editors can add 4× anywhere in Studio;
// overlapping realtime('approval') succeeds with a structured warning.
const clip = initialClip(pin, take);
// -> clip.compression seeded from latencyWindows(take.events) at rate: 4

const composition = compose(cut, takes);
// -> composition.diagnostics includes:
//    { code: 'realtime-override', clipIndex: 0, take: pin,
//      span: { startMs: 14000, endMs: 16000 }, reasons: ['approval'], ... }
```

## Motivation

`cut-studio`'s core promise is that recording captures raw, immutable evidence once, and editorial shaping happens afterward in `cut.json` and Studio without re-running the scene. That boundary already works cleanly for click telemetry (`press` coordinates are recorded once; `clip.pressRings` toggles them in the cut), tracked UI bounds (`spotlights` and `punches` are authored in Studio), captions, opening cards, and still shot pacing (`clip.durationMs`).

Speed adjustment is the one place where that boundary breaks down today. In `src/core/composition.ts`, `validateCut()` throws `Compress only uninterrupted eligible latency` whenever a `clip.compression` span extends outside an uninterrupted `wait-start`/`wait-end` window, and `editableTrimLimits()` in `src/core/time.ts` clamps compression trim handles to the enclosing `latencyWindow`. Meanwhile, `initialClip()` in `src/core/clips.ts` ignores `latencyWindows(take.events)` on newly recorded takes (only the hardcoded `studio@example` sample starts with compression populated).

In practice, that combination produces three recurring snags:

First, if a scene author forgets to wrap a slow navigation step or build spinner in `idle()`, or notices in Studio that a dull three-second transition between two panes would read better at `4×`, Studio refuses to let them speed it up. Fixing a pacing judgment requires editing the scene script and re-recording the take, which pushes an editorial choice back into capture code.

Second, when a scene author *does* take the care to wrap a long wait in `idle()`, opening the recorded take in a new cut still plays the entire wait at `1×` until they manually click every `+ 4×` suggestion button in the timeline rail. Recording intent produces extra friction instead of a sensible starting cut.

Third, enforcing "do not mislead viewers about speed" as a recording-time validation error conflates two distinct concerns. Viewers know a segment is accelerated because the exported video visibly labels every accelerated frame with `4×` in the top gutter. Hard-blocking post-recording speed changes makes the authoring model harder to learn without improving that viewer-facing guarantee for ordinary product demos.

## Guide-Level Explanation

### Separating recorded intent from editorial pacing

This proposal draws a cleaner line between immutable take evidence and mutable cut decisions, and places the honest-demo invariant at the two layers where it actually operates.

**Output honesty is unconditional.** Whenever `renderOverlay()` draws a frame with `frame.rate > 1` outside an opening card, it draws the `4×` indicator in the top gutter. There is no field in `CutManifest` and no policy option to hide speed acceleration. Whether a `4×` span came from a recorded `idle()` window or was added later in Studio, viewers always see the exact playback rate.

**Recorded pacing markers express authorial defaults and intent.** Inside a scene's `run()` callback, `idle(reason)` and `realtime(reason)` still write `wait-start`/`wait-end` and `protect-start`/`protect-end` events to `events.jsonl`, with a clearer editorial meaning:

- `idle(reason)` marks system waiting that should default to `4×` compression. When a take is first added to a cut, `initialClip()` seeds `clip.compression` from `latencyWindows(take.events)`. If an editor later shortens or deletes one of those spans, the uncovered portion remains a one-click `+ 4×` suggestion in Studio's timeline rail.
- `realtime(reason)` marks a beat the scene author intended viewers to experience at `1×` (such as reading a confirmation dialog or clicking an approval gate). Under the default `'advisory'` pacing policy, speeding across a `realtime()` window is allowed, because the editor may legitimately be assembling a fast overview cut, but `compose()` emits a structured `realtime-override` diagnostic naming the overlapped `reasons`. Studio highlights the bar in amber and surfaces the warning in both the transport bar and the inspector; `cut-studio validate` and `cut-studio export` print the warning to `stderr`.

**Strict evidence-gating remains an explicit policy opt-in.** Some demos carry stronger governance requirements, such as regulated reviews or release-verification recordings where a team wants tooling to guarantee that no editor can accelerate anything outside uninterrupted waiting. Setting `policy: { pacing: 'strict' }` on a stage profile or scene restores the hard gate: `validateCut()` rejects any compression span outside `latencyWindows(take.events)`, `editableTrimLimits()` clamps compression handles to their enclosing latency window, and Studio disables ad-hoc `4×` creation.

### Walking through `deploy-preview`

Consider a `deploy-preview` web scene that navigates through a settings drawer for three seconds, triggers a twelve-second preview deployment wrapped in `idle('deploy')`, and then clicks an approval button wrapped in `realtime('approval')`:

```ts
import { web } from 'cut-studio/capture';
import { defineConfig } from 'cut-studio/node';

export default defineConfig({
  root: './.takes',
  defaultCut: 'release-tour',
  scenes: {
    'deploy-preview': web.scene({
      url: 'http://localhost:3000/projects/demo',
      async run({ button, click, text, idle, realtime }) {
        // 3s unmarked lead-in: navigate to the Deployments tab
        await click(button('Deployments'));
        await click(button('Create preview'));

        // 12s recorded wait: defaults to 4× in new cuts
        await idle('deploy').waitFor(text('Preview ready'), 'visible', {
          timeoutMs: 20_000,
        });

        // 2s meaningful beat: warns if accelerated later
        await realtime('approval').click(button('Approve rollout'));
      },
    }),
  },
});
```

1. **Initial cut starts paced.** After running `cut-studio record deploy-preview`, opening a fresh cut with that take calls `initialClip()`. The new clip already includes a `4×` compression interval covering the 12-second `idle('deploy')` window (reducing those 12 seconds of source footage to 3 seconds of output), while both the 3-second navigation lead-in and the 2-second `approval` beat play at `1×`.

2. **Speeding up the unmarked lead-in in Studio.** Watching the cut back in `cut-studio studio`, the editor decides the 3-second navigation into the Deployments tab drags. Without touching the scene script or re-recording, they move the playhead to the start of the take, click **4× Speed** in the tool palette, and trim the new bar to cover `0.0s -> 3.0s`. Validation passes with zero diagnostics, and every frame in `0.0s -> 3.0s` renders the non-toggleable `4×` badge.

3. **Trimming an idle span and accidentally overlapping `approval`.** Next, the editor deletes the final second of the `deploy` speedup so the deployment finishing feels unhurried; that uncovered second immediately reappears as a faint `+ 4×` suggestion chip on the timeline rail in case they want it back. If the editor then drags a `4×` handle past the end of `deploy` and into `realtime('approval')`, the drag succeeds rather than hitting an invisible wall, because pacing is `'advisory'` by default. As soon as the span touches the protected window, live trim feedback notes the overlap, the compression bar switches to amber warning styling, the transport bar displays the warning count, and the inspector displays a notice naming `'approval'`. Running `cut-studio validate` or `cut-studio export` prints the same warning to `stderr` so an accidental override is easy to catch in review or CI logs.

4. **Locking down a verification profile with `pacing: 'strict'`.** If the same organization maintains a separate compliance or verification profile where editors must never accelerate outside verified idle waits, they declare `pacing: 'strict'` on that profile (or directly on a scene):

```ts
stage: defineVscodeStage({
  profiles: {
    verified: {
      defaultPort: 9323,
      policy: {
        disclosure: { text: 'Verified release build' },
        pacing: 'strict',
      },
    },
  },
}),
```

Any take recorded under `verified` stores `"policy": { "disclosure": ..., "pacing": "strict" }` in `take.json`. In Studio, the ad-hoc **4× Speed** palette button is hidden for that clip, trim handles stop at the edges of `idle('deploy')` with the feedback `4× limited to eligible latency`, and `validateCut()` throws if a hand-edited `cut.json` attempts to compress outside `latencyWindows(take.events)`.

## Reference-Level Explanation

### Presentation policy schema and inheritance (`cut-studio`, `cut-studio/node`, `cut-studio/vscode`)

`PresentationPolicySchema` in `src/core/evidence.ts` gains an optional `pacing` field:

```ts
export const PacingPolicySchema = z.enum(['advisory', 'strict']);
export type PacingPolicy = z.infer<typeof PacingPolicySchema>;

export const PresentationPolicySchema = z.strictObject({
  disclosure: DisclosurePolicySchema.optional(),
  pacing: PacingPolicySchema.optional(),
});
```

When `take.policy?.pacing` is omitted (including on all existing Evidence v2 takes and translated legacy v1 takes), the effective pacing policy is `'advisory'`. Adding an optional field to `PresentationPolicySchema` preserves full backward compatibility with `schemaVersion: 2` take manifests.

For VS Code scenes targeting a configured stage profile, `PresentationPolicy` merges at the field level rather than treating `policy` as a monolithic override. A scene may supply a field left unset by its stage profile (for example, setting `policy: { pacing: 'strict' }` on a scene whose profile defines only `policy: { disclosure: ... }`), while attempting to specify a field already defined on the stage profile (`disclosure` or `pacing`) is rejected in `validateProjectConfig()` (`src/node/config.ts`) and at scene execution time (`src/vscode/scene.ts`) with an error naming the conflicting policy field.

```ts
export function mergePresentationPolicy(
  profilePolicy: PresentationPolicy | undefined,
  scenePolicy: PresentationPolicy | undefined,
  context: { sceneId: string; profile: string },
): PresentationPolicy | undefined;
```

### Protected windows and default clip seeding (`cut-studio`)

`src/core/time.ts` exports a canonical `protectedWindows()` helper alongside `latencyWindows()`:

```ts
export interface ProtectedWindow extends Interval {
  readonly reason: string;
}

export function protectedWindows(
  events: readonly EvidenceEvent[],
  takeDurationMs?: number,
): ProtectedWindow[];
```

`protectedWindows(events, takeDurationMs)` scans `events` chronologically with the following state machine:

1. On `{ kind: 'protect-start', at, reason }`: if a protected window is currently open at `startMs` with `currentReason`, emit `{ startMs, endMs: at, reason: currentReason }` when `at > startMs`. Then open a new window at `startMs = at` with `currentReason = reason`.
2. On `{ kind: 'protect-end', at }`: if a protected window is currently open at `startMs` with `currentReason`, emit `{ startMs, endMs: at, reason: currentReason }` when `at > startMs`, and clear the open state.
3. At the end of `events`: if a protected window remains open at `startMs` and `takeDurationMs !== undefined && takeDurationMs > startMs`, emit `{ startMs, endMs: takeDurationMs, reason: currentReason }`.

Closing an open window when a subsequent `protect-start` arrives handles both modern `realtime()` recordings (which pair every `protect-start` with `protect-end` in a `finally` block) and translated legacy v1 takes (which emit sequential `protect-start` transitions such as `approval` followed by `verification` before a single `protect-end`).

`initialClip(pin, take, title?)` in `src/core/clips.ts` seeds `compression` from `latencyWindows(take.events)`:

```ts
const defaultCompression = latencyWindows(take.events).map(({ startMs, endMs }) => ({
  startMs,
  endMs,
  rate: compressionRate,
}));
```

Because `sample/studio/example/events.jsonl` already records a `wait-start`/`wait-end` window at `900–2900ms`, seeding from `latencyWindows(take.events)` produces the exact same initial compression for `studio@example` without special-casing `pin === 'studio@example'` for compression. Real snapshots produced by `recordSnapshot()` write an empty `events.jsonl` and therefore start with `compression: []`.

### Validation, trim limits, and structured diagnostics (`cut-studio`)

`validateCut(cut, takes)` in `src/core/composition.ts` remains media-kind agnostic for `clip.compression`, keeping the core timeline algebra (`clipOutputTicks`, `sourceToOutput`, `outputToSource`, `stillDurationFloorMs`, `resizeStillClip`, `planFrames`, `ffmpegArgs`) uniform across both video takes and evented synthetic still takes such as `studio@example`.

| Pacing policy | Allowed `clip.compression` spans | `editableTrimLimits` for `'compression'` | Overlap with `protectedWindows` |
| --- | --- | --- | --- |
| `'advisory'` (default) | Any ordered, disjoint, positive span within `[0, maxMs]` | `[prev.endMs ?? 0, next.startMs ?? clipSourceDurationMs(clip, take)]` | Allowed; emits `realtime-override` diagnostic |
| `'strict'` | Must lie wholly within a single `latencyWindows(take.events)` interval | Clamped to the enclosing `latencyWindow` (throws if none) | Impossible (`latencyWindows` excludes protected spans) |

`CompositionDiagnostic` in `src/core/composition.ts` becomes a discriminated union on `code`:

```ts
export interface MixedBuildDiagnostic {
  readonly code: 'mixed-build';
  readonly scope: string;
  readonly message: string;
  readonly clipIndices: readonly number[];
}

export interface RealtimeOverrideDiagnostic {
  readonly code: 'realtime-override';
  readonly clipIndex: number;
  readonly take: string;
  readonly span: Interval;
  readonly reasons: readonly string[];
  readonly message: string;
}

export type CompositionDiagnostic =
  | MixedBuildDiagnostic
  | RealtimeOverrideDiagnostic;
```

`ResolvedClip` exposes both `pacing: PacingPolicy` and `protectedWindows: readonly ProtectedWindow[]` alongside `latencyWindows: readonly Interval[]`. During `compose(cut, takes)`, diagnostic collection inspects every `span` in `clip.compression` against `protectedWindows(take.events, maxMs)`. A compression span overlaps a protected window when `span.startMs < window.endMs && window.startMs < span.endMs` (consistent with `containsInterval`'s half-open `[startMs, endMs)` semantics). For each compression span with one or more overlapping protected windows, `compose()` emits one `RealtimeOverrideDiagnostic` whose `reasons` array lists the deduplicated `reason` strings in chronological order and whose `message` identifies the clip, source range, and overridden reasons (for example, `Clip 1 accelerates realtime beat "approval" (14.0s–16.0s)`).

### Output honesty invariant (`cut-studio`)

`renderOverlay()` in `src/core/overlay.ts` continues to draw the `${frame.rate}×` indicator whenever `!frame.chapter && frame.rate > 1`. No property on `ClipSchema`, `CutManifestSchema`, or `PresentationPolicySchema` suppresses this indicator.

### Studio UI controls and warning feedback (`Studio UI`)

Studio aligns speed editing with its existing caption and track interactions while guiding still-take authors toward `clip.durationMs`. `trackNames.compression` in `src/studio-ui/policy.ts` and the corresponding lane label in `src/studio-ui/index.html` update from `4× Latency` to `4× Speed`, reflecting that compression spans are no longer limited to recorded latency.

#### Creating and trimming `4×` spans

The tool palette adds a **4× Speed** button alongside **Caption**, backed by a new `store.compressionAtPlayhead()` helper (mirroring `store.captionAtPlayhead()`). Clicking it inserts a `4×` span starting at `Math.floor(sourceMs)` and extending up to `2000ms` (clamped by the next compression bar or `clipSourceDurationMs(clip, take)`), selects the new bar, and focuses it for trimming. The button is disabled when the playhead sits inside an existing compression bar or at the end of the take, and is hidden when `take.media.kind === 'still'` (so snapshot authors naturally reach for the **Still duration** input) or when `activeClip.pacing === 'strict'`.

Recorded latency suggestions continue to work alongside ad-hoc creation. `mountLanes()` renders one-click `+ 4×` `.eligible` buttons for every uncovered gap in `availableLatency(windows, clip.compression)` under both `'advisory'` and `'strict'` pacing, which also preserves the interactive `+ 4×` demonstration on `studio@example`.

In `src/studio-ui/views/rail/trim.ts`, `boundaryLabel()` reports `'4× limited to eligible latency'` only when `pacing === 'strict'`; under `'advisory'`, it reports `'Adjacent bar'`, `'Start of take'`, or `'End of take'`. While dragging a compression handle in `'advisory'` mode, if the proposed span overlaps any `protectedWindow`, live trim feedback displays the overlapped reasons (for example, `Overlaps realtime beat: approval`).

#### Surfacing `realtime-override` diagnostics

`derive()` in `src/studio-ui/state/derive.ts` reads `composition.diagnostics` directly instead of recomputing build mismatches inside `buildMismatchWarning()`. Each compression bar in `lanes.ts` whose span matches a `realtime-override` diagnostic receives `data-warning="realtime-override"` for amber styling and an updated accessible `title` and `aria-label`. The transport bar displays active diagnostic summaries (`mixed-build` and `realtime-override`), and the selection inspector shows an inline warning banner naming the overridden `reasons` whenever an affected compression bar is selected.

### CLI diagnostic reporting (`CLI`)

`cut-studio validate` and `cut-studio export` in `src/cli.ts` inspect `composition.diagnostics` after calling `compose(cut, takes)`. When `composition.diagnostics` is non-empty, both commands write one `Warning: <diagnostic.message>` line per diagnostic to `stderr` and still exit with status `0` for advisory diagnostics. When a take carries `policy.pacing === 'strict'` and a compression span falls outside `latencyWindows(take.events)`, `validateCut()` throws as before and both commands exit non-zero.

## Drawbacks

Moving from a hard validation error to an advisory diagnostic lowers the barrier to accidentally speeding up an important interactive beat. If an editor drags a `4×` bar too far in Studio and overlooks the amber bar styling, the transport notice, and the `stderr` warning during export, the exported video will play that beat at `4×` (though the `4×` badge in the top gutter still ensures viewers can tell the footage was accelerated).

Keeping `validateCut()` media-kind agnostic for `compression` means a hand-edited `cut.json` can technically attach a `4×` span to a static PNG snapshot, even though Studio hides the ad-hoc **4× Speed** button on still takes. The practical risk is small because Studio nudges still authors toward `Still duration`, and avoiding a media-kind rejection keeps the core timeline engine free of special-case branches for evented synthetic stills.

Seeding `compression` automatically in `initialClip()` changes the default behavior of newly created cuts for video takes that record `idle()` windows. Existing saved `cuts/*.json` files are unaffected because `openProject()` only invokes `initialClip()` when creating a new cut or adding a take from the media bin.

## Rationale and Alternatives

### Keep hard evidence-gating everywhere (status quo)

The strongest case for keeping the current `validateCut()` error everywhere is absolute prevention: no editor can ever accidentally accelerate an interactive beat, even momentarily, without modifying the scene script and re-recording. For high-assurance verification demos, that guarantee has real value.

As a universal default, however, hard evidence-gating works against `cut-studio`'s primary value proposition. Most product walkthroughs iterate on pacing in Studio after recording, just as they iterate on spotlights, punches, captions, and click rings. Forcing a full re-recording to trim three dull seconds of navigation turns pacing into the lone exception to non-destructive editing. Making `'strict'` an explicit `PresentationPolicy` opt-in preserves the hard guarantee where governance calls for it without taxing everyday authoring.

### Drop `idle()` and `realtime()` from the recording API

A more radical simplification would remove `idle()` and `realtime()` entirely, treat recorded video as raw footage, and leave all speed selection to manual work in Studio. That would shrink the capture API and remove `wait-start`/`wait-end` and `protect-start`/`protect-end` from the authoring mental model.

The cost is losing two capabilities that work best when captured at recording time. First, scene scripts already know where they are waiting on a build, deploy, or model response; recording `idle()` lets `initialClip()` produce a well-paced first cut automatically and keeps deleted waits one click away in Studio. Second, scene authors often hand recorded takes to someone else (or return to them weeks later) to assemble a cut; `realtime()` preserves the author's warning about beats that should not be rushed, and enables `'strict'` profiles when needed.

### Reject `compression` on all `kind: 'still'` takes in `validateCut()`

Because real snapshots (`recordSnapshot()`) depict motionless images, shortening a still clip normally belongs to `clip.durationMs` rather than `4×` compression. Rejecting `clip.compression` whenever `take.media.kind === 'still'` would enforce that distinction at the schema-validation boundary.

In `cut-studio`, however, the bundled `studio@example` sample is intentionally a lightweight `capture.svg` (`kind: 'still'`) paired with synthetic `events.jsonl` wait and protection events so `cut-studio studio`, automated tests, and browser playgrounds can demonstrate all four tracks without bundling a binary MP4. Keeping `validateCut()` media-kind agnostic preserves uniform timeline math across both media kinds and avoids carving out a sample-only exception, while hiding the ad-hoc **4× Speed** button on still takes keeps Studio's UI unambiguous for real snapshots.

### Allow arbitrary playback speeds (`1.5×`, `2×`, `4×`, `8×`) now

Allowing editors to pick arbitrary multipliers would give finer pacing control over moderately slow interactions where `4×` feels abrupt. We deliberately keep `rate: 4` fixed in this RFC so pacing semantics, defaults, and diagnostics land cleanly without expanding the clock algebra or Studio's per-bar inspector UI. Because `TICKS_PER_MS = 12` divides evenly by `2`, `3`, `4`, `6`, and `12`, discrete integer rates remain a clean, backward-compatible follow-up rather than something this RFC forecloses.

## Unresolved Questions

### Additional integer speed multipliers (`2×`, `3×`, `6×`)

Once editors can speed up unmarked navigation and typing transitions in Studio, `4×` may occasionally feel too brisk for short UI sequences where `2×` would read more naturally. Because `TICKS_PER_MS` is `12` (`400` ticks per 30 fps frame), `2×` (`6` ticks/ms) and `3×` (`4` ticks/ms) preserve exact integer tick arithmetic, whereas arbitrary floating-point multipliers such as `1.5×` would complicate frame planning and FFmpeg `select` expressions (`not(mod(n, rate))` assumes an integer stride). Whether `2×` earns its UI footprint in the inspector and `overlay.ts` badge is left for a dedicated follow-up after living with post-recording `4×` editing.

### Strict diagnostic checks in CI (`--strict` or `--fail-on-warning`)

Under `'advisory'` pacing, `cut-studio validate` and `cut-studio export` print `realtime-override` and `mixed-build` diagnostics to `stderr` while exiting `0`. Some repositories may want CI to fail on any diagnostic without locking takes to `policy: { pacing: 'strict' }` at recording time. Adding an opt-in CLI flag (such as `--fail-on-warnings`) is straightforward if teams ask for it, and does not block this proposal.

### Intentional acknowledgment of a `realtime-override` in `cut.json`

When an editor deliberately builds a fast recap cut that compresses a `realtime()` beat, the `realtime-override` warning will continue to appear in Studio and CLI output on every validation and export. Whether a compression interval should eventually support an explicit acknowledgment (or whether keeping the warning persistently visible is preferable so reviewers always notice overridden realtime beats) can be settled from real usage after shipping.
