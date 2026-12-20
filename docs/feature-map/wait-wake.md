---
feature: wait-wake
rank: 6
mcp_tools: [wait, continue_work, cancel_continuation]
skills: []
---

# Wait and wake in the same thread

**Triggered by:** the agent calling `wait` ("check CI in 15 minutes") during a turn. `continue_work` is the immediate-continuation sibling; it is recorded in `session_state`, not as a wake row.

**Success looks like:** at the set time the agent wakes in the same thread with its context and carries on, without anyone posting.

**Observe it:**
- `messages_out`: `kind = 'system'`, `action = 'schedule_wake'`.
- `messages_in`: the wake row the host writes; its turn has `trigger = 'on_wake'` in `turn_usage`.

**Verify:** `scripts/fleet-probe.ts --group <test group> --expect-tool schedule_wake --text "Call wait with minutes 1, then reply."` proves the request; the wake itself fires after the probe returns.
