#!/usr/bin/env python3
"""
Scaffold a Social Content Studio project under
/workspace/workgroup/artifacts/content-studio/<slug>/ (or --root).

Creates refs/ stills/ audio/ animatic/ clips/ out/ reviews/, a brief.md with a
delimited verbatim-ask block, manifest.json in the 'pitch' state, and a starter
shotlist.json that already satisfies the chosen format's rules.

A root under /workspace/workgroup is used only when that tree is a live shared
mount (storage_mode shared_workgroup). Anywhere else the project is local_only:
durable for this agent, never handed to another agent by path.
"""
import argparse
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import studio_lib as sl  # noqa: E402

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,80}$")

STARTER_BEATS = [
    ("s01", "ws", "insert", "HOOK: the 1.5s sound-off image that stops the scroll (no logo card, no exposition)."),
    ("s02", "cu", "insert", "TURN: the product moment or reveal that pays the hook off."),
    ("s03", "insert", "insert", "LAND: real product hero with the one line the viewer keeps."),
]


def starter_shotlist(fmt, width, height):
    rules = sl.FORMAT_RULES[fmt]
    total = rules["min_dur"] + 2
    each = round(total / len(STARTER_BEATS), 2)
    shots = []
    for i, (sid, framing, eyeline, action) in enumerate(STARTER_BEATS):
        dur = each if i < len(STARTER_BEATS) - 1 else round(total - each * (len(STARTER_BEATS) - 1), 2)
        shot = {
            "id": sid,
            "duration_s": dur,
            "framing": framing,
            "eyeline": eyeline,
            "transition_in": "hard_cut",
            "action": action,
            "engine": "tbd",
            "caption": "",
            "generated": True,
        }
        if fmt == "founder-hybrid" and i == 0:
            shot.update({"framing": "mcu", "eyeline": "direct", "engine": "real-footage", "generated": False,
                         "speaker": "founder", "action": "HOOK: real founder clip, first line lands inside 1.5s."})
        if fmt == "graphic-motion":
            shot.update({"framing": "graphic", "eyeline": "graphic", "engine": "remotion"})
        shots.append(shot)
    return {
        "schema_version": sl.SCHEMA_VERSION,
        "format": fmt,
        "fps": sl.DEFAULT_FPS,
        "width": width,
        "height": height,
        "music_bed": None,
        "shots": shots,
    }


def build_brief(args, now):
    rules = sl.FORMAT_RULES[args.format]
    product = f" · {args.product}" if args.product else ""
    context = "\n".join(f"- `{p}`" for p in args.brand_context) or \
        "- none attached (re-scaffold with `--brand-context <path>` to attach style guides, product photos, scorecards, regulatory rules)"
    return f"""# Content Studio Brief — {args.brand}{product}

- **Slug:** `{args.slug}`
- **Created (UTC):** {now}
- **Workflow:** `{args.workflow}`
- **Format (Gate 0 pick):** `{args.format}` — {rules['summary']}
- **Aspect ratio:** {args.aspect_ratio}
- **Initial budget ceiling (USD):** {args.budget_usd_cap} (a ceiling, not an approval to spend)
- **Storage:** `{args.storage_mode}`
- **Pod (headless subagents):** Showrunner (Gates 0-1) · Art Director (Gate 2) · Producer/Editor (Gate 3) · blind Video Critic (Gate 4)

## Brand Context

{context}

## 1. Original Ask (verbatim)

Paste the request exactly as written, with its Slack permalink or email id. Only the text between the
markers reaches the blind critic.

{sl.ASK_BEGIN}
{sl.ASK_PLACEHOLDER}
{sl.ASK_END}

## 2. Real Product References

Put real product photos (label straight-on, shape, cap) in `refs/`. The critic compares the cut against them.

## 3. Gate 0 Feasibility (IP · voice consent · regulations)

- [ ] No real person, character, brand or voice is imitated without written consent.
- [ ] Voice: real founder/talent clip (15-30s) on file, licensed stock VO, or a cleared synthetic voice.
- [ ] Category regulations checked against the brand context (audience restrictions, claims, platform rules).
- [ ] If any box fails: HALT, pitch 3 legally clean native concepts or ask for a 15-30s real founder clip.

## 4. Hook Angles (Gate 1: 2-3 distinct)

1.
2.
3.

## 5. Working Notes (never sent to the critic)

-
"""


