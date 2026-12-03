# Format Catalog — the four house formats

Gate 0 picks exactly one format and records it in `manifest.json`. The numbers below are enforced by
`scripts/studio_lib.py` (`FORMAT_RULES`); if this table and the code ever disagree, the code wins and this
page is wrong. "Generated shots" counts every shot with `generated: true` (the default).

| Format | Max generated shots | Duration | Lip-sync | Use it when |
|---|---|---|---|---|
| `founder-hybrid` | 6 | 10–45s | no | A real founder, maker or bartender carries the voice (on camera or VO); generated shots are B-roll, product inserts or motion graphics around that real person. |
| `product-stunt` | 5 | 6–25s | no | One physical product moment (a drop, pour, splash, ice hit, or multi-shot 3D packaging world). Prefer the 3D CGI + HyperFrames route (`references/blender-modal-pipeline.md`) with pure-vector packaging flats; otherwise composite real plates. |
| `graphic-motion` | 12 | 8–35s | no | 100% deterministic motion: cut-outs, type, real product photography animated in Remotion/FFmpeg. No generated people, no generated label. |
| `constrained-character` | 3 | 6–30s | yes | A character piece only when 1–3 continuous native audio-video (or multi-shot) takes can carry it. Never a chain of 10+ talking-head mugshots stitched into a conversation. |

**Lip-sync rule (mechanical).** In every format except `constrained-character`, a generated shot may carry
`dialogue` only with `speaker: "VO"` (voice-over, no lips on screen). On-camera lines come from real footage
(`generated: false`). `preflight_cut.py` fails `shotlist.lip_sync` otherwise.

**Picking the format.** Start from what is real and licensable: a real founder clip → `founder-hybrid`; a real
product and a single physical idea → `product-stunt`; only brand assets and photography → `graphic-motion`;
a character only when the IP and voice are cleared (see Gate 0 in SKILL.md). If the honest answer is "none of
these fit", the premise fails Gate 0 — pitch three native alternatives instead of bending a format.

---

## 1. Framing and body cut-off

`framing` is one of `ecu`, `cu`, `mcu`, `ms`, `ws`, `insert`, `macro`, `graphic`.

- **Cut at the joints' midpoints, never on them.** Frame people mid-forearm, mid-thigh, mid-chest — never
  at the wrist, knee, elbow, waist or neck line. A frame edge on a joint reads as an amputation.
- **No edge-sliced bodies.** A torso, hand or face sliced by the left/right frame edge in a vertical frame
  is an Auto-KILL (`framing_anatomy`) unless it is a deliberate insert where the hand enters frame.
- **Headroom in 9:16:** eyes on the upper third line, below the top UI exclusion zone (270px of 1920). A `cu`
  may crop the top of the head; it never crops the chin.
- **Product framing:** label straight to lens on the hero shot, **both** overlay captions/CTAs **and**
  physical product brand labels fully inside the cross-platform vertical union safe area (`SAFE_ZONES`:
  clear of top 270px, bottom 460px caption/CTA/nav zone, right 160px like/share rail, and left 40px edge).
- **Hands and anatomy:** count fingers on every generated hand frame-by-frame in the shots that show them;
  extra/merged fingers, melting wrists or a second thumb are `framing_anatomy` KILLs.

## 2. 180° rule and eyeline continuity

`eyeline` is one of `camera-left`, `camera-right`, `direct`, `insert`, `graphic`, `na`.

- Pick the line in the master set (Gate 2) and keep every speaker on their side of it: if A looks
  `camera-right` in the master, A looks `camera-right` in every single and reverse.
  `preflight_cut.py` warns (`shotlist.eyeline`) when one speaker flips sides.
- Crossing the line needs an on-screen motivation (the camera visibly moves across it, or a neutral
  `direct`/`insert` shot sits between).
- Screen direction holds too: the product or a person exiting frame-right enters the next shot frame-left.
- One master set per scene. Every generated single is keyed from the same Gate 2 master still (same set,
  light direction, wardrobe, time of day) so the cut does not jump between worlds.

## 3. Transition grammar

Allowed `transition_in` values, each with a reason to exist:

| Transition | Motivation |
|---|---|
| `hard_cut` | The default. Cut on action, on a beat, or on a new idea. |
| `j_cut` | The next shot's sound starts before its picture — pulls the viewer forward. |
| `l_cut` | The current sound carries over the next picture — lets a line land. |
| `match_cut` | Shape, motion or eyeline matches across the cut (can drop → ice hit). |
| `dissolve` | Time passes. Rare in a sub-30s social cut; never to hide a defect. |

**Banned** (rejected loudly by `shotlist.transitions`, each with its fix): `css_whip`, `css_swipe`,
`css_punch`, `static_png_patch`, `reverse_pad`, `flash_cover`. They exist only to paper over a broken
take, a mismatched cut or a short clip. Fix the take, re-time the cut, or regenerate.

## 4. Script bar (Gate 1)

- **1.5-second sound-off hook.** With the sound off, the first 1.5s must make a scroller stop: a physical
  action, a surprising image, or a caption that poses a question. No logo card, no brand-name title, no
  slow fade in.
- **2–3 distinct hook angles** per brief (different first images, not three wordings of one idea).
- **Anti-exposition dialogue.** Nobody says what the viewer can see, recites product specs, or speaks in
  ad copy ("Introducing the all-new…"). Lines sound like a person; benefits are shown, not narrated.
  Read every line out loud; if it sounds like a press release, cut it.
- **One idea per cut.** If the beat sheet needs "and also", it is two videos.
- **Captions** carry the line for sound-off viewers, sit inside the safe area, and are written for reading
  speed (≤ ~7 words per caption beat).
- **Payoff in the last second**: the product, the name, the one line the viewer keeps. No end card longer
  than ~1s.
