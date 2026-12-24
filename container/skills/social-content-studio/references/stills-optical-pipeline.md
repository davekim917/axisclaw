# Stills-First Commercial Pipeline — 4K Generation, SIFT+TPS Optical Lock & Blind Macro QC

Use this playbook to prove commercial packaging fidelity in still photography **before** spending on video
motion, or to run a standalone stills-only campaign (`init_project.py --workflow stills`) for PDP, OOH, and
paid social where exact typography, metallic foil, cap texture, and liquid/glass physics cannot drift.

---

## 1. Stills-First Proof Rule, Spend Gate & Confidentiality Gate

- **Prove packaging in stills first:** If a brand's bottle, label, cap, and refraction cannot clear blind 100%
  4K macro review in a locked still, do not escalate to paid diffusion video yet — motion amplifies every
  packaging defect.
- **Zero raw print-file uploads to generative APIs:** Never send raw client print artwork (`.ai`, `.pdf`,
  `.eps`, `.svg`, `.psd`, `.tif`, `.tiff`) or print-ready flat raster artwork PNGs/JPGs to external image or
  video models. Before calling `scripts/generate_still.py`, verify each product/scene reference photo (and any
  `.txt`/`.md` `--prompt-file`), capture its SHA-256 from the inspected bytes (e.g. `sha256sum` or `gate.py
  handoff-check --role verify`), and register it with `gate.py approve-still-inputs <project> --by "<approver>"
  --ref refs/<photo.png>=<sha256> [--prompt-file prompts/<p.txt>=<sha256>]` (which verifies the snapshotted file
  matches the inspected digest before recording). `scripts/generate_still.py` hard-refuses raw print-flat
  extensions, refuses any `--ref` or `--prompt-file` whose snapshotted SHA-256 is not in
  `manifest.approved_still_inputs`, rejects embedded artwork markup in prompts, and pins CLI egress strictly to
  `https://generativelanguage.googleapis.com`.
- **Hard spend gate:** Every paid still follows spend discipline — halt with an exact shot list and cost
  estimate, let the dispatcher settle it by the skill's spending line and record it with `gate.py approve-stills-spend`,
  and generate through `scripts/generate_still.py` (which verifies the live `manifest.json` spend approval and
  approved input digests under an exclusive project-root flock, reserves a per-model micro-USD cost in
  `stills/spend_log.jsonl` with `fsync`, releases only on definitive unbilled HTTP 4xx errors, and retains holds
  on ambiguous 5xx/network failures).
  - For standalone stills campaigns (`--workflow stills`), `gate.py set-origin` records the originating route
    once for `$0` or paid stills, and `gate.py approve-stills-spend` is accepted directly in state `pitch`
    (all origin writers refuse overwriting an already-recorded origin) without requiring a video script or animatic.
  - For video projects (`--workflow video`), `approve-stills-spend` runs in `script_approved`, `start-production`
    counts `max(stills_estimate, stills_ledger_exposure)` against the project cap, and paid shots carry
    `"paid_still": true` in `shotlist.json`.

---

## 2. Native 4K Scene Generation (`scripts/generate_still.py`)

- Register verified non-print-flat refs first, then generate photoreal packaging stills through the canonical
  project script (never ad-hoc scratch scripts):
  ```bash
  python3 <skill-dir>/scripts/gate.py approve-still-inputs <project> \
    --by "<approver>" --ref refs/product_cutout.png=<sha256> [--ref refs/scene_ref.jpg=<sha256>]
  python3 <skill-dir>/scripts/generate_still.py <project> \
    --out stills/raw/01_hero.jpg \
    --prompt "<shot brief: lighting, lens, camera angle, framing, environment>" \
    --ref refs/product_cutout.png [--ref refs/scene_ref.jpg] \
    --aspect-ratio 4:5 --size 4K
  ```
