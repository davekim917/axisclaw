---
feature: approval-gate
rank: 7
mcp_tools: []
skills: []
---

# Approval gates

**Triggered by:** an agent action the guard holds: a destructive command, an outbound send, a production change or a gated shell command.

**Success looks like:** an approval card reaches an approver; approving runs the action once, denying refuses it, and the agent is told either way.

**Observe it:**
- `messages_out`: `kind = 'system'` with `action` `request_destructive_gate`, `request_send_gate`, `request_prod_gate` or `request_bash_gate`.
- `pending_approvals` (central): the card, its status and who resolved it.

**Verify:** not covered by the probe; a test group has no approver wired.
