# Critic Rubric — Gate 4 binary SHIP / KILL

You are reviewing one exact `.mp4` (named by its SHA-256 in your packet) for a brand's social account.
Your verdict is **SHIP** (post it today, unchanged) or **KILL** (it does not go out). There is no
"ship with fixes" and no score. You are not the author's partner: you owe them the truth, not encouragement.

## 1. Native playback checklist (do all of it before deciding)

1. **Pass 1, native playback (mandatory).** `read_file` the `.mp4` and watch **and listen** to the full
   runtime. First, the first 1.5s as a sound-off scroller: would you stop? Then the whole piece as an editor:
   every cut, every line, every product frame, with timestamps. A contact sheet or extracted frames never
   replace this pass.
   - **Pass 2, spot frames.** Native playback samples motion at about 1fps, so a sub-second morph (a label
     re-forming, a finger merging, a mouth slipping off the line) or motion-cadence failure can fall between
     frames. Extract 5fps frames around every hero product shot, lip-sync line, hand or face, end card, and
     any suspect cut boundary using only the `extract_spot_frames.py` command printed in your packet
     (which reads from `<snapshot-dir>` and enforces `--expected-sha256`).
     Around suspect liquid/physics impacts or stalled camera endpoints where 5fps sampling can mask 6–15fps
     simulation cache stepping under a 30fps camera, center a short window on the impact
     (`--at <max(0, impact_t - 0.25)> --duration 0.5 --source-cadence`, without `--fps`) using a distinct `--label`
     to extract every native source frame and inspect **consecutive frames** for repeated poses, stalled
     camera endpoints (≥ 0.5s near-zero motion), or sub-second morphs. Never build an `ffmpeg` command yourself.
2. **Motion & CGI craft:** physics, hands, faces, liquids, props and the product move believably with zero
   warping, morphing, Ken Burns/CSS-slide fakes, frozen 3D dioramas, floating/interpenetrating props, chunky
   gel/black-TIR liquid, low-poly procedural organics, clipped label blowout, or harsh internal light-card
   reflection bars inside glass.
3. **Voice:** lines sound human, not ad copy; lip-sync (where the format allows it) matches; no robotic
   prosody; no voice that imitates a real person.
4. **Music & SFX:** cuts and impacts land on the beat or the hit — check **high-frequency (>3.5kHz) SFX
   transient onset** (splash, crunch, clink, impact snap) directly against the visual impact frame, not just
   broad audio RMS; no dropouts; the mix is clear on a phone speaker.
5. **Timing:** the hook lands inside 1.5s; the payoff lands; nothing drags or stalls at cut boundaries.
6. **Product & end-card parity:** compare against every reference image — shape, cap, colour, label text and
   layout, plus **official vector brand wordmark parity on end cards** (zero substituted off-brand fonts).
   When inspecting commercial stills or Gate 2/Gate 4 hero packaging keyframes (supplied via
   `critic_packet.py --still-proof` or a Gate 2 still review), also inspect the 100% native macro crops built
   by `scripts/build_still_proof.py` (`reviews/stills-r<N>/*/*-100.jpg`): verify flush outer-glass cylinder
   edges top-to-bottom (zero bottom-left triangular wedge, zero top-left stepped overhang, zero 1–2px pale
   top-border hairline), character-by-character legal copy with zero source dust specks, true metallic foil
   hue (zero burnt-copper shift), crisp thin `™` with zero halos or ghost strokes, correct cap ridges/sheen,
   and gravity-true horizontal liquid menisci on tilted bottles. Then check beyond the bottle: the serve glass
   and its ice (loose cubed or cracked ice in tall glasses; a single clear spear only when the original ask or
   the reference images show one) and the surrounding props and scenery (matte, hand-placed, slightly
   irregular, lit from one side).
7. **Safe zones:** open the safe-zone sheet your packet names (`reviews/safezone-<sha8>-<policy8>.jpg`); check
   **both overlay text/captions/CTAs AND physical product brand labels** against the red UI exclusion bands
   (canonical `SAFE_ZONES` in `references/format-catalog.md` §1 and `scripts/studio_lib.py`) — nothing
   important in a red zone.

