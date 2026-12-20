---
name: agent-logs
description: Harvest the lessons the fleet's own records teach - engineering history, workgroup memory and analytics verification rounds, and the host's memory notes - as failure modes, their root causes, the fixes and the guards that keep them fixed, into the operator's private log we build the next harness, review loop, analytics deliverable or audit tool from. Use when a scheduled agent-logs task fires (daily, weekly, monthly or yearly), or when asked to draft or fix agent-logs entries. Drafts only; a host gate publishes.
---

# Agent logs

You draft lessons; you never commit or push them. The log repository is the
operator's private knowledge base: harnesses, review loops, verification,
agent accuracy (analytics above all), data modeling, agent builds and audit
tools. It is never public, and the host refuses to publish to it unless it
is private. At each fire, before you wake, a host gate reads every entry file
in your outbox (your task prompt names it and the log repository) and checks
them all. It publishes them only when every one passes and the operator has
armed it. The host never changes the outbox; you own it. Your wake data says
what happened:

- `harvest.sources`: what you harvest, which records of each. This list wins
  over any list in your prompt. Three kinds:
  - `repository`: `merged-pull-requests`, `review-notes` (the repository's
    `docs/review-notes`), `closed-issues`, `skill-history` (the git history
    of each skill file, read for why each rule was added).
  - `workgroup`: records under that workgroup's read-only mount,
    `/workspace/extra/work/<workgroup>/`. `memory`: `memory/`, including
    `memory/methods/`. `analytics-verify`: the verification rounds in
    deliverable folders under `files/` (`verify-r<N>.md` verifier reports,
    `claims*.json` ledgers, `changed-*` diffs, receipts); read what the
    verifier kept catching and why it took rounds. `review-notes`:
    `docs/review-notes/` in each checkout under `repositories/`.
  - `hostMemory`: the host's memory notes of those kinds (`feedback`,
    `project`, `hub`). They are mounted nowhere; the host hands in the ones
    that changed since the last fire as `harvest.bundle.files`, oldest first.
    A note holding anything credential-shaped is never handed in: it is named
    in `withheld`. `remaining` counts notes left for the next fire. Each
    note is handed in once, so harvest the bundle at every fire, whatever your
    cadence. `harvest.bundleError` means the host handed in no notes this
    fire; say so in your report.
- `harvest.areas`: the only area names an entry may use.
- `published`: those entries are live. Delete each from the outbox only if
  its file's sha256 (`sha256sum`) still matches the one given, since a newer
  draft under the same name has not been published.
- `waiting`: entries that passed, with their text, waiting for arming or for
  a held entry to be fixed. Leave them in place.
- `held`: each `{entry, field, rule}` is a refusal. The gate publishes
  nothing while anything is held. Queue the fix under a new name (step 5)
  and delete the held file, or just delete it to withdraw it. `format`
  (no field) means the file is not exactly step 3's template: a missing or
  extra paragraph, an area not on the list, or a `backfill` span. Redraft it
  in the template and run it through steps 4 and 5 again.
  `replaces-unknown` means a Replaces id names no published entry, and
  `replaces-ambiguous` one that several share; `duplicate-id` means another
  entry has the same date and title; `replaced` means a published entry
  already replaced this one, so delete it. The content rules are in step 3.
- `skipped`: outbox items the gate did not read, such as a bad name, a link,
  a folder or an empty file. Remove or rename them.

## Each fire

1. **Sources.** Only the records `harvest.sources` names, for your span: the
   day for a daily run, the week, month or year for the others (find changed
   files with `find <dir> -newermt <date>`), plus everything in
   `harvest.bundle`. In a workgroup mount read only the records named:
   never its chats, conversations, raw data exports, Slack threads, payloads
   or drafts. Read; never write there. A named workgroup path that does not
   exist is a finding: report it and skip that source, never look elsewhere.
2. **Pick.** Ask of each candidate: would this change how we build or check
   the next agent system, loop, analytics deliverable or audit tool? Keep it
   only if yes, and only if you can name all five parts below; a moral with
   no mechanism and no guard is not a lesson. Analytics accuracy and data
   modeling rank first: metric definitions, grain, joins and fan-out, tests
   and contracts, reconciliation and parity, and verifying an analytical
   claim. Read the log repository's `areas/README.md` (every published id
   and title, by area) and the `waiting` entries first, and never repeat
   one. A daily run takes what one day's work taught. Weekly, monthly and
   yearly runs look for what only shows as a pattern: the same failure in
   several places or workgroups, or a design that changed twice. When two or
   more published entries teach the same thing, write one stronger entry
   that merges them and name them on its Replaces line; the host removes
   them when it publishes yours. Zero entries is a normal result.
