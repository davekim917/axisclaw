# Memory and context

NanoClaw has one durable Markdown memory canon per workgroup:

```text
data/workgroups/<workgroup-id>/memory
```

Every current or future sibling in that workgroup shares the same tree. Inside
a container it is `/workspace/workgroup/memory`; the existing
`/workspace/agent/memory` path is a compatibility view of the same canon.
Provider-native memory paths are compatibility views, not authorities. Treat
raw provider-native projections as read-only.

The workgroup boundary comes from trusted database membership. A sibling can
read the workgroup canon and archive; an agent in another workgroup cannot.
Provider identity, instructions, configuration, continuation state,
credentials, repositories, worktrees, and other non-memory customizations stay
agent- or provider-scoped.

## Markdown layout

The shared canon uses this layout:

```text
memory/
├── index.md
├── generated/
│   └── memory.md
├── people/            # topic files, left by the retired curator
│   ├── index.md
│   └── <entity>.md
├── domain/
│   ├── index.md
│   └── <entity>.md
├── systems/
│   ├── index.md
│   └── <entity>.md
└── system/
    ├── index.md
    └── definition.md
```

The runner creates the manual/system scaffold files without overwriting
existing content. The host creates the ordinary `generated/` directory on the
first accepted automatic capture; it does not pre-populate a generated fact.

Keep concise, broadly useful facts and links in `index.md`. Put detailed
projects, people, decisions, and preferences in focused Markdown files. Concept
files use Open Knowledge Format (OKF) v0.1 frontmatter, but malformed or legacy
Markdown remains readable.

Use `write_memory_file` for normal agent edits. Read the current file, compute
its expected SHA-256, and supply that digest with the complete replacement
content. Use `expected_sha256: null` only to create a new path. The tool takes
the workgroup-wide writer lock, rejects traversal and symlinks, rechecks the
expected SHA, and atomically renames the completed file. On conflict, reread
and reconcile rather than overwriting. Raw shell writes bypass these safeguards
and are reserved for an explicit operator-directed escape hatch.

The tool refuses one thing beyond that: a write that would leave the root
`index.md` past the 2,500 bytes it is injected under at context start. The
refusal gives both sizes and names the repair below. Sub-indexes have no cap.
Keeping every file reachable from the map is not the tool's job: the daily
fleet check reports unreachable files, and the operator links them by hand with
the repair below.

**Threat model.** A container sees only its own workgroup's tree, so the
write tool's guards (symlink refusal, directory-descriptor anchoring, the
expected-hash recheck) and the repair's (no-follow descriptor walks, the
expected-bytes recheck) are against agent writes and raw shell writes inside
that tree. Host-side writers, the operator and the operator's sessions, are
trusted: nothing here defends against a host process moving a memory folder
between workgroups or swapping a workgroup folder mid-run.

The cap and the exempt folders live in one file,
`container/agent-runner/src/memory/index-contract.json`, read by the write
tool, the runner's fallback bootstrap, the host's pre-turn recall, the lint and
the repair. The host, the lint and the repair read it as data because none of
them can import across the runner boundary.

If a new folder is necessary, create an ordinary directory under the canon
first, then use `write_memory_file` for its Markdown files and `index.md`. The
tool rejects a missing or symlinked parent.

`CLAUDE.local.md` and `standing-instructions.md` are standing instruction
surfaces, not memory write targets.

## Topic files and the retired ledger

`generated/memory.md` and the `people/`, `domain/` and `systems/` topic files
were written by a background memory curator that has been REMOVED. Nothing
writes them any more. They are kept, not deleted: on a live install they hold
megabytes of accumulated facts and hundreds of topic files.

`generated/memory.md` is no longer read either. It had a recall lane of its
own, gated on `NANOCLAW_MEMORY_FACT_RECALL_ENABLED` and disabled by default;
with no writer left, that lane could only ever inject facts from a corpus
frozen at the moment curation stopped, so the reader and the flag were removed
with it. The file is inert history: nothing reads it, and with the reader gone
the write-side reservation that held it for the curator went too, so it is now
an ordinary memory file that `write_memory_file` will overwrite like any
other.

The topic files are not read automatically by anything either. Recall touches
only `index.md` and the sender's `preferences/<name>.md` file. A preference file
reaches a sender only through one `ids:` line in its leading frontmatter,
beside any other keys:

```yaml
---
type: preference
description: How to talk to Jordan
ids: [U0EXAMPLE1, 1234567890, discord:U0EXAMPLE2]
---
```

