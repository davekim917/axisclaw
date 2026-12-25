---
feature: approval-gate
rank: 7
mcp_tools: []
skills: []
---

# Approval gates

**Triggered by:** an agent action the guard holds: a destructive command, an outbound send, a production change or a gated shell command.

**Success looks like:** an approval card reaches an approver; approving runs the action once, denying refuses it, and the agent is told either way. An email card without a file stays open for 72 hours after its command stopped waiting; a yes then lets that agent session send exactly that email once within 24 hours.

**Observe it:**
- `messages_out`: `kind = 'system'` with `action` `request_destructive_gate`, `request_send_gate`, `request_prod_gate` or `request_bash_gate`.
- `pending_approvals` (central): the card, its status and who resolved it.

**Verify:** not covered by the probe; a test group has no approver wired.
