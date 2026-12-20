---
feature: live-status
rank: 1
mcp_tools: [update_task_list]
skills: []
---

# Live status and task list

**Triggered by:** any turn. The runner posts status while it works; the agent keeps a task list with `update_task_list` on longer work.

**Success looks like:** the thread shows the agent is working and, for multi-step work, a task list card whose items tick off, and neither is mistaken for the answer.

**Observe it:**
- `messages_out`: `kind = 'status'` (runner progress), `kind = 'work_log'`, `kind = 'task_list'` (the card, edited in place).
- `delivered`: the task list's platform message id; later edits reuse it.

**Verify:** `scripts/fleet-probe.ts --group <test group> --expect-tool task_list --text "Call update_task_list with two items, then reply."`