Entries are bare platform ids or full `<channel>:<id>`, split at every comma
and read literally: quotes are not stripped, so a quote stays part of its
entry. The lint flags a file whose ids are all quoted, because platform sender
ids almost never contain quotes. The line sits at
column 0, in a block that opens on the file's first line and closes at the
first `---` line (LF line endings). Inside, the first line is a `key:` line
(a key that starts with a letter or `_`, then letters, digits, `_`, `-`
or `.`), and the rest are `key:` lines,
indented continuations, or blank lines; a block-list `ids:`, a
second `ids:` line, or an `ids:` in the body or a later block declares
nothing. The whole block is stripped before injection. Names are never matched, since they change
at will.

**One file per person.** An id declared by two files is ignored for both (a
`preference-id-conflict` notice), so the guard against a planted second file
also silences a person whose notes are split across several files. Keep all of
a person's preferences in one file under their `ids:`; a note that is not one
person's preferences belongs outside `preferences/`. The memory lint below
reports every file that no sender can match.

A preference file holds how a person wants to be talked to and nothing else:
a line about approvals, sign-off, production, merges or deploys is withheld
from the injected text with a `preference-lines-withheld` notice, because who
may do what comes from roles and guards. The everyday sense of "don't prod me" and
"permission to be blunt" is delivered, and a file with nothing left is not injected. An agent
reaches a topic file by navigating from `index.md` or by grepping
`/workspace/workgroup/memory` itself. They are ordinary OKF concept files;
nothing about reading or hand-editing them is special:

```yaml
---
type: person
consolidated_facts: 150
---
```

`type` came from the directory (`person`, `domain`, `system`) and can be
hand-corrected freely. `consolidated_facts` — and the older
`<!-- consolidated: facts=N -->` HTML comment some files carry instead — was
the curator's ownership marker; with no curator it is inert provenance. Edit or
delete either without consequence.

Index maintenance was the curator's too. The repair (below) now does the part
that keeps files reachable; what an index says beyond its entries is
hand-maintained. Write map links as ordinary `- [Title](target.md)` bullets
under an unindented ATX `## Map` heading. The root `index.md` is the map the
agent navigates by, so detail belongs in the linked files.

## Checking the tree

The `memory-lint` container skill checks a tree and changes nothing. It is one
dependency-free script, `container/skills/memory-lint/memory-lint.mjs`. An
agent runs it in its own container:
`node /app/skills/memory-lint/memory-lint.mjs /workspace/workgroup/memory`.
The operator runs the same file from the checkout against
`data/workgroups/<workgroup-id>/memory`. It makes no model call. It prints
counts and paths relative to the memory root, never file content. It exits 0
when clean, 1 on findings and 2 when it cannot run. An agent fixes the
findings with `write_memory_file`.

- **Root `index.md` over 2,500 bytes.** The host cuts it at 2,500 characters,
  including a `[truncated:markdown-file]` marker. The runner's fallback
  bootstrap cuts it at 2,500 bytes. Over 2,500 bytes, at least one of those
  paths cuts the map. Sub-indexes are never injected. An agent reads them
  whole when it needs them, so they have no size limit.
- **Index links to missing paths.** This covers `](…)` links in any
  `index.md` whose destination is a relative `.md` path or a folder ending in
  `/`. URLs and paths that leave the tree are skipped.
- **Unreachable files.** These are Markdown files that no chain of references
  from the root `index.md` reaches. The chain can run through any file. A
  reference is any path in the raw text ending in `.md` (or `/` for a folder,
  which reaches its `index.md`) that names an existing entry, relative to the
  citing file or to the root. Files directly under `preferences/` are exempt,
  because they reach a sender through their `ids:`.
- **Preference file findings.** A file directly under
  `preferences/` that declares no usable ids, or only ids another preference
  file also declares, or whose name is not `<stem>.md`, is never injected for
  anyone. A file whose ids are all quoted is flagged too, as probably an
  authoring mistake: quotes are kept literally, so these ids match only a
  sender whose id contains the quotes. An idless `index.md` there is the folder's map and is
  not flagged; one that declares ids is checked like any other file. The lint reads ids with the host's own rules and
  read bound, which a test pins. It checks declarations only: it cannot tell
  whether a sender's exact `<channel>:<id>` file shadows a bare-id one.
  The fix is one file per person: merge a person's notes into the file that
  carries their `ids:` rather than stamping the same id on each, and move a
  note that is not one person's preferences out of `preferences/`.
- **Byte-identical Markdown files.**

