# Engine Routing — pluggable generators, one capability contract

Engines change monthly; the routing logic does not. Each shot names its `engine` in `shotlist.json` so the
cut stays reproducible. **Prices and per-engine frame limits are not kept here**, because they go stale. Read
the brand context for engine notes, and check each provider's price page before any spend estimate for
`gate.py approve-stills-spend` or `gate.py start-production`.

**Credentials.** Every paid engine is reached through this group's own OneCLI grants. A failed call follows
the `onecli-gateway` skill's error codes (`credential_not_found` → `ncl secrets intake`;
`access_restricted` → `ncl secrets grant --name <vault-name>` and wait for the admin's approval;
`app_not_connected` → the bare `connect_url`; any other `403` → stop). Never route a call through another
agent because it already holds the grant. Delegating to another agent is only for a runtime capability this
one lacks (built-in image generation, native video+audio playback), over a wired private destination that
its message policy allows, with a path handoff only on a verified same-workgroup shared mount.

## 1. Stills (Gate 2)

| Need | Route | Notes |
|---|---|---|
| Concepts, storyboards, stylized keyframes, master-set exploration | **The provider's built-in image generation** (e.g. `agy`'s `generate_image`) | Zero marginal cost: allowed without a spend approval. The tool saves into its own runtime artifacts store and takes no output path. Save each keeper into `<project>/stills/` using the `save_generated_image` MCP tool (preserving the file's real extension, e.g. `.jpg`) — not shell `cp` from `~/.gemini/` — and point `still_path` at the saved file; the runtime store is not durable project storage. |
| Photoreal commercial stills, bottle relights, tilted liquid/glass scenes, landing frames for motion | **`gemini-nano-banana-3` requesting native 4K** via `scripts/generate_still.py` (`--size 4K`, strict `generativelanguage.googleapis.com` egress via OneCLI; supported Gemini fallbacks in CLI: `gemini-nano-banana-2.1`, `gemini-3.1-flash-image`, `gemini-3-pro-image`; non-Gemini fallbacks such as fal `nano-banana-pro` or `gpt-image` are outside `generate_still.py`) | **Paid: halt before the first call.** Send the exact shot list and cost estimate (sizing each call at least to `MODEL_COST_MICRO_USD` in `scripts/generate_still.py`, which acts as the per-call reservation floor) to the dispatcher, which settles it by the skill's spending line and records `gate.py approve-stills-spend` (allowed in `pitch` for `--workflow stills`, or `script_approved` for video; zero-cost standalone stills record their route once via `gate.py set-origin`) and registers inspected non-print-flat refs/prompts by `<rel>=<sha256>` via `gate.py approve-still-inputs`. `scripts/generate_still.py` verifies recorded spend approval and approved input digests under an exclusive project lock, reserves per-model micro-USD spend atomically, retains holds on ambiguous post-dispatch failures, and hard-refuses raw print-flat extensions (never pass print-ready raster flats either). Mark video shots `"paid_still": true`. Follow every hero still with `uv run <skill-dir>/scripts/optical_lock.py`, `scripts/build_still_proof.py`, verified-snapshot blind 100% macro QC, and `gate.py record-still-critic` ([`stills-optical-pipeline.md`](stills-optical-pipeline.md)). |
| Brand label, lettering, logo | **Never generated alone.** For stills (`<= 15 deg` turn), apply deterministic **SIFT+TPS linear-RGB optical lock** via `uv run <skill-dir>/scripts/optical_lock.py` strictly from the approved real studio product photo ([`stills-optical-pipeline.md`](stills-optical-pipeline.md)); for `> 15 deg` multi-face turns, rim-lit dark embossed glass, structured refraction, or 3D CGI motion, extract 8K PBR maps & transparent wordmark PNG from vector print flats (PDF/SVG/CAD OBJ) locally for Blender Cycles ([`blender-modal-pipeline.md`](blender-modal-pipeline.md)). Never upload raw client print files to external generative APIs. | Generated labels drift on micro-typography, foil hue, and edge seams every take; 2D optical lock fails closed at the geometry wall when a 3D twin is needed. |
| Photoreal 3D props, PBR surfaces, HDRIs | **CC0 Poly Haven** via `scripts/fetch_polyhaven.py` | Zero-cost CC0 photogrammetry GLTF models, 2K PBR stone/surfaces, and 4K photographed HDRIs confined inside `<project>/refs/polyhaven/`. |

## 2. Motion (Gate 3)

| Shot type | First choice | Fallback | Rule |
|---|---|---|---|
| Physical packaging commercials, fluid/liquid impacts, macro product craft, coherent multi-shot 3D environments | **3D CGI Product & Environmental World Route** (Blender Cycles + Mantaflow FLIP on serverless GPU/CPU compute + pure-vector CAD/print-flat packaging + CC0 Poly Haven photogrammetry/HDRIs — [`blender-modal-pipeline.md`](blender-modal-pipeline.md)) | **Reference-to-video** (with real product photo) or **Kling v3** i2v when no vector flat/CAD exists | First choice whenever exact label integrity, crisp liquid physics, or multi-shot 3D world coherence drives the spot. Bake FLIP on CPU, load `.bobj.gz` directly on GPU, keyframe `time_scale` for slow-mo (never time-stretch a short bake). |
| Human lifestyle & talking-head scenes (`founder-hybrid` B-roll / `constrained-character`) | **Diffusion video** (native A/V such as **Veo** / **Gemini Omni**, or **Kling v3** / **Seedance 2.0** i2v) | Real footage (commercial licence) | Reserve diffusion video for human lifestyle/talking-head scenes or non-packaging motion. For `constrained-character`, 1–3 continuous native A/V takes max, cleared voice only. |
| Locked-off light move, slow push (non-CAD photo plate) | **Kling v3** i2v | **Seedance 2.0** | Locked camera, moving light keeps printed art rigid longest; plan the real-plate composite. |
| Real-footage hybrid | Real clip (founder/talent/stock with commercial licence) + generated/3D B-roll | — | Real footage is `generated: false` and does not count against the cap. |
| Type, cut-outs, UI, charts | **HyperFrames / Remotion / FFmpeg** (deterministic) | — | Same input → same frames. |

**Real-plate / pure-vector integrity is mandatory for brand labels in motion.** On the 3D CGI route, UV-map
pure-vector 8K PBR maps extracted from manufacturer PDF/SVG flats onto exact CAD/OBJ geometry (zero OCR or
re-drawing). On diffusion takes, track the label (or bottle body) and composite the real label back; relight
luminance only from the plate's light profile. Pick the best take and cut around frames where a model redraws
the product (shorter bottle, melted label) — never ship them.

## 3. Audio (Gate 3)

- **ElevenLabs** for VO (cleared voice only — real founder clone with written consent, or a library voice),
  music (composition plan first; cut picture to its swells) and SFX.
- **Measure onsets, don't eyeball them.** Compute the music's onsets/beat grid and every SFX hit
  (e.g. an `ffmpeg`/`silencedetect` pass that follows the media-command rule in §4, or an onset detector),
  verifying **high-frequency (>3.5kHz) SFX transient onset** directly against the visual impact frame (not
  just broad audio RMS). If nobody listened to the final mix end to end, say so in the handoff.
- Final mix: about **-14 LUFS integrated**, true peak ≤ **-1.0 dBTP** (preflight hard limits:
  -16.5…-11.5 LUFS, ≤ -0.5 dBTP), no interior dropouts over 0.35s.

## 4. Assembly

**Every `ffmpeg`/`ffprobe` command you write yourself** (onset measurement, compositing, assembly) opens
only project files: put `-protocol_whitelist file -format_whitelist <list>` before every `-i`, where `<list>` is
`mov,mp4,m4a,3gp,3g2,mj2` for video, `wav,mp3,aac,flac,ogg,mov,mp4,m4a,3gp,3g2,mj2` for audio and
`image2,png_pipe,jpeg_pipe,webp_pipe` for images (the allowlists in `scripts/studio_lib.py`). Each input is a
project-relative path inside the project with no `..` and no symlink, passed as its own argument, never
in a shell string. Never use the concat demuxer (`-f concat`, and never `-safe 0`), a playlist (`.m3u8`,
ffconcat) or a URL as an input; join clips with the `concat` filter over whitelisted inputs. Use the shipped
helpers (`build_animatic.py`, `preflight_cut.py`, `extract_spot_frames.py`) wherever they cover the step.

**HyperFrames**, Remotion, or FFmpeg, H.264 + AAC, exact shotlist width × height × fps, ≤ 25 MB. When
finishing in HyperFrames, run `npx hyperframes check --json` to enforce 0 layout/contrast/audio errors, use
the official transparent vector wordmark PNG on end cards, keep both text and product brand labels inside
the canonical `SAFE_ZONES` vertical union safe window (`references/format-catalog.md` §1 / rendered safe-zone
sheet), and generate **$0.00 unlimited hook/copy variants** from
one rendered clip set. Then run `preflight_cut.py` until green. A red preflight is fixed in the cut, never
by editing `shotlist.json` to match a defect. Publishing the result is human-only: no agent uploads,
schedules or posts it.

## 5. Critic capability contract (provider-agnostic)

Gate 4 needs a reviewer that can, **in one fresh context with no production history**:

1. open an `.mp4` natively and perceive motion **and** audio (voice, music, sync) across the full runtime —
   not a frame sample or contact sheet. Native playback may sample motion coarsely (about 1fps), so the critic
   also runs `extract_spot_frames.py` for 5fps spot frames around high-risk moments (and `--source-cadence`
   around suspect liquid/physics impacts; rubric §1, Pass 2);
2. open still images (product refs, the cut's safe-zone sheet `reviews/safezone-<sha8>-<policy8>.jpg`, and
   any `--still-proof` 100% macro crops) and text files (packet, rubric);
3. write two files (`review-r<N>.json`, `review-r<N>.md`) to exact paths;
4. report its own runtime and model id.

The `agy` provider is one that fits: its `read_file` plays an `.mp4` with continuous audio and about 1fps
frames, and the dispatcher starts the critic as a
fresh subagent with `invoke_subagent`, `TypeName: "self"`, without forking the parent's conversation history. Any other runtime that meets all four points may replace it; one that
can only read sampled frames may not.