3. **Draft.** Write each lesson outside the outbox, in this exact format, one
   line per paragraph. The gate refuses anything else:

   ```markdown
   ## 2026-01-31 · week · One-line title

   **Areas:** verification, analytics accuracy

   **Failure mode:** what goes wrong, and how you would notice it.

   **Root cause:** why it happens.

   **Fix:** the mechanism that fixed it.

   **Guard:** the test, lint, check or gate that keeps it fixed.

   **Apply it:** a concrete rule for whoever builds the next similar system.

   **Replaces:** 2026-01-12-an-earlier-title, 2026-01-20-another-title
   ```

   The date is today's date and the span is your cadence (`backfill` is the
   host's alone). Areas are one to three of `harvest.areas`,
   comma-separated. The Replaces line is optional, only on a weekly, monthly
   or yearly entry, and lists ids from `areas/README.md` (an id is the
   entry's date and its title in lowercase, with every run of other
   characters turned into one hyphen). A merged entry needs its own new id:
   it may not name itself, and a replaced id never comes back. Each
   paragraph is plain ASCII and at most 800 characters.

   The log is private, so name what makes the lesson usable: the company or
   workgroup, the system, repository, model, table, column, metric or tool,
   and technique numbers (rounds, thresholds, check counts). The gate
   refuses, and `held` names the rule (and, in `detail`, the person's word
   or the kind of credential it saw):
   - `credential`: anything that may be a credential: a token, key,
     password, an authorization header, a secret-named setting beside any
     value, a URL with userinfo, a PEM marker, or a long opaque run. It is
     broad on purpose; describe the credential in words instead;
   - `person-name`: a person the install knows, by full name, given name,
     surname or handle.
     Name no person at all, the operator included: write "the operator",
     "the requester", "the finance lead";
   - `handle` and `scanner:email-address`: any `@`, so no email or handle;
   - `long-number`: nine or more digits in a run, which is a phone number or
     a row-level identifier;
   - `scanner:*`: a chat, workspace or vendor organization id, or a tenant
     URL;
   - `plain-text`: any character outside plain ASCII.

   The gate cannot see the rest, so you hold it yourself: no customer data
   (people, addresses, orders, rows), and no business figure (revenue,
   counts, rates from work) unless the number itself is the lesson; by
   default describe the pattern ("the total was off by the join's fan-out").

4. **Read.** Give each draft to a fresh-context sub-agent, with only the entry
   text and this question: "Does anything here hold a credential or token, a
   person's name, an email, phone number or street address, customer or
   row-level data, or a business figure that is not itself the lesson?
   Company, system, table and metric names are fine. Answer PASS or HOLD,
   with the phrase." Rewrite until it answers PASS, or drop the draft.
   Nothing the reader has not passed goes in the outbox, because the next
   fire may publish it.
5. **Queue.** Move each passing draft into the outbox as
   `<date>-<span>-<slug>-<rev>.md` in lowercase, where `<rev>` is a number
   no file of that slug has used yet. Never reuse or overwrite a name. Write
   it under a dot-name there, then rename it.
6. **Report.** In one short message, give what you queued (titles and areas
   only), what you merged, what the gate held and how you fixed it, a
   missing source path if any, or that there was nothing new.

## Outside use

The log is for the operator. Nothing from it goes anywhere else (a post, a
public tool or its docs, the public export) except through the host's
outbound step, which runs the strict public gate on the named entries and
writes them out only when every one passes:

```bash
pnpm exec tsx scripts/agent-logs/outbound.ts --out <new dir> --log-repo <checkout> --ids <id>,<id>
pnpm exec tsx scripts/agent-logs/outbound.ts --out <new dir> --entries <dir of rewritten entry files>
```

It prints `{passed, held}` and exits 2 while anything is held. It never
rewrites. For each held entry, write a new entry file that teaches the same
lesson with no company, client, person, internal system, table or metric
name and no figure from work (the public gate allows public tool, API and
test names, and refuses numbers, internal names and code-shaped text), have
a fresh-context reader ask whether anything could identify a company,
client, person or internal system, then run the `--entries` form. It runs
on the host only; from a container, ask the operator. Never copy text out of
the log any other way.
