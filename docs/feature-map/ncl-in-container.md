---
feature: ncl-in-container
rank: 2
mcp_tools: []
skills: []
---

# `ncl` from inside a container

**Triggered by:** an agent running `ncl …` in its shell during a turn (read its own config, list its sessions, create a task, ask for a change that needs approval).

**Success looks like:** an open command answers in the same turn; an approval-gated one puts an approval card in front of an admin and the agent is told the outcome.

**Observe it:**
- `messages_out`: `kind = 'system'`, `action = 'cli_request'` for each call.
- `cli_request_executions` (central): the host's at-most-once ledger of each request and the response it returned.
- `pending_approvals` (central): `action = 'cli_command'` for a held one.

**Verify:** `scripts/fleet-probe.ts --group <test group> --expect-tool cli_request --text "Run ncl groups config get and reply."`
