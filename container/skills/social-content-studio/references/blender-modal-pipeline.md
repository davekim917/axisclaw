# 3D CGI & Serverless Pipeline — Blender Cycles, Mantaflow FLIP & HyperFrames

First-choice production architecture for physical packaging commercials, fluid/liquid impacts, macro product
craft, and coherent multi-shot 3D environments. Every rule below prevents a defect that triggers
`craft_realism_floor`, `slideshow_static_motion`, `brand_product_integrity`, or `safe_zone_collision` at
Gate 4.

---

## 1. Runtime & Serverless Split Economics

- **Blender runtime:** Run the official standalone Linux x64 **Blender 5.3+** binary inside serverless
  containers. Avoid the PyPI `bpy` wheel for Mantaflow FLIP baking — native grid/particle memory handling
  crashes under fluid solves.
- **CPU bake / GPU render split:**
  1. **Bake on CPU-only multi-core workers** (e.g. 16 vCPU) onto fast local NVMe scratch storage — never bake
     Mantaflow caches directly across a network volume.
  2. Measure and export exact world-space alignment (`mesh_xform.json`, capturing the domain transform and
     coordinate offset so rendered meshes align 1:1 with bottle/prop geometry).
  3. Commit **only** pure `mesh/fluid_mesh_*.bobj.gz` (plus `mesh_xform.json`) to the shared volume.
  4. **Load `.bobj.gz` directly in GPU render workers** with Python stdlib `gzip + struct` into a plain mesh
     datablock per frame. Keep **zero `FLUID` modifier** in the render scene so Blender never renders the
     domain bounding cube and never wipes or invalidates shared volume caches.
  5. **Never set `hide_viewport = True` on Mantaflow Flow emitters** during baking — Blender silently skips
     viewport-hidden flow sources.
- **Bullet-time slow motion (true 30 FPS meshes):**
  - **Never** nearest-neighbor time-stretch a short fluid bake across slow-motion frames — that creates
    6–15 FPS fluid cache stepping/judder under a smooth 30 FPS camera (`craft_realism_floor` Auto-KILL).
  - Keyframe Mantaflow `domain_settings.time_scale` directly (e.g. `1.0` approach → `0.12–0.18` slow-mo
    impact window) so every output frame has a unique simulated 30 FPS mesh.
- **GPU scheduling, HTTPS transport & receipts:**
  - Request a multi-GPU fallback pool (`["L40S", "L4", "A10G"]`) so serverless chunks do not stall waiting
    on a single GPU SKU.
  - **Call Modal via stateless `@modal.fastapi_endpoint` HTTPS REST, never raw gRPC from inside containers:**
    the Python `modal` SDK's raw gRPC client stalls (`HTTP 415` / timeout) behind OneCLI's HTTPS proxy.
    Expose a thin authenticated HTTPS endpoint on Modal (`requires_proxy_auth=True`) and submit renders from
    any container via the zero-dependency project CLI:
    ```bash
    python3 <skill-dir>/scripts/render_3d_modal.py <project> \
      --endpoint https://<workspace>--<label>.modal.run \
      --mesh refs/product.obj.gz \
      --spec-file refs/render_spec.json \
      --out stills/twin_01.png \
      [--sleeve-tex 0:albedo=refs/label_albedo.png ...] \
      [--meta-out stills/twin_01.meta.json]
    ```
    It requires trusted runtime config `MODAL_BLENDER_ALLOWED_HOST` matching the exact deployed
    `<workspace>--<label>.modal.run` host before any upload, sends placeholder `Modal-Key` / `Modal-Secret`
    headers that OneCLI replaces at the HTTPS proxy boundary (pinned to that exact host, never wildcard
    `*.modal.run`), enforces the recorded stills spend approval and conservative `$0.15` upper-bound micro-USD
    exposure (blocking silent resubmits of unresolved ambiguous renders), validates the worker v1 spec contract
    (`meshFormat`: `obj`, `obj.gz`, or `glb` — never `.blend` or `.gltf`; `width`/`height` in `256..4096` and
    `<= 16,777,216` px; `samples` in `8..256`; `camera`, `lightingPreset`, `meshScale`, `transparentBackground`,
    `sleeves`, `materialOverrides`, PNG-only output), validates mesh and texture contents before reserving,
    verifies strict PNG chunk CRCs / terminal `IEND` / full `IDAT` + `ffmpeg` decode and pinned runtime
    telemetry, and reserves `--out` and `--meta-out` atomically under `project_lock`.
  - **Local/private print-flat rendering only:** render manufacturer PDF/SVG artwork and CAD/OBJ geometry
    strictly on local or private serverless Blender workers — never pass raw print flats to external AI APIs.
  - Record per-chunk `nvidia-smi` telemetry alongside frames-per-minute rate receipts so actual compute cost
    and throughput stay verifiable.