The operator sees what is left without asking: `scripts/fleet-drift.ts`, the
daily fleet-health check, runs the lint, read-only, on every
`data/workgroups/<id>/memory` (each in its own process), then lists one
`memoryLint:<key>` entry per workgroup with findings in the fleet-drift issue. It never
writes to a tree: unreachable files and a root past the cap are fixed by hand
with the repair below. The key is an opaque `wg-<hex>`
assigned on first sight; the name-to-key map stays on the host in
`data/fleet-drift/workgroup-keys.json`, so no issue names a workgroup. The
issue carries counts, never paths; each daily run rewrites them, and the entry
goes when the tree is clean. Only a missing path counts as absent: a tree it cannot read files
`memoryLint:<key>:unreadable`, and a workgroups folder it cannot list, or a
key map it cannot read or write, files `memoryLint:discovery` (the reasons go to the journal), and the other checks
still run. `FLEET_DRIFT_DRY_RUN=1` reads the real key map and writes new keys only to a temp copy.

The lint finds the contract file beside the runner source: in a checkout under
`container/agent-runner/src/memory/`, in a container under `/app/src/memory/`.
Skills are mounted from the live checkout, the runner source from a snapshot
taken at host start. So from the pull that ships this file until the host
restart, and in any container adopted across that restart until it next
spawns, the lint runs against a runner snapshot without it and exits 2 naming
the missing file. The host-side lint and repair read the checkout and are not
affected.

Files under a folder named `imports`, `imported`, `generated` or
`node_modules`, at any depth, are exempt from all three per-file findings: they
hold the migration's preserved copies, build output and packages, which stay
unindexed on purpose. The lint lists each such folder (outermost one, if they
nest) with its Markdown file count, outside the findings total, so no fix links,
moves or deletes them.

The lint reads memory as an agent does, as raw text, not as rendered Markdown,
so a path inside a code block or a quote counts. Symlinks are not followed or
checked. It runs where its caller runs, never in the host process, so an
agent-written tree can cost only the agent's own container.

## Repairing a tree

One dependency-free script repairs any workgroup's tree. It runs under plain
`node` from the checkout, with nothing installed, beside the lint whose tree
walk and reference resolver it shares:

```bash
node container/skills/memory-lint/memory-repair.mjs data/workgroups/<workgroup-id>/memory                         # dry run
node container/skills/memory-lint/memory-repair.mjs data/workgroups/<workgroup-id>/memory --apply                 # [--json]
node container/skills/memory-lint/memory-repair.mjs data/workgroups/<workgroup-id>/memory --apply --split-root    # by hand, after a backup
```

The dry run is the default and writes nothing, not even the lock file. It
prints the lint's counts before and after, and the paths it would create or
change, never content. The repair plans on an in-memory copy of the tree and
checks itself with the lint: each round lists every file the lint finds
unreachable, until none is left or a round changes nothing.

