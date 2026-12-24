---
feature: approved-run
rank: 9
mcp_tools: [propose_run, propose_render_change, propose_migration, render_env_read]
skills: [onecli-gateway]
---

# Approved run

**Triggered by:** the agent proposing a host command, a Render change, a migration or an environment read that needs credentials it does not hold.

**Success looks like:** the host runs the exact request once with the vaulted credential and the agent gets the output. A request that can't be undone, gives access or costs money first waits for the owner's card.

**Observe it:**

- `messages_out`: `kind = 'system'`, `action = 'request_approved_run'` or `'request_render_env_read'`.
- `pending_approvals` (central): the card and its resolution.
- [docs/approved-run.md](../approved-run.md) for the full flow.

**Verify:** not covered by the probe; a test group holds no credentials.
