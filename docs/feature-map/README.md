# Fleet feature map

One file per user-facing fleet capability, written from the user's side: how it is triggered (a Slack message, a
scheduled task), what success looks like, where to observe it (a table, a row kind, a card), and how to verify it.
It is the checklist for "agent X didn't do Y": find the capability, read where it leaves a record, and look there
before reading logs. `scripts/fleet-probe.ts` exercises chat-reply end to end; the **Verify** line of each entry
says whether the probe covers it and with which `--expect-tool`.

## Format

Each entry has frontmatter naming what it covers:

```yaml
feature: <slug>             # the file name without .md
rank: <n>                   # order by use, below
mcp_tools: [<tool>, ...]    # MCP tools registered in container/agent-runner/src/mcp-tools
skills: [<skill>, ...]      # directories under container/skills
```

and four sections: **Triggered by**, **Success looks like**, **Observe it**, **Verify**.

## Coverage

The `feature-map` check in `scripts/hygiene/run.ts` (run on every PR) reads the runner's MCP tool registrations and
`container/skills/`, and fails when one of them is named by no entry and is not in [unmapped.json](unmapped.json).
That ledger holds what existed when the map was started and only shrinks: the check fails on a name there that an
entry now maps or that no longer exists, and on a list longer than its `max`. A new tool or skill therefore lands with
an entry; when you map a ledger name, remove it and lower `max`.
Host skills (`.claude/skills/`) are operator tooling, not fleet capabilities, and are out of scope.

## Ranking

`rank` orders the entries by recorded use on this install. The ranking, its measure and window, and the read-only
script that reruns it against an install's `data/` live in `usage/` beside this map; they record this deployment, so
the public export leaves them out. Re-rank when the map is next extended.
