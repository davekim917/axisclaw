---
name: social-content-studio
description: >-
  Gated commercial stills and short-form social video pipeline (Reels / TikTok / Shorts 9:16 plus editorial
  stills 4:5 / 2:3 / 3:2 / 1:1 / 16:9) for any brand. One entry agent runs four isolated fresh-context
  subagent roles: Showrunner, Art Director, Producer/Editor, and a blind Critic that returns a binary
  SHIP/KILL from native video+audio playback or 100% native 4K macro crops. Enforces four house formats,
  deterministic SIFT+TPS optical label lock, hard spend caps, banned editing hacks, safe zones, loudness,
  and an append-only approval state machine. Load BEFORE scripting, storyboarding, generating or reviewing
  any brand social video, commercial product still, or animatic.
---

# Social Content Studio: gated short-form video pipeline

The goal is brand social video a human would post unchanged. Each piece uses one of four house formats.
The script and animatic are approved before any paid motion. The cut keeps the real product intact,
passes a mechanical check, and goes to a blind critic that watches it natively and can only say **SHIP**
or **KILL**.

Every rule that can be checked is checked by a script in `scripts/` (Python 3 stdlib + `ffmpeg`/`ffprobe`,
plus PEP 723 `uv run` for `scripts/optical_lock.py`). The rules are defined once, in `scripts/studio_lib.py`. `<skill-dir>` below is the directory
this `SKILL.md` was loaded from. Call the scripts through that path so an updated skill takes effect at
the next container spawn.

**Paths.** Every file argument after `<project>` is project-relative (`out/cut-v1.mp4`, not an absolute
path), and so is every path the scripts store. The scripts refuse an absolute path, a `..` component or a
symlink anywhere on the way. Media is opened only as a plain local file in an allowed container format, so a
playlist or concat script renamed `.mp4` fails at probe time.

---

## 1. One entry agent, headless subagents (no new chat bots)

The pod is **four role prompts** in `agents/`, not four chat bots. Each runs as an isolated fresh-context
subagent with a strict scope, defined inputs and outputs, and explicit non-goals.

| Role prompt | Owns | Needs |
|---|---|---|
| [`agents/showrunner.md`](agents/showrunner.md) | Gate 0 (format, native reference watch-through, IP/voice/regulatory feasibility) and Gate 1 (hook angles, beat sheet) | native video reading for references |
| [`agents/art-director.md`](agents/art-director.md) | Gate 2: master set, 180° line, stills, animatic | built-in image generation; a paid image API only after a recorded stills spend approval |
| [`agents/producer-editor.md`](agents/producer-editor.md) | Gate 3: motion takes, real-label compositing, voice/music/SFX on measured onsets, assembly, green preflight | video, image and voice API grants; `ffmpeg` |
| [`agents/video-critic.md`](agents/video-critic.md) | Gate 4: blind SHIP/KILL from native playback with audio | native video + audio reading; a fresh context |

**Only the human approval gates (script, animatic, and spending at the line below), the spending notes and the
final cut reach the chat.** Everything else happens between subagents, inside the project directory.

### Primary path: start with an agent whose provider plays video natively

Use a provider whose file reader opens an `.mp4` natively with its audio and which has built-in image
generation, such as `agy`. That agent is the single entry and dispatcher. For each role it starts a
fresh subagent (on `agy`: `invoke_subagent` with `TypeName: "self"`, leaving history forking off, which is
the default). It passes the role prompt plus the project paths. Every reply comes back to the dispatcher,
never to the chat.