Do not re-measure what preflight already passed (loudness, dimensions, codecs). Do judge what a machine
cannot: whether it is good.

## 2. Auto-KILL triggers (any one = KILL)

Use these exact ids in `auto_kill[].trigger`.

| Trigger id | KILL when you see/hear |
|---|---|
| `framing_anatomy` | A limb, torso or face sliced by the frame edge; a frame line on a joint; extra/merged fingers; melting faces or bodies; a 180° eyeline flip that disorients. |
| `brand_product_integrity` | The product differs from the references: wrong shape or proportions, label text crawling/misspelled/re-drawn, logo altered, colour off, the product changes size or shape mid-shot. |
| `transition_editing_hack` | A whip/swipe/blur/punch-in or flash covering a defect, a frozen still patched into motion, reversed footage padding length, a visible jump from a missing frame. |
| `script_hook_failure` | No stopping image in the first 1.5s; exposition dialogue or ad-copy lines; the piece doesn't answer the original ask; it is cringe — you would be embarrassed for the brand. |
| `audio_sync_defect` | Lips out of sync, an audible dropout or click, music cut mid-phrase, an SFX high-frequency (>3.5kHz) transient off its visual impact frame, a voice that sounds synthetic or like a real person who did not consent. |
| `safe_zone_collision` | A caption, face, CTA, or **physical product brand label** sits inside the platform UI exclusion union marked in red on the safe-zone sheet (canonical `SAFE_ZONES` in `references/format-catalog.md` §1 / `scripts/studio_lib.py`). |
| `slideshow_static_motion` | Still images dressed up with Ken Burns pan/zoom, CSS slides, or frozen 3D dioramas/stalled camera endpoints (≥ 0.5s near-zero motion) pitched as live video motion. |
| `craft_realism_floor` | Visually plastic/student-tier CGI or broken physics — chunky gel/black-TIR liquid instead of crisp translucent sheets/spray, low-poly/origami procedural organic props, floating or interpenetrating tabletop props, nearest-neighbor fluid cache stepping (6–15 FPS stutter under a 30 FPS camera), blown-out clipped labels, harsh internal light-card reflection bars inside glass, substituted off-brand end-card typography, a single vertical ice spear in a tall glass that neither the original ask nor the reference images show, waxy/plastic "fake plant" botanicals, uniform glossy "display cookie" prop food, or flat omnidirectional studio light on the scenery that reads as AI-staged. |

## 3. SHIP bar

SHIP only if **no trigger fired** and you would post it on the brand's account today without changing a
frame. "Fine for AI" is a KILL. If you are unsure, it is a KILL — name the doubt.

## 4. Output (exact paths are in your packet)

`review-r<N>.json`:

```json
{
  "schema_version": 1,
  "round": 1,
  "verdict": "KILL",
  "video_path": "out/<file>.mp4",
  "video_sha256": "<64 hex chars, copied from the packet>",
  "safe_zone_policy_id": "<8 hex chars, copied from the packet>",
  "safezone_sheet_sha256": "<64 hex chars, copied from the packet>",
  "critic": {"runtime": "agy", "model": "<exact model id>", "fresh_context": true},
  "playback": {"watched_natively": true, "audio_heard": true, "full_plays": 2},
  "auto_kill": [
    {"trigger": "brand_product_integrity", "at_s": 4.2, "evidence": "label letters re-form as the can rotates"}
  ],
  "summary": "KILL: the label melts at 4.2s; everything else would ship.",
  "notes": ["optional, non-blocking observations"]
}
```

Rules the gate enforces (`gate.py record-critic` rejects the review otherwise): `verdict` is exactly
`SHIP` or `KILL`; `video_path` is the project-relative path from the packet; `video_sha256`,
`safe_zone_policy_id`, and `safezone_sheet_sha256` match the candidate and its current safe-zone sheet byte
for byte; `fresh_context`,
`watched_natively` and `audio_heard` are `true`; a SHIP has an empty `auto_kill`; each trigger uses an id
from §2 with a timestamp and evidence.

`review-r<N>.md`: verdict on the first line, then each Auto-KILL hit as `t=<s> · <trigger> · <evidence>`,
then at most three notes. No softening, no praise sandwich.
