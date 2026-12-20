---
feature: scheduled-task
rank: 4
mcp_tools: []
skills: []
---

# Scheduled task

**Triggered by:** a task created with `ncl tasks create`, by the operator or by an agent firing on its schedule.

**Success looks like:** the task's turn runs at the scheduled time in its own task session and posts its result where the task routes it.

**Observe it:**
- `messages_in` of the task session: `kind = 'task'` rows; `status` moves from `pending` to `completed`.
- `messages_out`: `kind = 'task_log'` rows for the run.
- `turn_usage`: `trigger = 'scheduled'`.
- `task_run_outcomes` (central): one row per run summary, with whether the provider reported an error and the model that ran.
- `ncl tasks list` shows the next run.

**Verify:** not covered by the probe. Create a one-shot task on a test group and read its `task_run_outcomes` row.