def main():
    p = argparse.ArgumentParser(description="Scaffold a Social Content Studio project.")
    p.add_argument("--slug", required=True, help="Directory slug, e.g. solara-citrus-spritz-launch-202611")
    p.add_argument("--brand", required=True, help="Brand name, e.g. 'Solara Botanicals'")
    p.add_argument("--product", default="", help="Product name, e.g. 'Solara Citrus Spritz'")
    p.add_argument("--format", required=True, choices=sorted(sl.FORMAT_RULES), help="House format picked at Gate 0")
    p.add_argument("--workflow", default="video", choices=sl.WORKFLOWS,
                   help="Project workflow: 'video' (default, full Gates 0-4) or 'stills' (standalone stills-only production)")
    p.add_argument("--aspect-ratio", default=sl.DEFAULT_ASPECT, choices=sorted(sl.ASPECT_RATIOS))
    p.add_argument("--budget-usd-cap", default="100",
                   help="Initial budget ceiling (default 100). Never an approval to spend: each paid step's spend is settled and recorded on its own")
    p.add_argument("--root", default=sl.DEFAULT_ROOT, help="Parent directory for studio projects")
    p.add_argument("--local-only", action="store_true",
                   help=f"Durable per-agent storage outside {sl.WORKGROUP_ROOT} (e.g. --root {sl.LOCAL_ROOT_HINT}); no path handoffs")
    p.add_argument("--brand-context", action="append", default=[], metavar="PATH",
                   help="Repeatable: a brand style guide, product photo dir, scorecard or regulations file/dir, "
                        "inside an approved brand-context root")
    p.add_argument("--approved-context-root", action="append", default=[], metavar="DIR",
                   help=f"Repeatable: an extra approved brand-context root (defaults: {', '.join(sl.DEFAULT_CONTEXT_ROOTS)})")
    p.add_argument("--mountinfo", default=sl.DEFAULT_MOUNTINFO, help="Mount table to verify (tests only)")
    p.add_argument("--workgroup-root", default=sl.WORKGROUP_ROOT, help="Workgroup mount point (tests only)")
    args = p.parse_args()

    bad_roots = [f"{r}: {sl.context_root_error(r)}" for r in args.approved_context_root if sl.context_root_error(r)]
    if bad_roots:
        print("ERROR: refusing --approved-context-root:\n  - " + "\n  - ".join(bad_roots), file=sys.stderr)
        sys.exit(2)
    roots = list(dict.fromkeys(list(sl.DEFAULT_CONTEXT_ROOTS) + args.approved_context_root))
    try:
        args.brand_context = list(dict.fromkeys(sl.validate_brand_context(c, roots) for c in args.brand_context))
    except sl.StudioError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(2)

    if not SLUG_RE.match(args.slug):
        print("ERROR: --slug must be lowercase letters, digits and dashes (2-81 chars).", file=sys.stderr)
        sys.exit(2)
    try:
        cap_micro = sl.usd_to_micro(args.budget_usd_cap, rounding="floor")
    except sl.StudioError:
        print("ERROR: --budget-usd-cap must be a finite number >= 0.", file=sys.stderr)
        sys.exit(2)
    args.budget_usd_cap = sl.micro_to_usd(cap_micro)

    project = os.path.join(args.root, args.slug)
    if os.path.lexists(project):
        print(f"ERROR: Project directory already exists: {project}", file=sys.stderr)
        sys.exit(1)

    in_workgroup = sl.under_workgroup(project, args.workgroup_root)
    if sl.in_workgroup_memory(project, args.workgroup_root):
        print(f"ERROR: {project} is inside the workgroup memory tree ({args.workgroup_root}/memory), which holds "
              f"memory only. Use the default root ({args.workgroup_root}/artifacts/content-studio) or durable "
              f"per-agent storage: --root {sl.LOCAL_ROOT_HINT} --local-only.", file=sys.stderr)
        sys.exit(1)
    if args.local_only:
        if in_workgroup:
            print(f"ERROR: --local-only refuses {project}: it resolves to {os.path.realpath(project)}, under "
                  f"{args.workgroup_root}. Use durable per-agent storage, e.g. --root {sl.LOCAL_ROOT_HINT}.", file=sys.stderr)
            sys.exit(2)
        args.storage_mode = "local_only"
    elif in_workgroup:
        ok, detail = sl.verify_shared_workgroup_mount(project, mountinfo_path=args.mountinfo,
                                                      workgroup_root=args.workgroup_root)
        if not ok:
            print(f"ERROR: {args.workgroup_root} is not a verified shared mount here ({detail}). Files written under "
                  "an unmounted workgroup path are container-local and are lost when this container exits, and no "
                  "other agent can see them. Enable the workgroup shared mount, or use durable per-agent storage: "
                  f"--root {sl.LOCAL_ROOT_HINT} --local-only.", file=sys.stderr)
            sys.exit(1)
        args.storage_mode = "shared_workgroup"
    else:
        args.storage_mode = "local_only"
        print(f"NOTE: {project} is outside {args.workgroup_root}: storage_mode local_only, so path-based "
              "cross-agent handoffs are disabled for this project.", file=sys.stderr)

    width, height = sl.frame_size(args.aspect_ratio)
    now = sl.utc_now()
    manifest = {
        "schema_version": sl.SCHEMA_VERSION,
        "slug": args.slug,
        "brand": args.brand,
        "product": args.product,
        "format": args.format,
        "workflow": args.workflow,
        "aspect_ratio": args.aspect_ratio,
        "state": "pitch",
        "budget_usd_cap": args.budget_usd_cap,
        "estimated_spend_usd": 0,
        "brand_context": args.brand_context,
        "storage_mode": args.storage_mode,
        "approvals": {},
        "spend_approvals": [],
        "origin": None,
        "shown": {"animatic": None},
        "frozen": {"animatic_sha256": None, "candidate_sha256": None, "candidate_path": None},
        "history": [{"from": None, "to": "pitch", "by": "init_project.py", "at": now, "note": "project scaffolded"}],
    }
    shotlist = starter_shotlist(args.format, width, height)
    problems = sl.validate_manifest(manifest) + [f["message"] for f in sl.shotlist_findings(shotlist, args.format)]
    if problems:
        print("ERROR: scaffold would be invalid (bug): " + "; ".join(problems), file=sys.stderr)
        sys.exit(1)

    try:
        sl.assert_not_nested_project(project, what="--root")
        os.makedirs(os.path.abspath(args.root), exist_ok=True)
        os.mkdir(project)
    except sl.StudioError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)
    try:
        for d in sl.PROJECT_DIRS:
            sl.safe_makedirs(project, d)
        sl.safe_save_json(project, sl.MANIFEST_REL, manifest)
        sl.safe_save_json(project, sl.SHOTLIST_REL, shotlist)
        sl.safe_write_text(project, sl.BRIEF_REL, build_brief(args, now))
    except sl.StudioError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)

    print(f"CREATED {project} (workflow {args.workflow}, format {args.format}, {width}x{height}, state pitch, storage {args.storage_mode})")
    print(f"NEXT: Gate 0 — paste the verbatim ask into {os.path.join(project, 'brief.md')} and add real product refs to refs/.")


if __name__ == "__main__":
    main()