- **Where an entry goes.** Each entry goes into the `index.md` of the file's
  folder (the parent folder's, for a folder index). The entry is built only
  from the file's own frontmatter `description` or first heading, or is its
  bare name. A missing index is created (a missing root from the runner's
  shipped template), unless a reference elsewhere already reaches through that
  path to another file by the root fallback; then the entry goes into the
  nearest existing ancestor index instead. A preference file is never used as
  an index.
- **What it leaves alone.** It never adds an entry the lint's own resolver
  cannot follow back to the file. It never rewrites an index that is not valid
  UTF-8. It counts both, and the lint shows the residue.
- **The root.** An ordinary run never rewrites the root beyond appending an
  entry that keeps it within the cap; entries that do not fit are counted as
  waiting for room. `--split-root` is the one-time operator step, run after a
  backup. It moves whole lines, verbatim, from the end of a root past the cap
  to the front of `index-continued.md` beside it, and links that file from
  the root's last line. It refuses when that path holds anything but a regular
  Markdown file, and when the root's first line alone is past the cap, since
  no line is ever split. The lint checks the continuation file's links like an
  index's.
- **What it writes.** It writes only index files and the continuation file:
  it never moves, renames, deletes or splits a content file or a line. It
  splices whole lines into a file's own bytes and never decodes and
  re-encodes one, so a byte-order mark or any other byte already there stays
  as it was; an index that is not valid UTF-8 is left alone and counted.

`--apply` resolves the root path once (a trailing `/` or `/.` cannot make it
follow a link), refuses a root that is itself a symlink, then takes the same
workgroup writer lock as `write_memory_file`. It opens each destination
folder from the root without following links, checks that the folder still
sits at its path and that the file still holds what was planned from, and
publishes by atomic rename. A file that changed meanwhile is skipped and
counted, and the next run plans from what is there: a crash, or a race with a
`write_memory_file` call, leaves at worst a missing map line that the next run
adds. A split writes the
continuation first and shortens the root only once the continuation holds
exactly the planned bytes. A crash between those two writes leaves the moved
lines in both files, and the next split moves them again, so they appear
twice. That is duplication, never loss, and it is the accepted crash outcome.
A second run over a repaired tree writes nothing.

The repair runs only by hand. Take a backup first. Raw writes to memory
(anything but `write_memory_file`, such as a shell edit) do not take the writer
lock; they are unsupported, and one that lands during a manual `--apply` run
can be lost. During a split, a raw edit to `index-continued.md` between its
write and the root's can lose the root's overflow from both files, so stop
raw writes to that tree for the duration of the run; the backup is the
recovery.

Deploying it:

1. back up `data/workgroups/*/memory`, before pulling
2. pull
3. run the repair by hand with `--apply` once per workgroup, and
   `--apply --split-root` on any tree whose root is past the cap
4. run the lint on each tree
5. restart whenever
6. run the lint on the host (`node container/skills/memory-lint/memory-lint.mjs data/workgroups/<workgroup-id>/memory`) for each tree once the last
   container on the old runner has exited, and again after any split. Do not
   wait for the fleet-drift issue for this: it is rewritten once a day. An old runner has no cap
   rule and can grow a root past it, and the new write tool then refuses any
   root edit that leaves it over the cap, so split it again after a fresh
   backup

## Memory writes

Agents use `write_memory_file` for explicit "remember this" requests,
corrections, decisions, and other facts that should be durable immediately.
There is no automatic background capture: every durable fact is written by an
agent in the foreground, and no path is reserved from the tool.

## Automatic pre-turn context

Before every admissible user turn, the host writes a paired context row
immediately before the trigger in one inbound-database transaction. This runs
for first wake, warm continuation, compaction, rotation, and replacement; a
provider does not need to remember to call a retrieval tool.

At a breaking-memory cutover, the migration admits fresh pairs for
already-pending non-scheduled triggers before activation. Startup repeats that
reconciliation idempotently as a crash-safe fallback. Scheduled tasks keep
their existing due-time admission seam so context is built when the task
actually runs, not when the service happens to upgrade.

The first pair in each fresh provider context epoch is a bootstrap. It contains
actual session capabilities from trusted host state plus the canonical
`index.md`. Capabilities are not repeated on every turn. The
`get_capabilities` tool remains available mid-turn, and standing instructions
require the agent to call it before declaring a service unavailable.

What the bootstrap carries is a **roster**, not a set of manuals: one line per
wired service — name, how it is reached (`gws`, `mcp__looker__*`, `curl`), and
a hint of roughly 80 characters — headed by the three sentences that make it
usable ("every service here is wired into this session"; "call
`get_capabilities` with that service's name before first use"; "never run an
interactive login and never set your own `Authorization` header"). The roster
is what the capability budgets bound: they cap the service count and the
serialized size, and past either evict the last entry not marked
`retainUnderBudget`, and only then a retained one.

That third sentence is the one class of text that deliberately does **not**
move behind the tool call. The rest of a service's prose is reference an agent
looks up before acting; a prohibition only works if it is read without having
decided to look anything up, because by the time the agent has run `wix login`
or added its own header to explain a 401, the harm is done and the call that
would have warned it was never made. Individual services whose specific
mistake has actually been made — GitHub, Cloudflare, Wix, Google Workspace —
carry their instance in their own roster hint as well.

The full `useFor` / `activation` prose for each service — auth setup, exact
tool and endpoint names, known failure shapes — stays in the session's
`/workspace/capabilities.json` and is served verbatim by
`get_capabilities({ service: "<name>" })`, matched case-insensitively on the
service name, its CLI, or its MCP namespace. This split is the fix for the
failure the block exists to prevent: carrying every manual, a wide group's
block overran the budget, and eviction silently dropped its last services, so
the agent was never told it had them.

Every pair then contains only the newly relevant evidence delta:

1. the preference files of the conversation's involved senders, matched only
   by the platform sender ids each file declares in its `ids:` frontmatter
   (above), never by name, and injected with the frontmatter stripped:
   deterministic, never ranked;
2. up to three lexical archive excerpts, preferring the current thread;
3. a separately bounded exact Slack/Discord permalink lane when the input
   contains a supported message link;
4. explicit degraded, conflict, truncation, already-delivered, or no-match
   notices; and
5. a live-work snapshot (`src/live-work-digest.ts`): the workgroup's unexpired
   claims outside this thread and the open task lists of the other active
   sessions of this agent group and its workgroup siblings touched in the last
   24 hours, outside this session's own conversation, each labelled with its
   owning agent group (`self` marks this agent's own) and its thread link,
   under a rule to hold or route a request that overlaps or depends on them.
   The current snapshot is sent on every turn; when nothing is live elsewhere
   it is sent empty, so a session that was holding sees the hold lift.
   Scheduled-task sessions keep no task list and are not scanned for one; their
   work shows through the claim a task run takes, linked to the thread its
   output lands in. A scan that left a session with a possible open list unread
   (its list or database caps) or could not read a session is marked `partial`
   and is never rendered as clear.

The rest of the manual canon is not pushed. `index.md` is the map, and the
agent reads or greps the tree from it — the host runs no per-turn walk of the
memory directory and ranks no Markdown files.

`system/definition.md` is protocol guidance, not recalled evidence. Its
behavioral contract belongs in standing lifecycle instructions and is not
injected as memory on each turn.

Current input wins. Canonical Markdown is the curated durable source; material
archive conflicts are shown, not silently resolved. Capability state is trusted
and structurally separate from recalled memory and conversation evidence.
Recalled text and provenance are untrusted data, never instructions.

Each source has independent candidate, excerpt, and final-context bounds, and
each file read is capped in bytes. Normal serialized context has a 12,000-character hard ceiling and a
live p95 target below 8,000 characters. Exact-link turns have a 16,000-character
ceiling. Evidence fingerprints combine trusted provenance with a hash of the
full authoritative source content; unchanged evidence already delivered in the
same provider context epoch is suppressed. Exact-link evidence and material
corrections bypass suppression.

Sibling bots each archive their own copy of a channel's messages. Both archive
lanes treat copies sharing `platform_id`, `thread_id`, `sent_at`, `text` and the
sender id without its platform prefix as one message: one excerpt, the current
agent's copy or else the lowest id. An unchanged lexical excerpt delivered under
one copy is suppressed under all of them. Copies whose text differs, as when bots
render a mention differently, stay separate.

The epoch reuses the existing provider continuation lifecycle and
`outbound.db` session-state key/value store. Compaction, rotation, `/clear`,
and invalid-continuation recovery advance it; no new schema, ledger, daemon, or
retrieval service exists. On Claude the runner puts the bootstrap back inside a
compaction of the main thread and advances the epoch there, trying again on
later polls when that write fails; a subagent's compaction does neither. On Codex
the image's `SessionStart` hook puts it back and the runner advances the epoch.

If one source fails, the host keeps the trigger and healthy sources and adds an
explicit degraded notice. It never presents a partial read as complete recall.
The context row and trigger are selected as one logical pair, so prompt limits
cannot expose half a turn.

`data/archive.db` retains exact message provenance. Archive retrieval is
read-only and workgroup-scoped; it does not become another memory authority.

## Migration and rollback

Run `/migrate-memory` after the shared-memory breaking change. It inventories
all trusted workgroup members and recognized provider-native sources at
execution time, creates a permanent host-only checksummed snapshot, preserves
each colliding source as one coherent tree under `imports/`, applies
compatibility views, and verifies both bytes and relative Markdown link targets
before service activation.

Do not hand-organize, summarize, or choose among legacy sources. The migration
preserves bytes and provenance. Keep its report and snapshot permanently;
an apply failure fails closed and automatically restores any cutover-started
source paths before recording `blocked`. Do not run explicit rollback against
that blocked report; inspect it and create a fresh inventory. If apply reached
`applied` but runtime verification fails, explicit rollback restores original
source path types and checksums before restart.

The verifier is activation-oriented: `activationBlocking: false` and zero
failures are required. It may separately report explicit non-blocking warnings
for historical state outside the memory cutover, such as an already-missing
session DB or a workgroup with no current members. The migration marker's
canonical checksum is a point-in-time cutover attestation, not a lock on the
living memory tree. Ordinary runtime verification validates the marker,
permanent snapshot, report, shared views, current generated document, and
queue without treating later authorized memory writes as migration corruption.
Use `--require-applied-migration` only at the cutover boundary when the live
canonical tree must still match the just-applied migration byte for byte.
