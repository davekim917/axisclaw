---
name: design-artifact-loop
description: |
  Produce non-slop, chat-delivered UI design artifacts. Use when asked to design or
  mock up an app, site, dashboard, landing page, settings screen, pricing page, or any
  single-screen UI to be delivered in chat (not built+deployed as a real web project —
  that is a different task). Commits a concrete design system BEFORE markup, then
  render-grounded-iterates against a deterministic linter + an independent visual critic.
  When the person asks for Juice by name and the juice MCP tools are available, the design
  starts from one Juice generation instead, and the loop verifies and fixes that page
  without restyling it.
  Triggers: "design a", "mock up a", "make me a UI", "design a dashboard/landing/page".
---

# design-artifact-loop

Slop is the absence of a *committed* design system — the model falls back to the
statistical average of web UIs (generic gradient hero, three equal cards, default
indigo, AI-tell fonts). The fix is **author-then-conform**: commit a concrete, fully
specified design system first, then conform to it exactly, and verify the *rendered
pixels* with an independent critic — not your own self-assessment.

This skill is for **single-file, chat-delivered design artifacts**. For building and
deploying a real web app, that is a separate workflow.

## Juice, only on request (when the `juice` MCP tools are available)

Use Juice only when the person asks for it by name ("use Juice", "a Juice design").
Otherwise skip this section and run the loop below from step 1. When they do ask, the
first step for a **new** design is one Juice generation, and the page it returns **is**
the design. Skip steps 1–2: you don't author a system or markup, you verify and
fix. To revise a Juice page you already delivered, copy it into a new `<id>` and review
it the same way; don't call Juice again.

1. **Brief.** One `create_generation`, no `count`. The prompt is the person's request in
   their own words plus only the facts they gave (names, prices, dates, any look they
   asked for). Add no style, palette, sections or imagery of your own.
2. **Fetch.** `wait_for_generation` until `status` is `completed` (call again while it
   is pending), then `get_generation_download_url` and download the HTML to
   `<loop-root>/<id>/artifact.html` by the fetch rule in step 3. Never retype it. A failed
   download is a Juice failure (below), never an artifact.
