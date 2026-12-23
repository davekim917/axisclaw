---
feature: scheduled-task
rank: 4
mcp_tools: [report_problem]
skills: []
---

# Scheduled task

**Triggered by:** a task created with `ncl tasks create`, by the operator or by an agent firing on its schedule.

**Success looks like:** the task's turn runs at the scheduled time in its own task session and posts its result where the task routes it.

A run stopped by something only a person can fix says so in the conversation the task came from. With no such conversation, or when muted, it calls `report_problem`, and the operator gets a direct message naming the job, at most once a day.

**Observe it:**
- `messages_in` of the task session: `kind = 'task'` rows; `status` moves from `pending` to `completed`.
- `messages_out`: `kind = 'task_log'` rows for the run.
- `turn_usage`: `trigger = 'scheduled'`.
- `task_run_outcomes` (central): one row per run summary, with whether the provider reported an error and the model that ran.
- `messages_out`: a `kind = 'system'` row whose `action` is `report_problem` for a blocked run.
- `ncl tasks list` shows the next run.

**Verify:** not covered by the probe. Create a one-shot task on a test group and read its `task_run_outcomes` row.