---

## 2. Pure-Vector Packaging (Zero Label Melt)

- Extract **8K PBR maps** (`albedo`, `metallic`, `roughness`, `alpha`) and the **transparent official brand
  wordmark PNG** directly from manufacturer vector print flats (PDF/SVG) paired with exact CAD/OBJ packaging
  geometry.
- **Zero OCR, zero font substitution, zero generative label re-drawing.** UV-map the vector-derived maps
  directly onto the physical bottle, can, or carton mesh so typography stays razor-sharp at macro distance
  and under rotation.

---

## 3. Photoreal Props & Environmental Worlds

- **Zero plastic/origami procedural hero props.** Never construct hero organic props (citrus slices, serrated
  botanical foliage, fruit, ice) or open-air city skylines out of crude procedural meshes or neon cylinders.
- **CC0 Poly Haven asset fetcher:** Source CC0 photogrammetry GLTF models, 2K PBR stone/surfaces, and 4K
  photographed HDRIs with the zero-dependency project fetcher:
  ```bash
  python3 <skill-dir>/scripts/fetch_polyhaven.py <project> --type <hdris|textures|models> --asset <id> [--res 2k|4k]
  ```
  It confines writes inside `<project>/refs/polyhaven/<type>/<asset>` (or a fresh `--out <rel_dir>`), validates
  all URLs, transfer completeness, and GLTF `include` dependencies, and publishes each complete asset bundle
  atomically without overwriting any existing directory or file.
- **Environmental worlds:** For outdoor or architectural scenes, combine 3D foreground hero sets with Cycles
  shadow-catcher surfaces and depth-matched photographed backplates/HDRIs instead of low-poly procedural
  backgrounds.

---

## 4. Beverage, Glass & Botanical Craft Checklist

Verify every item below before rendering a full chunk:

1. **No internal softbox reflection bars inside glass:** Set `visible_transmission = False` on front studio
   softboxes so cylindrical bottles never pick up twin internal white tube refractions.
2. **No clipped label blowout:** Set `visible_diffuse = False` on specular rim/gold sweepers, enforce a
   matte-satin label roughness floor (`Roughness >= 0.45`, `Coat = 0.0`), and light the front panel with a
   balanced front `LabelFill`. This eliminates left-edge white blowout while keeping label ink vibrant.
3. **Crystal liquid against dark studio backdrops (no black TIR muddiness):** Split the World shader via
   `Light Path -> Is Camera Ray` (dark studio backdrop for camera rays; bright studio wrap feeding refraction
   and glossy rays) and route shadow rays through a transparent BSDF on crystal water/liquid shaders so
   splashes render as crisp translucent sheets and spray rather than dark chunky gel.
4. **Botanical subsurface scattering:** Override Blender's default human-skin red `Subsurface Radius`
   `(1.0, 0.2, 0.1)` with green/citrus SSS radii on foliage and citrus props so backlit leaves do not glow
   pink or orange.
5. **Exact physical grounding & prop orientation:** Ground every tabletop prop with an exact world-space
   bounding-box `_rest_on_surface()` helper (`-0.5` to `-1.0 mm` wet-surface kiss, generous XY clearance from
   neighboring props — zero floating, zero interpenetration). Rest oblong fruits naturally on their horizontal
   axis rather than balancing vertically.
6. **Constant-momentum camera glide:** Drive camera interpolation with a blended constant-momentum curve
   (`0.65 * t + 0.35 * ease_in_out(t)`) to eliminate pre-cut camera dead-stops (`>= 0.5s` near-zero motion,
   which triggers `slideshow_static_motion`) and mid-shot acceleration whips.
7. **Condensation droplets:** Exclude droplets 100% from the upper screenprint typography window so brand
   copy stays unobstructed, and mesh every droplet as a `subdivisions >= 2` icosphere (never faceted
   low-poly octahedra).

---

## 5. Editorial Finishing & Zero-Cost Variants (HyperFrames)

- Assemble rendered 3D clips, sound design (verifying high-frequency `>3.5kHz` SFX transient onset against
  visual impact frames), and motion typography in **HyperFrames** (alongside Remotion/FFmpeg per
  `references/engine-routing.md` §4).
- Run `npx hyperframes check --json` before final export and require **0 layout, contrast, or audio errors**.
- Build end cards with the **official transparent vector brand wordmark PNG** extracted in §2 — never
  substitute a generic font.
- Enforce the canonical cross-platform vertical union safe window (`SAFE_ZONES` in `scripts/studio_lib.py` /
  `references/format-catalog.md` §1 and the rendered safe-zone sheet) for **both** overlay text/captions
  **and** physical product brand labels.
- Generate **$0.00 unlimited hook and copy variants** (opening hooks, captions, localized CTAs/end cards)
  from one rendered 3D clip set without paying to re-render CGI frames.
