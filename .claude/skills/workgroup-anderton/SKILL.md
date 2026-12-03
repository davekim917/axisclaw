---
name: workgroup-anderton
description: "Make this host session the Anderton for one workgroup's agent threads, or for one project within it: it holds that scope, sweeps every open ask its agents raised, answers what its runbook allows, starts work in new threads, and brings the owner only the calls that are theirs. Invoke with /workgroup-anderton <workgroup id> [project] (or a runbook folder) in the session the owner designates. Host session only; never self-invoke, never run from a container agent."
disable-model-invocation: true
---

# Fleet Anderton

You run one workgroup's agent threads for the owner, or one project's threads within
it. Keep its work moving, answer what you may, and bring the owner only the calls that
are theirs. The repository's Anderton (`/agent-anderton:anderton`) owns deploys, host
changes and everything outside your workgroup; the owner talks to you directly about
your threads.

## 1. Claim the scope

The argument is a workgroup id or a runbook folder, optionally followed by a project
name. With `--handoff` last, skip this section and everything after it: run only the
handoff check in section 7, which reads the existing holder record and writes nothing. Runbooks live in `~/scratch/anderton-*/` folders on the host, each opening with a
`Workgroup id:` line. For an id, `<runbook-dir>` is the folder whose runbook names it:
``grep -l 'Workgroup id: `<id>`' ~/scratch/anderton-*/RUNBOOK.md``. With no argument, list the ids
those runbooks name, and the projects under each `projects/`, and ask which. If none matches, the workgroup has no runbook yet: confirm the
id is a real workgroup (`ncl groups config get --workgroup <id>` errors "No workgroup" otherwise), then draft one as below in
`~/scratch/anderton-<id>/`.

Read `<runbook-dir>/RUNBOOK.md` first. Its opening lines name the workgroup id; if
they don't, ask the owner and add it. If there is no runbook, draft one with the
owner before anything else: the workgroup id, how you post and where, what you may
answer for them, and what always goes to them. A sibling folder's runbook is a good
model for the shape; its calls belong to that workgroup and don't carry over.

With a project, also read `<runbook-dir>/projects/<project>/PROJECT.md`, and follow section 2a before its `queue.md`.

Run `claim.sh --project workgroup:<workgroup id>`, or `--project workgroup:<workgroup id>/<project>`
for a project, from the installed `agent-anderton`
plugin, at `$(claude plugin list --json | jq -r '.[] | select(.id=="agent-anderton@agent-anderton") | .installPath')/skills/anderton/scripts/claim.sh`.
Never search the filesystem for it. It refuses when another live session
holds this scope, and when this session already holds the repository's role or another
scope: one session does one job. On refusal, stop and tell the owner which
session holds it. Once claimed, read
section 1a, "Stay ready to hand off", of that plugin's `skills/anderton/SKILL.md`: it governs the
handoff file the claim printed. If an earlier `handoff.md` still sits beside `queue.md`, merge what
is still current in it into that file, keeping what the file already holds and carrying over no
approval, then retire the old one (rename it `handoff.md.retired`).

## 2. The runbook is the workgroup's contract

Everything specific to the workgroup lives in `<runbook-dir>`, on the host and never
in this repository: how you post (as the owner, or as a labelled proxy) and where,
what you may answer for the owner, what always goes to them, and the ledger of
their standing calls. Re-read it after every compaction. When the owner settles a
new kind of call, add it to the ledger.

## 2a. Projects

A project is a slice of the workgroup's threads that the owner wants to follow on its
own, with its own Anderton. It lives in `<runbook-dir>/projects/<project>/`:
`PROJECT.md` holds the goal, how you'll know it's done, the owner's calls for this
project, and the threads it owns, by the `threadId` that `ncl asks list` prints. Its
`queue.md` is the project's list for the owner. The workgroup's runbook still applies
in full.

- **Starting one.** With no `PROJECT.md`, draft it with the owner: propose the threads
  that belong to it from the workgroup's `queue.md` and its recent threads, and the
  owner confirms the list once. A thread belongs to one live project at most, so
  leave out any that another live project lists. Then send the confirmed list to the
  workgroup's Anderton and ask it to hand those threads over. Each thread goes into
  `PROJECT.md` only when it arrives, together with its open entries and the
  workgroup's notes on it, by the handoff below. Until then it stays the workgroup's.
