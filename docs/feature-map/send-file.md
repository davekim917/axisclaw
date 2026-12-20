---
feature: send-file
rank: 8
mcp_tools: [send_file, save_generated_image]
skills: []
---

# Send a file

**Triggered by:** the agent attaching a file it made (a report, chart, image) to its reply.

**Success looks like:** the file appears as an attachment in the thread.

**Observe it:**
- `messages_out`: `kind = 'chat'` with a `files` array in `content`.
- `delivered`: `status = 'delivered'` for that row. A delivery that keeps failing is counted in `delivery_attempts` (central) until the host gives up on it.

**Verify:** the probe's CLI channel posts nowhere, so an attachment is only recorded, not uploaded. Check a real thread's `delivered` row.
