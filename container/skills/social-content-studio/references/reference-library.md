# Reference Library — teardowns, craft guides, and the "Never Do This" gallery

## 1. Reference video teardown (Gate 0, Showrunner)

Watch every reference video natively, full runtime with sound, before picking a format. Sampled frames miss timing, sync and sound design — the things that make a reference work. Save each
teardown as `refs/teardown-<name>.md` with this schema:

```markdown
# Teardown — <reference name>
- Source: <path or URL> · runtime <s> · aspect <9:16|4:5|1:1>
- Licence/IP: <ours | public reference only — never composited or imitated>
- Closest house format: <founder-hybrid | product-stunt | graphic-motion | constrained-character>

## Hook (0–1.5s, sound off)
- First image: <what moves, where in frame>
- Caption/text on screen: <verbatim or none>

## Beat sheet
| t (s) | Framing | Eyeline | Action | Cut type | Sound |
|---|---|---|---|---|---|

## Sound
- Music: <genre, tempo, where it swells/drops>
- VO/dialogue: <who, how much, real vs synthetic>
- SFX hits: <t and what>

## What to take / what not to copy
- Take: <technique, rhythm, framing idea>
- Do not copy: <their talent, voice, characters, music, logo, exact shots>
```

A teardown informs technique. It never licenses copying a person, voice, character, track or shot.

## 2. Brand context (attach at project creation)

A brand's own craft lives with that brand, not in this skill. Keep it under an approved brand-context root
(`/workspace/workgroup/brand/<brand>/`, or `/workspace/workgroup/artifacts`, `/workspace/workgroup/shared`,
`/workspace/wiki`), attach it with `init_project.py --brand-context <path>` (repeatable), and it is recorded in
`manifest.json` (`brand_context`) and `brief.md`. A path outside those roots, or a file or directory holding
anything that looks like a credential (`.env`, `.pem`, `.key`, `.db`, `.sqlite`, a name with `credential`,
`secret` or `token`), is refused: never attach secrets as brand context. An attached directory must contain no
symlinks at any depth and no credential-looking files; copy real files in rather than linking them. Typical files:

- **Style guide:** lighting, movement, finishing and the look the brand has already approved.
- **Product photography:** label straight-on, shape and cap, in the highest resolution available.
- **Scorecard:** the human approver's quality bar and past rulings, with dates.
- **Regulatory rules:** the category's audience, claims and platform restrictions.
- **Known failures:** what has already been tried and rejected, so nobody pays to rediscover it.

The Showrunner, Art Director and Producer/Editor read every brand-context file. The blind critic does not:
it judges the cut against the ask, the product references and the rubric.

## 3. "Never Do This" gallery

Each entry is a failure the team has already paid for. The Gate 4 critic KILLs on sight.

| # | Failure | What it looks like | Do instead |
|---|---|---|---|
| 1 | **Edge-sliced limbs and torsos** | A vertical crop slices a shoulder, hand or face at the frame edge; a cut lands on a wrist or knee. | Re-frame per the cut-off rules in `format-catalog.md` §1; regenerate the shot at the right framing. |
| 2 | **Literal exposition dialogue** | Characters announce the product, recite features or narrate what is on screen. | Show it; write one human line; let the caption carry sound-off meaning. |
| 3 | **Silent IP / voice knock-offs** | A look-alike celebrity, a sound-alike voice or a "generic" stand-in substituted after the real premise failed consent. | HALT at Gate 0: pitch three clean native concepts or get a 15–30s real founder clip. |
| 4 | **CSS blur / swipe / punch / static-PNG patches** | A whip blur, swipe wipe, digital punch-in or a frozen PNG pasted mid-line to hide a broken take. | Banned in `shotlist.json`; fix the take or re-time the cut. |
| 5 | **Reversed-clip padding** | A take played backwards to reach length: liquid flowing up, smoke sinking, hair un-blowing. | Generate a longer take or shorten the beat. |
| 6 | **Label melt** | Letters crawl, warp or re-spell as the product moves; logo redrawn by the model. | Real-plate label composite; cut frames where the model redraws the product. |
| 7 | **Faked motion on a still** | A post relight or push-in over a still sold as a video shot: reflections never move. | Light moves come from a real video take where reflections travel with the light. |
| 8 | **Blind 4fps critic inflation** | A reviewer grades sampled frames or a contact sheet, misses sync/timing defects and scores generously. | Gate 4 critic watches the `.mp4` natively, with sound, in a fresh context; binary SHIP/KILL. |
| 9 | **Talking-head mugshot chains** | Ten+ separately generated close-ups stitched into a "conversation": eyelines and faces drift every cut. | `constrained-character`: 1–3 continuous native takes max, or switch to `founder-hybrid`. |
| 10 | **Silent dropouts** | The music or VO vanishes for half a second between clips. | `preflight_cut.py` fails it; bridge with room tone, the bed, or a J/L-cut. |
| 11 | **Parabola cylinder label wedge / corner overhang** | A quadratic label curve drops below the steep left bottle horizon (`u -> 0`) painting a pale bottom-left triangle, or a shifted left mask juts `5–8px` past the glass silhouette as a dark lip. | Fit an exact cylinder-projection ellipse (`y0 + a*sqrt(1 - ((u-uc)/R)^2) + k*u`), clamp the left mask flush to the measured outer glass wall, and inspect 100% macro crops (`scripts/build_still_proof.py`). |
| 12 | **Burnt-orange metallic foil shift** | Subtracting dark substrate green from shadowed gold foil pushes metallic champagne-gold into neon orange/copper. | Key foil opacity strictly on linear-RGB chromaticity (`R - B`) and modulate a clean metallic champagne base by scene illumination (`stills-optical-pipeline.md` §3). |
| 13 | **Whole-word Telea inpainting on clear glass** | Running patch/Telea inpainting across upper-glass typography smears refracted backgrounds and leaves milky streaks. | Adjust foil hue in-place or replace individual corrupted glyphs with real studio-photo alpha masks over 1D vertical background interpolation. |
| 14 | **Uploading raw client print flats to external APIs** | Sending confidential `.ai`/`.pdf` print artwork to third-party image/video generators leaks source packaging files. | Condition external generators strictly on approved public studio photos in `refs/`; perform optical label lock locally (`stills-optical-pipeline.md` §1). |
