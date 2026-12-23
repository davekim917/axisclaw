---
feature: vendor-packs
rank: 11
mcp_tools: []
skills: [diagram-design, emil, estuary, remotion, stitch-design]
---

# Vendor packs

**Triggered by:** a request a vendor's guides cover: a data pipeline in Estuary, a diagram, a video, interface polish. The agent's skill list has one entry for the vendor's whole pack (`packs` in `data/plugin-scopes.json`), and that entry says which file of the pack to open.

**Success looks like:** the agent loads the entry, then reads the matching guide under `/workspace/plugins/<pack>/` before it does the work.

**Observe it:**
- The session transcript: a Skill call for the entry, then a read of a path under `/workspace/plugins/<pack>/`.
- The first `skill_listing` record of the session: one line for the pack and none of its own skills.

**Verify:** not covered by the probe; ask a test group for an Estuary capture and read the transcript.
