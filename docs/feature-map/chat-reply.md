---
feature: chat-reply
rank: 3
mcp_tools: [send_message, edit_message, add_reaction, send_card]
skills: [communication]
---

# Chat reply

**Triggered by:** a person posts in a wired channel or thread (or DMs the bot) and the wiring's engage rule matches (a mention, a pattern, or a sticky thread).

**Success looks like:** the agent's answer lands in the same thread, from the agent's own bot, within the turn.

**Observe it:**
- `messages_in` (session `inbound.db`): the human message, `kind = 'chat-sdk'`.
- `messages_out` (session `outbound.db`): the reply, `kind = 'chat'`, `in_reply_to` = the inbound id.
- `delivered` (session `inbound.db`): `status = 'delivered'` and the platform message id for that reply. After the last try fails it is `failed` with the error, and `messages_in` gets a `delivery-failed-<outbound id>` note that wakes the agent.
- `turn_usage` (central `data/v2.db`): one row per model, `trigger = 'human'`, with provider and model.

**Verify:** `pnpm exec tsx scripts/fleet-probe.ts --group fleet-probe-<provider>` runs this path end to end on a test group, through `routeInbound` on the CLI channel. It does not cover a platform adapter's inbound or a platform post: for those, `logs/post-deploy-inbound.json` has the per-platform verdict.