- **Default image generation:** Uses the supported default image model configured in `scripts/generate_still.py`
  (`MODEL_COST_MICRO_USD`), requesting native **`4K`** (`--size 4K`) via OneCLI (check printed `DIMS` on stdout
  to verify returned dimensions). Native 4K generation owns 3D scene physics that 2D compositing cannot easily
  fake — curved glass refraction, gravity-true liquid menisci, caustic shadows, ice/condensation, and
  shallow-DOF bokeh.
- **Do not rely on generative pixels alone** for legal micro-typography, exact foil hues, or brand wordmarks:
  native 4K generative stills still hallucinate fine micro-copy in cold-start testing. Always run deterministic
  optical lock next.
- **Serve and prop realism in the prompt:** tall glasses get loose cubed or cracked ice, a single
  vertical ice spear only when the SKU's serve profile or the ask calls for one and a serve reference image
  showing it is in `refs/` (the blind critic verifies against it; otherwise use cubed or cracked ice); props
  are matte, hand-placed and slightly irregular under one-sided directional light, never waxy artificial botanicals or uniform display-prop food.
  When a prompt or serve rule changes, regenerate; never carry forward a raw render made under the old rule.
- Support editorial still aspect ratios directly (`4:5`, `2:3`, `3:2`, `1:1`, `9:16`, `16:9` in `ASPECT_RATIOS`
  in `scripts/studio_lib.py`, plus `3:4`, `4:3`, `5:4` in `generate_still.py`).

---

## 3. Deterministic Optical Lock & Mechanical Preflight (`uv run <skill-dir>/scripts/optical_lock.py`)

After native 4K generation locks scene lighting and glass physics, transfer exact label typography, wordmarks,
and metallic foil deterministically from the real product photo in linear RGB using the self-contained
PEP 723 script:

```bash
uv run <skill-dir>/scripts/optical_lock.py <project> \
  --target stills/raw/01_hero.jpg \
  --ref refs/product_cutout.png \
  --label-box 0.25,0.44,0.75,0.88 \
  [--label-box 0.34,0.22,0.66,0.39] \
  [--patch-box 0.30,0.78,0.70,0.86] \
  --out stills/locked/01_hero_locked.jpg \
  --stats-out reviews/optical/01.json
```

How the canonical lock works (generalized across cylindrical, triangular, fluted, and embossed bottles):