1. **Showrunner** → the dispatcher posts the hook angles in the thread and asks for script approval.
2. **Art Director** → works with zero-marginal-cost built-in image generation and the real product photos in
   `refs/`. If a shot needs a paid still (a photoreal plate, a bottle relight), the Art Director halts **before
   the call** and returns the exact shot list and cost estimate. The dispatcher settles the spend by the
   [spending line](#spending-line), records it with `gate.py approve-stills-spend` and lets the Art Director
   continue. The dispatcher then attaches the animatic for approval (Gate 2 step 5), and later settles the
   production spend the same way.
3. **Producer/Editor** → returns a cut that passes preflight. It spends only through the dispatcher group's
   own OneCLI grants, within the recorded production spend approval. A failed credentialed call follows
   [Credential failures](#credential-failures) below: the step stops until the credential is fixed through
   the vault.
4. **Video Critic** → a fresh blind subagent that receives only what `critic_packet.py` builds → SHIP/KILL.
5. The dispatcher records each human approval and the critic's verdict with `gate.py`, then attaches the
   final cut to the originating thread with `send_file`, using the explicit route and staged copy
   `gate.py prepare-send` prints (Gate 4 step 4).

### Credential failures

Follow the `onecli-gateway` skill's "When a Request Fails" exactly. The error code decides; a `401` alone
never does:

- `credential_not_found` → run `ncl secrets intake` so an owner or admin enters the key through the secure
  form. Never show the `secret_url`.
- `access_restricted` → run `ncl secrets grant --name <vault-name>`. It waits for an admin's approval and
  reaches this group at its next container start. Never show the `manage_url`. **Never delegate the step to a
  sibling that already holds the grant**: that bypasses the admin approval the grant exists for.
- `app_not_connected` → show the bare `connect_url` on its own line so the user can connect the app, then
  retry once they confirm.
- Any other `403` is a policy block. Respect it and stop; never retry or work around it.

Until the credential is fixed, the step is blocked: report it to the dispatcher and the human, and wait.

### Secondary path: start with a Claude or Codex agent

- Run Showrunner, Art Director and Producer/Editor as internal subagents: the Agent tool on Claude,
  `spawn_agent` on Codex. Use the same role prompts, with a fresh context each time.
- **Runtime capability delegation only.** A step that needs built-in image generation or native video+audio
  playback the entry agent lacks may go to another agent over a private NanoClaw agent-to-agent destination
  (`target_type="agent"`):
  `send_message({ to: "<local-name>", text: "<role prompt path + project path + exact ask>" })`. The receiving
  agent runs the role as a subagent and `send_message`s the result back. Never delegate to reach a credential
  or a secret another agent holds (see [Credential failures](#credential-failures)).
- **Both gates must authorize it.** The wired destination must exist, and any `agent_message_policy` on that
  pair holds the message for its approver; a held or denied send is not delivered. Wire the destination once on
  the host, in both directions so the receiver can reply. `ncl destinations add` is approval-gated and
  creates no chat bot. Group ids come from `ncl groups list`.
  ```bash
  ncl destinations add --agent-group-id <entry-group-id> --local-name <receiver-name> --target-type agent --target-id <receiver-group-id>
  ncl destinations add --agent-group-id <receiver-group-id> --local-name <entry-name> --target-type agent --target-id <entry-group-id>
  ```
- **Same workgroup, verified shared mount.** A path means the same files only to an agent in the **same
  workgroup** while `/workspace/workgroup` is a live shared mount; an agent in another workgroup sees a
  different tree at that path. Before any path-based handoff run
  `python3 <skill-dir>/scripts/gate.py handoff-check <project>` (and build a cross-agent critic packet with
  `critic_packet.py … --cross-agent`). Both fail closed for a `local_only` project or a missing mount. Then
  stop: keep the step in-session, or move the files with an explicitly authorized artifact transfer.
- **The receiver checks too.** A running container keeps the mounts it was spawned with, so the receiver may
  still be on an older memory-only mount even when the sender's check passes. Every handoff message names the
  receiver pre-check, and the receiver runs it before starting work:
  `python3 <skill-dir>/scripts/gate.py handoff-check <project> --role receiver --expect <file>...` (one
  `--expect` per project-relative file the step needs; `critic_packet.py --cross-agent` prints the critic's
  as `RECEIVER-CHECK`). It fails closed unless this container can open `manifest.json` and every expected
  file on the shared mount; on failure the receiver stops and reports back, and needs a fresh spawn or restart.
- **No silent chat fallback.** If no private destination is wired, do not post project paths, brand context
  or the verbatim ask into the chat to mention another agent. Stop and ask the human requester or the operator
  to authorize that specific delegated action and exactly what would be disclosed in the chat. Post only after
  that explicit authorization.

### Zero-self-certification rule

- No role clears its own work. The critic never sees production history, author notes or excuses. It sees
  only the packet `critic_packet.py` builds and a copy of `agents/video-critic.md`.
- The Producer/Editor **never silently rewrites approved dialogue** and never covers a defect with a banned
  transition. A line or beat that cannot be produced goes back to the human approver through the dispatcher.
- Human approvals (script, animatic, spending at the line) come from the requester or the operator
  in the originating thread. Record who approved and where with `--by` / `--ref`. An agent's "looks good" is
  not an approval.

### Spending line

Paid stills and paid production follow the line in your base instructions: \$100 a month or more, one-off runs
included, needs a person first, in the originating thread. `gate.py` holds a project to it: once stills and
production together reach \$100, it wants `--ref` with the https link to that person's message. A production approved
before a `reopen` still counts, because its money is spent. Raising a cap wants the link too when the new cap is \$100
or more, or above the last one a person set; a budget a person named only in the brief is theirs to raise as well.
Below it, unless your group's instructions keep more for a person, the dispatcher decides: record the spend with
`--by "<agent>, below the spending line"`, and post the shot list and the estimate as a note, not a question. Add
up what your other projects spend this month: the script sees only this one. The line goes by the estimate: a still can
cost a few cents more, so a month can end just above \$100. A price you can't find out still needs a person.

When the paid stills have used up their estimate, record a revised total with `gate.py approve-stills-spend`. That
works in `script_approved`, or `pitch` for a stills-only project. From `animatic_approved` or `production`, first
run `gate.py reopen <project> --to script_approved --by "<who>"`: it clears the animatic approval and both spend
approvals, so each of them has to be given again.

## 2. State machine (`manifest.json`)

```
pitch → script_approved → animatic_approved → production → critic_ship
  ↑            ↑                  ↑              ↓   ↑
  └────────────┴──── reopen ──────┴──────── critic_kill
```

`gate.py` is the only writer of state. Each transition is appended to `history` (`from`, `to`, `by`, `at`
UTC, `note`) and validated as a chain. Spend approvals and still reviews are not video-state transitions:
`approve-stills-spend` (in `script_approved`, or `pitch` for `--workflow stills`) and `start-production`
write `approvals.stills_spend` / `approvals.spend` and append to the `spend_approvals` log, so `history`
holds only state changes.

Approvals move forward only through their own command, each from exactly one state. `gate.py reopen <project>
--to <stage> --by "<who>"` moves back from `script_approved`, `animatic_approved`, `production` or `critic_kill`, and
clears every approval downstream of the stage it reopens to:

- `--to pitch`: **the script, dialogue or beat timing changes.** It revokes the script approval too, along with
  everything after it, and `estimated_spend_usd` drops to 0. The revised script needs a fresh human approval
  (`gate.py approve-script`, which also re-records the route) before Gate 2 can start again.
- `--to script_approved`: rework stills or the animatic under the same approved script. It revokes the animatic,
  stills spend and production spend approvals, and clears the shown animatic.
- `--to animatic_approved`: rework production under the same approved animatic. It revokes the production
  spend approval.
- `--to production` (after a KILL only): re-cut under the same approvals.
- `critic_ship` is terminal.

---

## 3. Gates

### Gate 0: format, references, feasibility (Showrunner)

1. Scaffold the project. `--brand-context` is repeatable: it attaches the brand's style guides, product
   photos, scorecards or regulatory rules, which are recorded in `manifest.json` and `brief.md`.
   ```bash
   python3 <skill-dir>/scripts/init_project.py --slug <brand-product-idea-yyyymm> \
     --brand "<Brand>" --product "<Product>" --format <founder-hybrid|product-stunt|graphic-motion|constrained-character> \
     [--workflow video|stills] [--brand-context <path>]... [--aspect-ratio 9:16] [--budget-usd-cap 100] [--root <dir> [--local-only]]
   ```
   - **Brand context** must sit strictly inside an approved root: `/workspace/workgroup/brand`,
     `/workspace/workgroup/artifacts`, `/workspace/workgroup/shared` or `/workspace/wiki`
     (`--approved-context-root <dir>` adds one; system, home and credential trees are refused). A file or
     directory that looks like a credential (`.env`, `.pem`, `.key`, `.db`, `.sqlite`, or a name with
     `credential`, `secret` or `token`) is refused.
   - **`--budget-usd-cap`** is an initial ceiling only. It never authorizes a paid call.
   - **Storage.** The default root is used only when `/workspace/workgroup` is a verified shared mount
     (`storage_mode: shared_workgroup`). Without the mount, writes there are container-local and lost when the
     container exits, so the scaffold fails loudly; use `--root /workspace/agent/content-studio --local-only`
     for durable per-agent storage. Any root outside `/workspace/workgroup` is `local_only`: no path-based
     handoff to another agent. A root in the workgroup memory tree (`/workspace/workgroup/memory`) is always
     refused, and a shared project must sit on the `/workspace/workgroup` or `/workspace/workgroup/artifacts`
     mount.

   Creates `/workspace/workgroup/artifacts/content-studio/<slug>/` (or `--root`). Inside it:
   - `refs/ stills/ audio/ animatic/ clips/ out/ reviews/`
   - `brief.md`
   - `manifest.json` in the `pitch` state
   - a starter `shotlist.json`

   It refuses an existing directory.
2. Paste the **original ask verbatim** between the `ORIGINAL-ASK` markers in `brief.md`. Only that block
   reaches the critic. Put real product photos in `refs/`.
3. Watch every reference video natively, full runtime with sound. Write a teardown for each per
   `references/reference-library.md` §1.
4. Pick the format from `references/format-catalog.md`.
5. **Anti-knockoff rule: HALT here if IP or voice consent kills the premise.** This applies when the idea
   needs, without written clearance, any of:
   - a real person's likeness or voice;
   - a character;
   - a song;
   - another brand's look.

   Stop and either pitch **3 legally clean native concepts** or ask for a **15–30s real founder clip**.
   Never silently substitute a look-alike cast, a sound-alike voice or a "generic" stand-in. Also clear the
   brand's category regulatory rules from its brand context.

### Gate 1: script & beat sheet (Showrunner → human approval)

- Write **2–3 distinct hook angles**, then one beat sheet in `shotlist.json`. Each shot is typed:
  `framing`, `eyeline`, `transition_in`, `action`, `engine`, `speaker`/`dialogue`/`caption`, `generated`.
- The bar: a 1.5s sound-off hook, zero exposition dialogue, one idea (`format-catalog.md` §4).
- On approval: `python3 <skill-dir>/scripts/gate.py approve-script <project> --by "<approver>" --ref <link> --destination <dest> --thread <thread> [--thread-key <key>]`.
  It refuses a shotlist that breaks any format rule, and records a digest of the approved beats.
- **The delivery route is recorded here, explicitly.** `--destination` is your destination name for the chat
  the ask came from; `--thread` is that thread's id as `search_threads` prints it, or its https permalink;
  `--thread-key` defaults to `studio-<slug>`. Every later `send_file` passes these as `to`,
  `continue_thread` and `thread_key`, because a reply from another agent carries no thread and the session's
  own thread can be empty. If you cannot establish the destination and thread, stop and ask the requester:
  never send by default routing.

### Gate 2: art direction, stills, animatic (Art Director → human approval)

1. Before any single, lock one **master set** still per scene and the **180° line** (who looks
   camera-left/right). See `format-catalog.md` §2.
2. Stills follow `references/engine-routing.md` §1 and `references/stills-optical-pipeline.md`. **Prove
   packaging in stills before paid video (or run standalone `--workflow stills` campaigns):** first verify every
   outbound reference image is a product/scene photo (never raw print files or print-ready raster artwork flats)
   and register its inspected SHA-256 via `gate.py approve-still-inputs <project> --by "<approver>" --ref
   refs/<photo.png>=<sha256> [--prompt-file prompts/<p.txt>=<sha256>]`, then request native 4K scenes strictly through
   `python3 <skill-dir>/scripts/generate_still.py` (which verifies recorded spend approval and approved input
   digests, reserves per-model micro-USD spend, and pins egress to the Gemini API), lock packaging typography and
   metallic foil locally via `uv run <skill-dir>/scripts/optical_lock.py` (SIFT+TPS warp, per-channel
   morphological-closing linear-RGB relighting + linear composite, auto full vs. surgical mode, and fail-closed
   per-region mechanical preflight), and extract 100% native macro crops via
   `python3 <skill-dir>/scripts/build_still_proof.py <project> stills/<shot>.jpg --round <N> --label <slug>`
   for a fresh-context blind still critic reading strictly from a verified `0444` snapshot (`gate.py handoff-check
   <project> --role verify --expect-sha256 <rel>=<sha256>... --snapshot-dir <dir>`). For standalone
   `--workflow stills` projects, record the originating route once via `gate.py set-origin <project> --by
   "<approver>" --destination <dest> --thread <thread>` (for \$0 or paid stills) or `gate.py approve-stills-spend`
   in `pitch`, record the blind still critic's verdict via `gate.py record-still-critic <project> --verdict
   <ship|kill> --file stills/<shot>.jpg --proof <RECEIPT>=<RECEIPT_SHA256> --review reviews/still-review-r<N>.json
   --by "<critic>"`, and on `SHIP` run `gate.py prepare-send <project> --kind still --file stills/<shot>.jpg
   --proof <RECEIPT>=<RECEIPT_SHA256>` to stage and deliver **only** the clean finished still (never rough drafts
   or proof sheets). Without a spend approval, use only zero-marginal-cost built-in image generation, the real
   product photos in `refs/`, or CC0 Poly Haven HDRIs/textures/models fetched via `scripts/fetch_polyhaven.py`.
   Built-in image generators save to their own runtime artifacts store, which is not project storage: save every
   keeper into `<project>/stills/` using the `save_generated_image` MCP tool (preserving the file's real
   extension, e.g. `.jpg`), not shell `cp` from `~/.gemini/`. The tool writes only under the two studio roots
   (and a real `/workspace/agent/artifacts`), so pass the project's canonical absolute path, never one through a
   symlink.
3. **Paid stills need a recorded spend before the first paid call.** The Art Director halts and returns the
   exact shots and cost estimate; the dispatcher settles them by the [spending line](#spending-line) and records: `gate.py approve-stills-spend <project> --estimated-spend-usd <n> --by "<approver>" [--ref <link>]
   [--budget-usd-cap <new cap>] [--destination <dest> --thread <thread>]`. `manifest.json` records who
   decided (a person's name only with that person's own message); `scripts/generate_still.py` refuses to run
   without it or if cumulative micro-USD spend would exceed the recorded cap. If a default-model paid still
   leaves an unresolved spend row (`reserved`, `ambiguous`, or unmeasured `committed`) in
   `stills/spend_log.jsonl`, further paid stills, `--dry-run`, Gate 3 `start-production`, and
   `reopen --to production` stay blocked until the in-flight command has exited and a human verifies the
   provider billing evidence and records the billed amount via `gate.py reconcile-still-spend <project>
   --reservation <id> --actual-spend-usd <n> --by "<approver>" --note "<billing evidence>" [--ref <link>]`
   (the ledger records the verified bill and retains `max(hold, recorded exposure, verified bill)` so spend is
   never lowered). Mark every video shot whose still
   came from a paid API `"paid_still": true`; `approve-animatic` and `preflight_cut.py` refuse those shots
   without the approval.
4. Set each shot's `still_path` (and a scratch `audio_path` or `music_bed`), then build and check the animatic:
   ```bash
   python3 <skill-dir>/scripts/build_animatic.py <project>
   python3 <skill-dir>/scripts/preflight_cut.py <project> animatic/animatic-v<N>.mp4 --animatic-mode
   ```
   The build is a clean preview: each still with its caption burned above the bottom UI zone, and nothing over
   the picture. `preflight_cut.py --animatic-mode` renders the safe-zone check as a separate contact sheet
   (`reviews/safezone-animatic-<sha8>-<policy8>.jpg`). `--safezones` (red dead zones on the video itself) and
   `--burn-labels` (shot id, framing, transition and duration at the top) are optional diagnostics; leave
   them off for the version a human approves. A grey slate for a shot with no still always carries that header.
   If no audio is supplied, the build stops. `--silent-scratch` makes a quiet room-tone and cue-beep track on
   purpose; preflight that animatic with `--animatic-mode --allow-quiet-animatic`.
5. **Ask for approval with the files attached.** Immediately before sending, run
   `gate.py prepare-send <project> --kind animatic --file animatic/animatic-v<N>.mp4 --expected-sha256 <sha>`
   with the SHA-256 the build printed. It refuses a file that no longer matches that hash, or one without a
   passing `--animatic-mode` preflight of those exact bytes under the active `SAFE_ZONES` policy. It sends that
   preflight's own safe-zone sheet (`reviews/safezone-animatic-<sha8>-<policy8>.jpg`), refusing a sheet that
   changed since preflight, uses a stale safe-zone policy, or belongs to another animatic. It stages read-only
   copies of both, records them as shown, and prints one `SEND_FILE`
   line per file. Make each
   `send_file` call with exactly those arguments (explicit `to`, `thread_key` and `continue_thread`, the staged
   `path`, `filename` and `text`). A container path alone is not reviewable: the human cannot open it.
   When you ask for the approval, say in plain words that this is a **\$0 still-frame timing preview**: it
   is there to check shot order, pacing, captions and how the cuts land on the audio beats, and real video
   motion is generated in Gate 3, after this approval. Say that the red shading on the separate safe-zone
   contact sheet marks where the Reels/TikTok UI covers the frame.
6. On approval: `gate.py approve-animatic <project> --animatic animatic/animatic-v<N>.mp4 --sha256 <sha> --by "<approver>"`.
   It refuses unless that file and SHA-256 are what prepare-send showed, and re-hashes both the file and its
   staged copy, so the approval freezes exactly the bytes the human saw. If the animatic changed, show it
   again.

### Gate 3: production & post (Producer/Editor)

1. Estimate spend from the providers' current prices, settle it by the [spending line](#spending-line), then run
   `gate.py start-production <project> --estimated-spend-usd <n> --by "<approver>"`. It refuses when the approved
   stills spend plus this estimate exceeds the cap, or while any unresolved default-model still-spend entry
   remains in `stills/spend_log.jsonl` (reconcile first with `gate.py reconcile-still-spend`; `reopen --to
   production` enforces the same check). For `--budget-usd-cap`, the spending line says when a raise needs a person.
2. Generate motion per `engine-routing.md`: prefer the **3D CGI + HyperFrames route**
   (`references/blender-modal-pipeline.md`: Blender Cycles + Mantaflow FLIP CPU-bake/GPU-render split,
   pure-vector CAD/print-flat packaging, CC0 Poly Haven assets via `scripts/fetch_polyhaven.py`,
   `npx hyperframes check --json` + \$0.00 hook/copy variants) for physical packaging commercials, liquid
   impacts, macro product craft, and 3D worlds; reserve diffusion video for human lifestyle/talking-head
   scenes. Composite real labels on diffusion takes, verify high-frequency (>3.5kHz) SFX transient onsets
   against visual impacts, keep both overlay text and product brand labels clear of the canonical `SAFE_ZONES`
   exclusion window (`references/format-catalog.md` §1 / rendered safe-zone sheet), and assemble at the exact
   shotlist size and fps.
   **Every `ffmpeg`/`ffprobe` command you write yourself** (onset measurement, compositing, assembly) opens
   only project files: put `-protocol_whitelist file -format_whitelist <list>` before every `-i`, where `<list>` is
   `mov,mp4,m4a,3gp,3g2,mj2` for video, `wav,mp3,aac,flac,ogg,mov,mp4,m4a,3gp,3g2,mj2` for audio and
   `image2,png_pipe,jpeg_pipe,webp_pipe` for images (the allowlists in `scripts/studio_lib.py`). Each input is a
   project-relative path inside the project with no `..` and no symlink, passed as its own argument, never
   in a shell string. Never use the concat demuxer (`-f concat`, and never `-safe 0`), a playlist (`.m3u8`,
   ffconcat) or a URL as an input; join clips with the `concat` filter over whitelisted inputs. Use the shipped
   helpers (`build_animatic.py`, `preflight_cut.py`, `extract_spot_frames.py`) wherever they cover the step.
3. Run the mechanical gate until it passes:
   ```bash
   python3 <skill-dir>/scripts/preflight_cut.py <project> out/<cut>.mp4
   ```
   It checks:
   - **Gates:** script and animatic approvals recorded, state `production`; paid stills covered by a stills
     spend approval.
   - **Shotlist:** the approved beats unchanged since `approve-script` (shot order, durations, framing, eyelines,
     transitions, actions, speakers, dialogue, captions, `generated`, frame size and fps), schema, format cap, duration range, banned transitions, lip-sync rule. A 180° flip warns.
   - **File:** H.264 + AAC, exact dimensions, duration within ±1.0s of the shotlist, ≤ 25 MB.
   - **Audio:** -16.5 to -11.5 LUFS, true peak ≤ -0.5 dBTP, no interior silence over 0.35s (except
     `silence_ok` shots), and no head or tail dead air over 1.0s.
   - **Video:** no freeze of 1.8s or more (except `graphic` and `freeze_ok` shots).

   It writes `reviews/preflight-<sha8>-<policy8>.json` and the safe-zone sheet
   `reviews/safezone-<sha8>-<policy8>.jpg`, both keyed by the cut's digest and the active `SAFE_ZONES` policy
   (`--animatic-mode`: `preflight-animatic-<sha8>-<policy8>.json`, `safezone-animatic-<sha8>-<policy8>.jpg`),
   so checking another file or tightening safe zones never reuses stale evidence.
4. Fix the cut, not the shotlist. If the approved script, dialogue or beat timing itself must change, stop and
   have the dispatcher run `gate.py reopen <project> --to pitch --by "<who>"`, which works from `production` with no
   critic verdict yet; the revised script then needs a fresh `approve-script`. Stills or animatic rework under
   the same script reopens `--to script_approved`, and production rework under the same animatic
   `--to animatic_approved`.

### Gate 4: blind critic (dispatcher)

1. Build the packet. It refuses unless a production PASS preflight exists for the file's exact SHA-256
   under the active `SAFE_ZONES` policy, with its safe-zone sheet:
   `python3 <skill-dir>/scripts/critic_packet.py <project> out/<cut>.mp4 --round <N> [--still-proof reviews/stills-r<M>/<bundle>/proof.json=<sha256>]`
   It prints `VERIFY-CHECK` (in-session) and, with `--cross-agent`, `RECEIVER-CHECK` (requiring a verified
   shared workgroup mount), both binding `--expect-sha256` digests for the packet and every review input.
2. Materialize a verified read-only (`0444`) handoff snapshot before launching the critic — run the printed
   `VERIFY-CHECK --snapshot-dir <fresh-private-dir>` (in-session) or have the receiving container run
   `RECEIVER-CHECK --snapshot-dir <fresh-private-dir>` (cross-agent) — then start a fresh, history-free
   subagent on a native video+audio provider pointing strictly at `<snapshot-dir>`:
   - `<snapshot-dir>/reviews/critic-role-r<N>.md` (copy of `agents/video-critic.md`);
   - `<snapshot-dir>/reviews/critic-packet-r<N>.md` (the verified packet).

   The critic reads all inputs (video, rubric, safe-zone sheet, product refs, and §3b macro proofs) from
   `<snapshot-dir>/<rel>`, watches and listens to `<snapshot-dir>/out/<cut>.mp4` natively end to end, extracts
   spot frames via `extract_spot_frames.py ... --snapshot-dir <snapshot-dir> --expected-sha256 <sha>` (5fps
   checks plus `--at <max(0, impact_t - 0.25)> --duration 0.5 --source-cadence` around suspect liquid/physics
   impacts), and writes only `reviews/review-r<N>.json`, `reviews/review-r<N>.md`, and `reviews/spot-r<N>/`
   to the project.
3. Record the verdict with the quoted command the packet prints (§7), e.g.
   `gate.py record-critic <project> --verdict <ship|kill> --video out/<cut>.mp4 --review reviews/review-r<N>.json --by "<critic id>"`.
   It refuses a review bound to another SHA-256, another `safe_zone_policy_id` or `safezone_sheet_sha256`, a
   mismatched verdict, or one that did not watch natively.
4. On KILL: `gate.py reopen <project> --to production|animatic_approved|script_approved|pitch --by …`, choosing
   the earliest stage the fix touches (`pitch` when the script, dialogue or timing changes). Fix everything in
   one batched pass, then produce a new candidate for a new round. **On SHIP, deliver the exact
   file:** immediately before sending, run `gate.py prepare-send <project> --kind ship --file out/<cut>.mp4`
   (the packet prints it quoted). It refuses a cut whose bytes no longer match the reviewed SHA-256 or a
   missing route, stages a read-only copy, and prints the `SEND_FILE` arguments. Call `send_file` with exactly
   those: explicit `to`, `thread_key` and `continue_thread` for the originating thread, the staged `path`, and
   `text` carrying the SHA-256. Never send without an explicit route and never send only a container path.

**Release boundary: publishing is human-only.** SHIP means the cut meets the bar. It does not authorize
posting. No agent or subagent ever uploads, schedules or posts to any external social platform; a human
does that with the delivered file.

---

## 4. Skill map

- **[agents/](agents/)**: the four role prompts, each spawnable as an isolated fresh-context subagent on any provider.
- **[references/format-catalog.md](references/format-catalog.md)**: the four formats (mirrors `FORMAT_RULES`), framing and cut-off rules, the 180° rule, transition grammar and the banned list, the script and hook bar.
- **[references/engine-routing.md](references/engine-routing.md)**: still, 3D CGI, diffusion motion, audio and HyperFrames/Remotion/FFmpeg assembly routing, onset measurement, and the critic's capability contract.
- **[references/blender-modal-pipeline.md](references/blender-modal-pipeline.md)**: Blender Cycles + Mantaflow FLIP serverless CPU-bake/GPU-render split, bullet-time `time_scale`, pure-vector 8K PBR packaging, CC0 Poly Haven props/HDRIs, glass/liquid/grounding checklist, and HyperFrames editorial finishing.
- **[references/stills-optical-pipeline.md](references/stills-optical-pipeline.md)**: stills-first and standalone `--workflow stills` commercial pipeline, zero raw print-file confidentiality gate, `scripts/generate_still.py` native 4K generation, `uv run <skill-dir>/scripts/optical_lock.py` SIFT+TPS linear-RGB lock & mechanical preflight, 2D→3D routing wall, and blind 100% 4K macro still QC + clean delivery.
- **[references/reference-library.md](references/reference-library.md)**: the reference teardown schema, how to use brand context, and the "Never Do This" gallery.
- **[references/critic-rubric.md](references/critic-rubric.md)**: the binary SHIP/KILL rubric, 8 Auto-KILL triggers, the native playback checklist, and the review output schema.
- **`scripts/studio_lib.py`**: every rule constant, the state machine, shared HTTP/proof/spend-ledger primitives, and the validators.
- **`scripts/init_project.py`** · **`scripts/gate.py`** · **`scripts/generate_still.py`** · **`scripts/optical_lock.py`** · **`scripts/render_3d_modal.py`** · **`scripts/build_still_proof.py`** · **`scripts/build_animatic.py`** · **`scripts/preflight_cut.py`** · **`scripts/critic_packet.py`** · **`scripts/extract_spot_frames.py`** · **`scripts/fetch_polyhaven.py`**: the gates, spend-guarded 4K stills generator, SIFT+TPS optical lock, authenticated Modal 3D twin renderer, 100% macro proof builder, and CC0 asset fetcher above.
- **`scripts/test_studio.py`**: `python3 -m unittest discover -s <skill-dir>/scripts -p 'test_*.py' -v` (needs `ffmpeg`).

Media never lives in git; projects live under `/workspace/workgroup/artifacts/content-studio/` on a verified
shared mount, or under `/workspace/agent/content-studio/` as `local_only`.
