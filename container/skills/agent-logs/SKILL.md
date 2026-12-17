---
name: agent-logs
description: Harvest public-safe engineering lessons from the fleet's own records into a shared log, one entry per lesson. Use when a scheduled agent-logs task fires (daily, weekly, monthly or yearly), or when asked to draft or fix agent-logs entries. Drafts only; a host gate publishes.
---

# Agent logs

You draft lessons; you never commit or push them. Your task prompt names the
source repositories, the log repository and your outbox folder. The log
repository is private, a buffer for a person to review: nothing in it goes
public without the operator. At each fire, before you wake, a host gate reads
every entry file in the outbox and checks them all. It publishes them to the
log repository only when every one passes and the operator has armed it. The
host never changes the outbox; you own it. Your wake data says what happened:

- `published`: those entries are live. Delete each from the outbox only if
  its file's sha256 (`sha256sum`) still matches the one given, since a newer
  draft under the same name has not been published.
- `waiting`: entries that passed, with their text, waiting for arming or for
  a held entry to be fixed. Leave them in place.
- `held`: each `{entry, field, rule}` is a refusal. The gate publishes
  nothing while anything is held. Queue the fix under a new name (step 5)
  and delete the held file, or just delete it to withdraw it.
- `skipped`: outbox items the gate did not read, such as a bad name, a link,
  a folder or an empty file. Remove or rename them.

## Each fire

1. **Sources.** Use only the fleet's engineering records in the repositories
   your prompt names: merged pull requests and their review notes, and closed
   issues. Cover your span: the day for a daily run, the week, month or year
   for the others. Never use a client workgroup's memory, chats, files or
   data, even if you can read them.
2. **Pick.** A lesson is worth sharing when another team building with agents
   would change what they do after reading it. A daily run takes what one
   day's work taught. Weekly, monthly and yearly runs look for what only
   shows as a pattern: the same failure in several places, or a design that
   changed twice. Read the log repository's month files and the `waiting`
   entries first, and never repeat or restate one. Zero entries is a normal
   result.
3. **Draft.** Write each lesson outside the outbox, in this exact format, one
   line per paragraph. The gate refuses anything else:

   ```markdown
   ## 2026-01-31 · week · One-line title

   **What happened:** one paragraph.

   **What changed:** one paragraph.

   **Lesson:** one paragraph, written as a general lesson.
   ```

   The date is today's date and the span is your cadence. Write for a
   stranger, in plain text. The gate refuses all of these:
   - any number, in digits or words ("forty", "percent"), including counts,
     versions and PR or issue numbers. Write "a few" or "most";
   - any `@`, and any character outside plain ASCII in the title and paragraphs:
     straight quotes and a plain hyphen only, no curly quotes or long dashes;
   - code-shaped text: backticks, `snake_case`, `dotted.names`, `a/b` paths,
     camelCase and brackets;
   - a capitalized word that does not start a sentence, and an abbreviation
     that is not a common technical one, unless it is a public product name the
     operator has listed. Prefer the generic term, such as "the chat
     platform" or "the warehouse";
   - any company, client, person, channel, repository or agent name the
     install knows.

   The gate catches only names the install knows and patterns it can see.
   Write every person, company, client, system, table and metric in generic
   terms even when the gate would let the name through.

4. **Read.** Give each draft to a fresh-context sub-agent, with only the entry
   text and this question: "Could anything here identify a company, client,
   person, internal system, table, metric or figure from work, or let a reader
   infer one? Answer PASS or HOLD, with the phrase." Rewrite until it answers
   PASS, or drop the draft. Nothing the reader has not passed goes in the
   outbox, because the next fire may publish it.
5. **Queue.** Move each passing draft into the outbox as
   `<date>-<span>-<slug>-<rev>.md` in lowercase, where `<rev>` is a number
   no file of that slug has used yet. Never reuse or overwrite a name. Write
   it under a dot-name there, then rename it.
6. **Report.** In one short message, give what you queued (titles only),
   what the gate held and how you fixed it, or that there was nothing new.