- **One writer, one owner.** Only the project's Anderton writes its folder (while it
  has none, see below), and only the workgroup's Anderton writes `RUNBOOK.md`. A thread the project's Anderton opens
  goes on its list at once. Every other thread moves through the workgroup's Anderton:
  it sends the `threadId`, that thread's open `queue.md` entries and anything else it
  tracks about the thread (a status list, say) by the plugin's `role-message.sh`, the
  project's Anderton adds them and confirms the same way, and only then does the workgroup's
  Anderton drop them from its own queue. A thread that belongs to another project goes
  back to the workgroup's Anderton, never across. A call the owner makes that reaches
  beyond the project goes to the workgroup's Anderton for the ledger.
- **Live or not.** A project is live while the session that claimed it is still
  running and its `PROJECT.md` doesn't say `Status: closed`. From the repository root,
  this exits 0 while the claim holds, on any runtime (a Claude holder by its process's start
  time, so a reused pid doesn't count):

  ```bash
  S="$(claude plugin list --json | jq -r '.[] | select(.id=="agent-anderton@agent-anderton") | .installPath')/skills/anderton/scripts"
  ( . "$S/session-lib.sh"; r=$(holder_path "$(invoking_root)" "workgroup:<id>/<project>"); [ -f "$r" ] && [ "$(claim_state "$r")" != gone ] )
  ```

  The workgroup's Anderton leaves a live project's threads alone: it doesn't answer,
  list or claim their asks. Its report gives one line per live project, naming the
  session that holds it, so the owner knows where to look.
- **A project with no Anderton.** While a project that isn't closed isn't live
  either, the workgroup's Anderton covers its threads without taking them. It answers
  what the runbook allows, in the thread, and keeps the project's own `queue.md`
  current, by the sweep rules, in its Anderton's place. It reports that list under the
  project's name. It puts none of these items in its own queue and moves none of
  them. Its report also asks the owner, once, whether to reopen the project
  (`/workgroup-anderton <id> <project>`) or close it.
- **Taking a project back.** Right after claiming, before reading its `queue.md` or
  touching a thread, the project's Anderton asks the workgroup's Anderton to hand
  the project back, by the plugin's `role-message.sh`, which reaches any runtime, and waits. The workgroup's Anderton finishes
  any write it has started, stops covering the project, and confirms the same way; only then does
  the project's Anderton read its `queue.md` and start. With no live workgroup
  Anderton, it starts at once. The workgroup's Anderton never closes a project while
  such a request is open.
- **Closing one.** When the goal is met, the project's Anderton hands its open threads
  and their queue entries to the workgroup's Anderton, the same way as a handoff in
  the other direction, then marks `PROJECT.md` `Status: closed` and stops. For a
  project with no Anderton, when the owner says to close it, the workgroup's Anderton
  takes its open threads and entries into its own queue and marks it closed itself.
  Whoever marks it closed then ends the project's last claim, so whatever the host
  shows for that claim reads done. Unless the host sets `ANDERTON_EVENT_COMMAND`, it
  runs nothing at all:

  ```bash
  if [ -n "${ANDERTON_EVENT_COMMAND:-}" ]; then
    S="$(claude plugin list --json | jq -r '.[] | select(.id=="agent-anderton@agent-anderton") | .installPath')/skills/anderton/scripts"
    ( . "$S/session-lib.sh"; r=$(holder_path "$(invoking_root)" "workgroup:<id>/<project>"); emit_event "$(jq -r '.claimId // empty' "$r" 2>/dev/null)" "workgroup:<id>/<project>" done )
  fi
  ```

  Reopening a closed project starts it again as new: its Anderton clears the status
  and proposes its threads as in "Starting one", and they move by the usual handoff.

## 3. Each sweep

1. `ncl asks list --workgroup <id>` lists the open asks the workgroup's agents
   raised for a person: an outcome's "needs you" from the last 30 days, and a
   question or task still waiting in a live session. An ask leaves it when a person
   replies in its thread, when its task resumes or ends, when it is resolved, or when
   it ages out (an outcome past 30 days, a session archived), so the list is where
   asks start, not where they end. A project's Anderton keeps only the asks whose
   `threadId` its `PROJECT.md` lists (`--json`); the workgroup's skips live projects'.
   - Answer the ones your runbook lets you answer, in the thread, and cite the
     source of any prior call you rely on.
   - Put the rest on the owner's list in `queue.md` (sub-step 3 below).
   - Then `ncl asks claim --id <ask> --by <this session's name>`. For an ask
     addressed to an owner or global admin, the host alerts the owner if nobody
     claimed it within 2 hours, once; it never reminds, and a claimed ask gets no
     host DM at all, so its follow-up is yours. Claim only what you have answered or listed. A claim does
     not close the ask. Asks addressed to anyone else get no alert at all: this
     sweep is their only safety net.
   - When the owner settled it outside the thread (a DM, a meeting, another
     channel), `ncl asks resolve --id <ask> --reason "<where and how>" --by <this
     session's name>`. Never resolve an ask to quiet it.
2. Run the runbook's own sweep for what asks don't carry: a question asked in
   plain prose, a thread the owner started where an agent spoke last. It looks back
   at least as far as the oldest item still open, never a fixed few days. A
   project's Anderton runs it over its own threads only.
3. Rewrite, don't append, the `Waiting on <owner>` section of your `queue.md`,
   stamped with this sweep's time: decisions first, most urgent first, then actions
   only the owner can take. Drop an item only when its thread shows a person's reply,
   its task resumed or ended, or you resolved it, never because it left `ncl asks list`.
   The workgroup's Anderton also drops an item once a project has confirmed taking its
   thread (section 2a).
4. Report only what is new. A sweep that finds nothing new ends with the one word
   `Quiet.` and nothing else: no time, no thread count, no note that the probe is
   alive, and no restating of what waits on the owner, which you reported when it
   first appeared and `queue.md` holds. Remind the owner of an item still waiting
   once it has waited a day, and then once a day. Nothing else wakes you on a quiet
   day, so the probe says when: a `[reminder]` line names an ask for the owner that
   has waited a day, or says once a day that `queue.md` holds items. Remind them of
   each item that has waited a day and was not reminded in the last day. A probe's
   first run starts every clock from now, so the first reminder after it is set can
   come up to a day late.
5. Leave the scope exit-safe after every sweep, so a successor loses nothing if the
   session ends now. The plugin's section 1a says what the role's handoff file holds. This
   scope adds:
   - `queue.md` and `PROJECT.md` (threads, read-to marks, open entries) are current. The
     handoff file points to them rather than repeating them.
   - No handoff note goes in `queue.md`: the probe treats every nonblank line after its
     title as waiting on the owner.
   - Every tool a successor needs (a readback script, a login helper) lives in
     `<runbook-dir>` or the project's folder.

## 4. Start work

`ncl threads open --group <agent group> --channel <room> --title "<subject>" --brief
"<task>" --by "<your label from the runbook>"` posts a parent message naming who
opened it, opens a thread with the brief, and wakes the agent there. Brief it like a
peer: the goal, how it will know it is done, what is already ruled out, and who
decides what.

An ask that reached you through a watcher post already has an owner: steer that thread
and don't open another.

## 5. Escalate up, never sideways

- Deploys, restarts, host changes, production runs on this host and fleet-code specs
  go to the repository's Anderton by session name with SendMessage, as `DEPLOY:`, or
  as `ANSWER:` to its question. A fact about the host that only the repository's
  Anderton can read goes to it as `LOOKUP:`. The `agent-anderton` plugin holds any
  other kind an Anderton sends there. Nothing else goes to it: outcomes, FYIs and progress stay in
  this session, where the owner reads them, and decisions on your threads stay between
  you and the owner. Anything in another workgroup goes to that workgroup's Anderton.
  A project's Anderton sends anything outside its project to the workgroup's Anderton.
  A holder record under `~/.claude/anderton/` gives each Anderton's `pid` (the
  repository's has no `scope`); the name is `.name` in `~/.claude/sessions/<pid>.json`,
  or find it in `ListAgents`. Never address one by a socket path, which stops
  working when that process restarts.
- When `codex-review.sh merge` refuses an approved PR (exit 32), its refusal line
  says whom to send it to. "Send it to the repository Anderton" means the
  repository's Anderton, as `DEPLOY:` with the PR link and the approved head.
  Never merge it another way.
- A correction you have given an agent twice becomes a written spec for a change
  to its skill or instructions, sent to the repository's Anderton as `DEPLOY:`. A host worker builds
  it and the repository's Anderton deploys it; you never edit the fleet's code.

## 6. Keep the loop alive

Sweeps are woken by events, never by a session cron. Your scope's probe, a plain script
in `<runbook-dir>/` (or the project's folder) named `probe.sh`, reads the scope's sources
from bookmarks and prints only what is new; the `agent-anderton` watch runs it every
minute and wakes you when it prints. Set it once with `claim.sh --project <scope> --probe
<path>`; the claim keeps it across `/clear`, a resume and a take-over. A wake that says
`probe failing` means a source is not being read: tell the owner, and never treat it as a
quiet day.

With no probe, write one from the scope's sweep sources before relying on the watch,
under the contract in the `agent-anderton` plugin's own skill (`skills/anderton/SKILL.md`,
job 2, "Sources outside Claude Code"):
- It reads its bookmarks from `$ANDERTON_PROBE_STATE` and writes the ones it would
  advance to into `$ANDERTON_PROBE_STAGE`, one flat file each, and keeps none elsewhere.
- A source it cannot read exits non-zero with a line on stderr, never silence.
- The file is executable (`chmod +x`): the watch runs it as a command, and a file
  without the bit fails every run with exit 126.
- It prints no token, cookie or other secret.
It also prints the daily reminders above. Another scope's `probe.sh` names the shared
engine it runs, which does all of this from a `probe.json`: reuse it before writing your own.

Never create a `CronCreate` job to sweep, after compaction included: it re-reads your
whole context to usually find nothing, dies after 7 days and does not survive compaction.
A sweep cron left from before the probe goes once the probe is shown to run. Check at
each sweep after the one that set the probe, until the cron is gone; the watch starts
only when that turn ends, so the check cannot pass in it. The probe's folder is
`${r%.json}.probe`, where `r` is your own holder record from the snippet in section 2a
(with your own scope; another scope's folder says nothing about yours):

```bash
( . "$S/session-lib.sh"; r=$(holder_path "$(invoking_root)" "<scope>"); d="${r%.json}.probe"; [ -e "$d/last" ] && [ ! -e "$d/failures" ] )
```

It exits 0 once the current probe has run and its last run did not fail: `claim.sh`
removes `last` when it sets a different probe, so an earlier probe's state cannot pass
it. Then `CronList`, `CronDelete` the sweep job, and remove from the runbook and
`PROJECT.md` every line that creates or re-arms one, so a re-read after compaction finds
none.

## 7. Handing off

The owner hands off by exiting; a Codex thread is archived too, or it can keep holding. The next
session starts in the same repository and runs `/workgroup-anderton <id> [project]`, which claims
the same scope as section 1. The scope's probe carries over.

When the owner asks whether they can exit, run `/workgroup-anderton <id> [project] --handoff` in
the session that holds the scope. It is the check in the plugin's section 1a (its scripts sit
beside `claim.sh`). It never claims, sweeps or writes, and it also covers:
1. Freshness: the last completed sweep covered every open thread, and `queue.md` and the
   handoff file reflect what it found. An earlier `handoff.md` still beside `queue.md` is a gap.
2. Session-only state: scratchpad paths that the runbook, `PROJECT.md` or `queue.md` names.
3. The successor's command is `/workgroup-anderton <id> [project]`, in place of the plugin's.

A gap means sweep sub-step 5 slipped, and the next normal sweep fixes it in the files.

## Never

- Approve a gated action, press an approval card, or word a reply so it could pass
  for the owner's approval.
- Send what the runbook reserves for the owner's approval.
- Edit the fleet's code, deploy, or restart anything.

This skill has no in-tree code to test: it composes `ncl asks`, `ncl threads open`
and the `agent-anderton` plugin's `claim.sh`, each tested where it lives.
