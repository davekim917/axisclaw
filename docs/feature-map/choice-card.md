---
feature: choice-card
rank: 10
mcp_tools: [request_choice, ask_user_question]
skills: []
---

# Choice card

**Triggered by:** the agent asking the person to pick from options.

**Success looks like:** a card with buttons appears in the thread; a click reaches the agent as the answer.

**Observe it:**
- `messages_out`: `kind = 'system'`, `action = 'request_choice'`, or `kind = 'chat-sdk'` with `type = 'ask_question'`.
- `pending_approvals` (central) holds the open card; `choice_receipts` (central) records the value it resolved to and who clicked.

**Verify:** `scripts/fleet-probe.ts --group <test group> --expect-tool request_choice --text "Offer a choice between A and B with request_choice."` proves the request; nobody clicks on the CLI channel.
