# Shape the cut & export

Once you have a recorded take, open it in Cut Studio to shape captions, spotlights, punch-ins, and 4× wait compression directly in the browser, or try the exact same editor right now in the [Live Playground](/playground/).

![Full Cut Studio browser editor showing the 16:9 stage, timeline tracks for captions, spotlights, punch-ins, and 4x latency compression, and the canvas inspector](../../docs/media/studio-editor-overview.png)

## 1. Launch Studio

```sh
cut-studio studio
```

Studio serves your `.demo-takes/` project locally from the native `cut-studio` binary and loads the latest recorded take for each scene right away when `.demo-takes/cuts/launch.json` does not exist yet (writing the cut file on Save):

- **Direct stage editing:** Click any caption, opening-card title, or subtitle directly on the 16:9 stage to edit it in place, and toggle press rings, tint, inset, and boundary badges in the Canvas inspector.
- **4× speed & honest pacing:** Recorded `idle()` waits start compressed at `4×` in new cuts, and you can trim, delete, or add `4× Speed` spans anywhere on a video take. Every accelerated frame carries an unconditional `4×` corner badge, and compressing across a recorded `realtime()` beat raises an explicit warning in Studio and the CLI.
- **Tracked region & code spotlights:** Arm **Spotlight** or **Punch in**, click any recorded region or drag across Monaco lines, and hold `Shift` (or click **+ Target**) to highlight multiple targets at once.

![Cut Studio inspector showing multi-target spotlight chips for left and right code panes with line-range controls and timeline selection](../../docs/media/studio-inspector-edit.png)

## 2. Preview every beat before exporting

Because the browser stage and the built-in native exporter evaluate the exact same Rust `cut-studio-core` composition and `OverlayScene` layout engine, what you step through frame-by-frame in Studio is what renders to disk:

![Composed frame showing simultaneous spotlights across two side-by-side code panes with synchronized caption](../../docs/media/snapshot-multipane-spotlight.png)

## 3. Validate and export MP4 + WebVTT

If you have not saved a cut from Studio yet (for example, in a headless or agent workflow), initialize the cut file from your recorded takes first:

```sh
cut-studio cut init launch
cut-studio validate launch
cut-studio export launch --out ./launch.mp4
```

Cut Studio rasterizes every `OverlayScene` natively with `tiny-skia`, `parley`, and the embedded variable Geist font, composites it with your captured video or Retina PNG using SIMD Lanczos3 scaling, encodes a fast-start 30 fps H.264 MP4 (`VideoToolbox`, `Media Foundation`, or bundled `openh264`), and writes a synchronized `./launch.vtt` caption sidecar alongside the MP4.