3. **Make it reviewable without changing how it looks.** Keep its scripts. By script,
   inline what it loads from other hosts (Google Fonts excepted) as `data:` URIs: images,
   and each `<script src>` as `data:text/javascript;base64,…` with its other attributes
   kept, so `defer`, `async` and `type="module"` still run when they did. The render
   can't reach other hosts, and delivery is one file. **Fetch rule:** `curl -q -fsS --proto
   =https` (`-q` first, so no `.curlrc` can turn redirects back on) and no `-L`; on a 3xx, follow `%{redirect_url}` yourself only when it is
   `https` on the same hostname as the URL you asked for, and refuse any other. Images
   come only from `artifacts.assets` (`get_generation` with `include_artifacts: true`)
   on `tryjuice.ai` or a subdomain; scripts only from the page's own `<script src>` URLs.
   If something can't be inlined (a refused redirect, a module `import` from a URL, a
   `script-url:` finding), tell the person plainly that the design needs it and that
   part wasn't verified.
4. **Review** with steps 3–6, passing `adopted: true` and `designSystem: "juice"` on
   every `design_review` call. That skips the colour-token, font-denylist and no-JS checks
   (the palette, type and scripts are Juice's); network, self-containment, blank and
   overflow still run.
   Give the critic both screenshots, the artifact HTML (for alt text, labels and copy
   below the fold), the person's request and facts, and this rubric instead of the one
   in step 4: broken or overlapping layout, overflow, unreadable contrast, missing alt
   text or labels, broken images, and any price, name, date or claim the person did not
   give or that contradicts them. Accessibility and fact defects are `high`. Not taste.
   The render asks for reduced motion, so a page that honours it shows its settled
   state. A blank canvas or a mid-animation frame is how a still capture shows other
   script-drawn parts: not a defect by itself, but tell the person they weren't checked.
5. **Fix only those defects.** Put the person's fact in place of a wrong one and change
   nothing around it; an invented fact they never gave comes out, and you say so. Never
   restyle: no new fonts, colours, spacing, copy, sections or layout. A contrast or
   overflow fix is the smallest change that clears it.

**If Juice fails** with 401, 402 or 429, or the generation errors, tell the person in one
line (e.g. "Juice is out of credits (402), so I'm designing this one by hand") and run the
loop below from step 1. Without a request for Juice, or without its tools, the loop below
runs as written.

## The loop (follow in order)

### 1. Commit a design system BEFORE writing any markup
- Read `design-systems/index.md` (in this skill dir) and **pick ONE** system whose
  vibe fits the request, OR author a fresh one. Read that system's `DESIGN.md` +
  `tokens.css` **on demand** — never read the whole corpus.
- If authoring fresh, write a concrete spec: palette WITH roles, type pairing, depth
  language, radii, motion, and explicit anti-patterns. Vague ("clean, modern") is not a
  committed system.

### 2. Write a single self-contained HTML artifact
- Save it under **`<loop-root>/<id>/artifact.html`** (pick a short stable `<id>`).
  The loop root is `$DESIGN_ARTIFACT_LOOP_ROOT` if set, else `.design-artifact-loop/`
  in the current working directory — the `design_review` tool's errors echo the exact
  expected path if you get it wrong.
- **Conform to the system's tokens:** declare a `:root { --token: value }` block lifted
  from the chosen `tokens.css`, and reference every colour/size via `var(--…)`. No
  hardcoded hex/colour outside `:root`.
- **No JavaScript** — static HTML/CSS only (no `<script>`, no `fetch`, no external
  network beyond a declared font CDN with a system-font fallback). Self-contained.
- Cover the states the surface needs (empty / populated; for data views also
  loading / error). Make the layout *structurally* differ from the slop baseline
  (don't reuse top-nav + centered-gradient-hero + three-equal-cards + plain table).

### 3. Call `design_review`
```
design_review({ id: "<id>", artifactPath: "<loop-root>/<id>/artifact.html", designSystem: "<name>" })
```
It re-renders the artifact (1440×900 + 390×844), runs the deterministic linter
(token-trace, no-JS, network, font-denylist), records the round with carry-forward, and
returns `{ round, status, findings, mustFixOpen, screenshotPaths, tracePath, reviewToken }`.
The **`reviewToken`** identifies this exact artifact version — you pass it back with your
critic findings in step 5 so they aren't mistaken for a stale review.

> If the artifact has `no-js:`/`network:` findings, **render is SKIPPED** (the tool will
> not run a script-bearing or egress artifact through the browser) and `screenshotPaths`
> is empty. Remove every `no-js:`/`network:` finding first; screenshots appear once it is
> static and self-contained.

### 4. Run the INDEPENDENT visual critic on the render
- **Run the critic on the FIRST render** — do not spend rounds polishing deterministic
  findings before the first critic pass. Visual findings are the expensive ones: a
  critic issue costs a revise → re-render → re-critique cycle, and the round cap only
  leaves room for ~2 of those. Fix lint findings in the same revision that addresses
  critic findings, not before it.
- Spawn a **separate** critic pass (NOT your own self-review) and have it **`Read` one
  of the `screenshotPaths` from disk** — reading the PNG yields a vision block so the
  critic actually *sees* the design. **Do not** pass the screenshot as a chat
  attachment (that arrives as a text reference, not vision).
  - Claude Code: a `Task` sub-agent. Other harnesses: any independent sub-process
    with vision that can read the PNG from disk (e.g. `codex exec`). Give the critic
    ONLY the screenshot path + the chosen `DESIGN.md` + this rubric — never your
    generation transcript.
- **Critic rubric:** is the layout structurally distinct from the slop baseline, or
  "branded-generic" (distinct paint on the same skeleton)? Do colours/type trace to the
  system? Are states / contrast / responsive handled? Return findings as
  `[{severity:'high'|'medium'|'low', locus, message}]`.

### 5. Feed the critic findings back and revise
- Call `design_review` again with **both** `criticFindings: [...]` **and**
  `criticReviewToken: "<the reviewToken from the call whose screenshots the critic read>"`.
  If you omit `criticReviewToken` (or it doesn't match the current artifact), the findings
  are dropped as stale and the round is wasted.
- If the critic found **nothing**, still pass an empty `criticFindings: []` with the
  matching `criticReviewToken` — that records "the critic reviewed this version and it's
  clean", which is required before a clean artifact can ship (see step 6).
- Revise the artifact against `mustFixOpen` (carried forward across rounds by stable id).
  Every revision changes the `reviewToken`, so re-run the critic on the **new** screenshots.

### 6. Ship gate (bounded — up to 6 rounds)
- `status: "shipped-with-disclosures"` → ship; note any unresolved medium/low findings.
- `status: "blocked"` (cap reached with unresolved HIGH) → fix the highs if you can in
  one more pass, else **surface the unresolved highs to the user** — do not ship silently.
- `status: "continue"` → loop back to step 4. **A clean lint does not ship on its own** —
  if there are no findings but the critic hasn't reviewed the current version yet, status
  stays `continue` until you run the critic (step 4) and pass its result with the matching
  `criticReviewToken`. The independent visual critic is mandatory, not optional.

### 7. Deliver
- Deliver the HTML artifact + a preview PNG (a `screenshotPath`) + the `trace.json`
  as real files — use your environment's file-sending tool (e.g. a `send_file` MCP
  tool or chat attachment), never bare file paths — so the user sees the design, the
  render, and the review trail.

## Hard rules
- Commit a concrete system FIRST (step 1) — this is the actual slop fix. A Juice page
  is an already-committed system: adopt it, never restyle it.
- Critic on the FIRST render, and again on any version you intend to ship.
- The critic must be independent and **see the render via `Read`**, not self-review.
- Everything self-contained. No JS and colours via `:root` tokens (hand-authored designs).
- The loop is bounded; never silently ship unresolved HIGH findings.

> For hand-authored designs: if a taste linter is available in your environment (e.g. the `impeccable` plugin,
> which flags overused fonts, AI editorial markers, em-dash overuse), treat its
> findings on the artifact as part of the critic layer — fold them into
> `criticFindings` rather than ignoring them.
