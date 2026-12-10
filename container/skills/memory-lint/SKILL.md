---
name: memory-lint
description: Check the workgroup memory tree for what to fix. It reports a root index.md too big to inject whole, index links to missing files, Markdown files no link path from index.md reaches, byte-identical files, and preference file findings. Use when asked to lint or tidy memory, after reorganizing it, or when a scheduled task says to run it. Read-only and deterministic; it never edits.
---

# Memory lint

```bash
node /app/skills/memory-lint/memory-lint.mjs /workspace/workgroup/memory
```

It prints counts, then up to 50 paths per finding, relative to the memory root.
Add `--json` for every path. It never prints file content. Exit 0 means clean,
1 means findings, and 2 means it could not run (the reason is on stderr).

It reads memory the way you do, as raw text, not as rendered Markdown, so a
path inside a code block or a quote counts. What each finding means and the
usual fix:

- **Missing root `index.md`.** Nothing maps the tree into a fresh context.
  Write one that links what the tree holds.
- **Root `index.md` over 2,500 bytes.** Past that size at least one way of
  injecting it into a fresh context cuts it: the host keeps 2,500 characters
  and the runner's fallback 2,500 bytes. Links past the cut are invisible until
  the file is read, and `write_memory_file` refuses any write that leaves the
  root past the cap. Move detail into linked files and keep the map short.
- **Index link to a missing path.** An `index.md` link `](…)` to a `.md` path
  or a folder that does not exist. Point it at the right file, or remove it.
- **Unreachable file.** No chain of references from the root `index.md`
  reaches it. A chain may pass through any file. A reference is any path in
  the raw text ending in `.md` (or a folder path ending in `/`, which reaches
  that folder's `index.md`) that names something in the tree, relative to the
  citing file or to the memory root. Link the file from the right index, or
  delete it if it is obsolete. Files directly under `preferences/` are exempt.
  Files under any folder named `imports`, `imported`, `generated` or
  `node_modules`, at any depth, are exempt from every finding and only counted
  per folder: never link, move or delete them as a lint fix.
- **Byte-identical files.** Keep one, and point links at it.
- **Preference file findings.** A file directly under
  `preferences/` reaches a person only through one bare
  `ids: [<platform id>, …]` line in its leading frontmatter, beside any other
  keys. This one declares no usable ids, only quoted ones (probably a slip: a
  quote is kept as part of the id, so they match only a sender whose id has
  the quotes), or only ids another preference file also declares (an id
  two files declare is ignored for both), or is not named `<stem>.md`. An
  idless `preferences/index.md` is the folder's map and is not flagged. Keep
  one file per person: merge that person's notes into the file that carries
  their `ids:`, never stamp the same id on a second file. Move a note that is
  not one person's preferences out of `preferences/`. Adding an id you have
  not seen in the conversation archive is a judgment for whoever asked for the
  lint.

Make every fix with `write_memory_file`. The lint changes nothing itself.
The operator can link every unreachable file at once on the host
(`container/skills/memory-lint/memory-repair.mjs`, by hand after a backup,
with `--apply --split-root` for an over-cap root); nothing runs it
automatically. Link a few yourself, and for many, or an over-cap root, say so
to whoever asked for the lint. Fix
what you are sure of. A fix that needs a judgment about content, such as
deleting a file or merging facts, goes to whoever asked for the lint.

Run from the host (operator), the same script takes the host path:
`node container/skills/memory-lint/memory-lint.mjs data/workgroups/<workgroup-id>/memory`.