1. **Universal SIFT + RANSAC + Thin-Plate Spline (TPS) non-rigid warp:**
   - Detects SIFT features inside `--ref-box` (defaulting to the cutout's alpha bounding box) against
     `--target` (or `--target-roi` in multi-bottle scenes), filters with Lowe ratio `0.75` and RANSAC
     homography, then fits a scale-normalized `H_inv + TPS` non-rigid residual evaluated on pixel-center-aligned
     grid coordinates matching `cv2.resize` exactly.
   - Measures **true held-out 5-fold CV TPS RMSE on the exact resized compositor map** (using stratified control-point
     selection so every active box retains held-out coverage when capped to 400 points, re-fitting `H` and TPS per
     training fold with zero validation leakage, failing closed if any fold fails or any active box lacks held-out
     samples, and sampling the resized pixel-center map at held-out points globally and per active box) in both
     reference pixels (`--max-rmse-px`, default `1.25 ref px`; `< 0.5 ref px` ideal) and target pixels
     (`--max-target-rmse-px`, default `3.0 target px`), total inliers (`--min-inliers`,
     default `24`), active-region inliers, and per-box minimum inlier & warped-pixel coverage. Failing any check
     hits the **geometry wall** and refuses the lock rather than shipping a bent, misaligned, or untouched patch.
2. **Auto-resolution mode (Full Label/Collar Lock vs. Surgical Micro-Copy Patching):**
   - Compares real reference label width against projected 4K target label width (`res_ratio = ref_label_w / target_label_w`).
   - When `res_ratio >= 0.70` (high-res cutout/studio photo): runs **Full Label/Collar Lock** across every
     `--label-box`.
   - When `res_ratio < 0.70` (low-res web/cutout source) and `--patch-box` micro-copy regions are passed:
     `--mode auto` switches automatically to **Surgical Micro-Copy Patching** so the native 4K AI render
     carries sharp paper grain and texture while only corrupted micro-copy lines are replaced from the real
     photo. (Without `--patch-box`, it warns and applies gentle edge-aware sharpening + paper tooth.)
3. **Per-channel morphological-closing linear-RGB illumination transfer & linear compositing:**
   - Converts both target and warped reference to linear RGB, applies per-channel morphological closing +
     Gaussian smoothing to isolate the smooth directional illumination envelope, preserves true scene white
     balance while bounding local chroma divergence, adds gradient-masked (`--grain-amp`) flat-paper tooth
     from the target (attenuated across dark ink edges), and blends in linear RGB with an inward smoothstep
     distance-transform feather clamped inside the eroded cutout silhouette.
4. **Fail-closed mechanical preflight (runs automatically, or standalone via `--preflight-only`):**
   - **Final highlight headroom:** Fails if `>= 2.0%` of pixels clip (`>= 252`) in the final relit+composited
     label region (or target label region under `--preflight-only`).
   - **Cutout alpha integrity:** Fails if interior alpha holes exceed `< 25%` overall (or `< 10%` inside the
     exact active lock/patch boxes being composited; empty lock overlap fails at `100%`; warns when dark glass
     outside paper labels has `>= 25%` cutout holes).
   - **Effective coverage & geometry wall:** Fails on `< 64 px` effective warped mask, `< --min-inliers`,
     insufficient active-region inliers, or held-out TPS CV RMSE exceeding ref or target limits.
   - **Seam chroma spike:** Fails if `>= 20 px` along the feathered composite seam exhibit sharp saturation +
     hue-shift halo spikes.
   - `--preflight-only` emits `STATUS PASS_PREFLIGHT_ONLY` (never full `PASS`) and lists skipped checks so
     partial preflight cannot satisfy a full optical-lock receipt check.
   - `--stats-out` writes no-clobber under `reviews/optical/` or `stills/` (refusing reserved gate filenames).
5. **Specialty edge cases & empirical 2D → 3D routing guidance:**
   - On extreme tilted cylindrical bottles where the label meets the far glass horizon (`u -> 0`), keep
     `--label-box` clamped strictly inside the silhouette and verify horizon corners at 100%.
   - **Never run Telea/patch inpainting across whole words on clear glass** — it smears refracted backgrounds.
   - Empirical routing guidance (note: the mechanical gate measures SIFT inliers and held-out TPS CV RMSE,
     not bottle yaw angle directly):

   | Shot / Packaging Geometry | Route | Why |
   |---|---|---|
   | Front-facing / `<= 15 deg` turn, flat or cylindrical paper/foil labels | `generate_still.py` + `optical_lock.py` | SIFT+TPS locks cleanly with linear-RGB relighting |
   | `> 15 deg` turn on faceted, triangular, or multi-face bottles (e.g. side-panel reveals) | **Blender Cycles 3D twin** (`scripts/render_3d_modal.py`, `blender-modal-pipeline.md`) | Single front-on ref has zero visible side-panel pixels; 2D TPS hits geometry wall |
   | Rim-lit dark/colored embossed glass emblems or sculpted bottle-shoulder crests | **Blender Cycles 3D twin** | Specular glass relief cannot be 2D-relit from a flat studio photo |
   | Structured transparent refraction through curved/fluted glass behind the bottle | **Blender Cycles 3D twin** | True ray-traced IOR refraction beats diffusion guesses |

---

## 4. Blind 100% Native 4K Macro Critic Gate & Clean Delivery

Every commercial still — and every Gate 2 hero packaging keyframe before paid video motion — must pass a
fresh-context blind macro inspection before reaching a client channel:

1. **Extract deterministic 100% native macro crops and a digest-bound proof sheet:**
   ```bash
   python3 <skill-dir>/scripts/build_still_proof.py <project> stills/locked/01_hero_locked.jpg \
     --round <N> --label <slug> \
     [--crop upper=<x>:<y>:<w>:<h> --crop lower=<x>:<y>:<w>:<h>]
   ```
   Macro crops are always extracted at **1:1 native pixel resolution** (never downscaled). The script commits
   one atomic, immutable bundle at `reviews/stills-r<N>/<label>-<sha8>-<spec8>/` containing each `<name>-100.jpg`
   crop, a stamped proof sheet `proof.jpg`, and a SHA-256 receipt `proof.json` (printing `RECEIPT` and
   `RECEIPT_SHA256`).
2. **Materialize a verified `0444` snapshot and run a fresh-context blind still critic:**
   Run `gate.py handoff-check <project> --role verify --expect-sha256 <rel>=<sha256>... --snapshot-dir <fresh-private-dir>`
   binding the candidate still, `proof.json`, `proof.jpg`, every `<name>-100.jpg` crop, and every `refs/`
   product photo. Hand the fresh-context critic ONLY `<snapshot-dir>` paths (zero author notes, zero live
   project reads, zero production history) and have it write `reviews/still-review-r<N>.json` and
   `reviews/still-review-r<N>.md`.
3. **Zero-compromise still SHIP checklist (any real failure = KILL):**
   - **Silhouette & label edges:** Corners dead flush with the glass/package silhouette; zero bottom-left
     wedge, zero top-left overhang, zero 1–2 px pale top-border hairline, zero neon/chartreuse seam halo.
   - **Label & micro-copy parity:** Character-by-character legal copy, distillery/address lines, ingredients,
     ABV/volume, divider rules, and uniform wordmark weight matching the real studio photo.
   - **Upper-glass, cap & foil parity:** Crisp screenprint typography and metallic foil hue across every
     character; accurate cap ridges, closures, embossing, and gravity-true liquid meniscus.
   - **Lighting & optics:** Clean highlight headroom (no blown white patches), realistic caustics, contact
     shadows, and authentic DOF bokeh.
   - **Serve & scenery:** Tall glasses hold loose cubed or cracked ice, with a single vertical spear only when
     the reference images show one; in prop or scenery setups, props are matte, hand-placed and slightly
     irregular under one-sided directional light, with zero waxy/plastic botanicals, uniform glossy
     display-prop food, or flat omnidirectional studio light on the scenery that reads as AI-staged.
4. **Record the verdict, then stage and deliver ONLY the clean finished still:**
   - Record the blind critic's verdict bound to the exact image and proof receipt digests (and optional full
     `PASS` optical stats receipt):
     ```bash
     python3 <skill-dir>/scripts/gate.py record-still-critic <project> \
       --verdict <ship|kill> --file stills/locked/01_hero_locked.jpg \
       --proof <RECEIPT>=<RECEIPT_SHA256> --review reviews/still-review-r<N>.json \
       [--optical-stats reviews/optical/01.json=<OPT_SHA256>] --by "<critic id>"
     ```
   - On `SHIP` (for `--workflow stills`), run:
     ```bash
     python3 <skill-dir>/scripts/gate.py prepare-send <project> --kind still \
       --file stills/locked/01_hero_locked.jpg --proof <RECEIPT>=<RECEIPT_SHA256>
     ```
   - `prepare-send --kind still` requires `--workflow stills`, a recorded `SHIP` from `record-still-critic`
     matching the exact image + proof digests, verified live proof bundle bytes, and an explicit originating
     route. It stages a read-only (`0444`) copy and prints one `SEND_FILE` line for the **clean still only**.
   - Keep internal proof sheets (`proof.jpg`) and macro crops (`*-100.jpg`) strictly for operator/critic QA —
     never send proof sheets or rough drafts into client-facing channels without explicit approval.
   - For Gate 4 video reviews that include hero packaging keyframes, attach the receipt via
     `critic_packet.py --still-proof <RECEIPT>=<RECEIPT_SHA256>`.
