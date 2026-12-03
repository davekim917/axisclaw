---
name: customize
description: Add new capabilities or modify NanoClaw behavior. Use when user wants to add channels (Telegram, Slack, email input), change triggers, add integrations, modify the router, or make any other customizations. This is an interactive skill that asks questions to understand what the user wants.
---

# NanoClaw Customization

This skill helps users add capabilities or modify behavior. Use AskUserQuestion to understand what they want before making changes.

## Workflow

1. **Understand the request** — Ask clarifying questions.
2. **Prefer a dedicated skill** — If a skill covers the request, invoke it instead of editing core by hand:
   - Channels: `/add-telegram`, `/add-slack`, `/add-discord`, `/add-whatsapp`, `/add-signal`, `/add-imessage`, and the rest of the `/add-<channel>` family.
   - Wiring channels to agents and isolation levels: `/manage-channels`.
   - Container directory access: `/manage-mounts`.
   - Agent providers (non-default): `/add-opencode`, `/add-codex`, `/add-ollama-provider`.
   - Integrations as MCP tools: `/add-gmail-tool`, `/add-gcal-tool`, `/add-ollama-tool`, etc.
3. **Plan the changes** — Identify the v2 surface the change belongs to (entity model in the central DB, per-agent-group container config or instructions, workgroup memory canon, or core code). For a scheduled, event-driven, continuation, or recovery workflow, read `docs/workflow-automation.md` before choosing a trigger.
4. **Implement** — Make the change on the right surface.
5. **Verify directly** — Run the build and relevant tests yourself, and ask for explicit human approval before restarting the live service.

## Entity Model

Customizations route through the v2 entity model: users → messaging groups → agent groups → sessions. A messaging group is one chat/channel on one platform; an agent group holds the workspace, personality, and container config; a wiring links a messaging group to an agent group with a session mode and trigger rules. Inspect and edit all of this with the `ncl` admin CLI. See `docs/isolation-model.md` for the three isolation levels.

## Key Files

| File                                       | Purpose                                                                                                                      |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `src/index.ts`                             | Entry point: init DB, migrations, channel adapters, delivery polls, sweep, shutdown                                          |
| `src/router.ts`                            | Inbound routing: messaging group → agent group → session → `inbound.db` → wake                                               |
| `src/delivery.ts`                          | Polls `outbound.db`, delivers via adapter, handles system actions                                                            |
| `src/session-manager.ts`                   | Resolves sessions; opens `inbound.db` / `outbound.db`; heartbeat path                                                        |
| `src/container-runner.ts`                  | Spawns per-agent-group containers with session DB + outbox mounts, OneCLI `ensureAgent`                                      |
| `src/channels/`                            | Channel adapter infra (registry, Chat SDK bridge); specific adapters install from the `channels` branch                      |
| `src/config.ts`                            | Process-level config (assistant name, paths, timeouts) read from `.env`                                                      |
| `data/v2.db`                               | Central DB: users, roles, agent_groups, messaging_groups, wirings, container_configs                                         |
| `data/v2-sessions/<session>/`              | Per-session `inbound.db` (host→container) + `outbound.db` (container→host)                                                   |
| `groups/<folder>/standing-instructions.md` | Provider-neutral role/persona source composed into generated `CLAUDE.md` and `AGENTS.md` for default agent surfaces at spawn |
| `groups/<folder>/container.json`           | Authoritative per-group runtime config; `ncl groups config update` keeps its DB projection in sync                           |
| `data/workgroups/<workgroup-id>/memory/`   | Canonical Markdown memory shared by every sibling in the workgroup                                                           |

For ad-hoc DB queries, use `pnpm exec tsx scripts/q.ts <db> "<sql>"`.

## Common Customization Patterns

### Adding a New Input Channel (e.g., Telegram, Slack, Email)

Questions to ask:

- Which channel? (Telegram, Slack, Discord, WhatsApp, Signal, email, etc.)
- Should this channel reach an existing agent group or a new one?
- What isolation level — share an agent group with other channels, or keep it separate?
- Same trigger rules as other channels on that agent group, or different?

Implementation:

1. Before invoking a channel install skill whose steps restart the service (for example `/add-telegram`, which includes a `setup/lib/restart.sh` step before pairing and on troubleshooting retry), verify the owning service and its stop settings — on Linux, check the loaded systemd unit and manager (`WorkingDirectory`, `ExecStart`, `FragmentPath`, `ExecStop`, `KillMode`) and verify container-preserving stop settings; on macOS, verify the checkout's launchd plist (`~/Library/LaunchAgents/$(launchd_label).plist`, after `source setup/lib/install-slug.sh`) — and obtain explicit human approval **ahead** of running the skill. When executing the installer (including on any troubleshooting retry), **substitute** the approved restart command at the installer's restart step (after build and before pairing) **instead of running `setup/lib/restart.sh`**: on Linux, run the exact-manager command (`sudo systemctl restart <identified-unit>.service` or `systemctl --user restart <identified-unit>.service`, avoiding `setup/lib/restart.sh` which derives its own unit name and tries the user manager first); on macOS, run `source setup/lib/install-slug.sh && (launchctl unload ~/Library/LaunchAgents/$(launchd_label).plist 2>/dev/null || true; launchctl load ~/Library/LaunchAgents/$(launchd_label).plist)`; in both cases then wait for `data/ncl.sock`.
2. Run the matching install skill (`/add-telegram`, `/add-slack`, …) with that restart substitution applied. It fetches the adapter from the `channels` branch, wires the registration import, installs the pinned package, and builds.
3. Run `/manage-channels` (or use `ncl messaging-groups` + `ncl wirings`) to create the messaging group, choose the isolation level, and wire it to an agent group with a session mode and trigger rules.

### Adding a New MCP Integration

Questions to ask:

- What service? (Calendar, Notion, database, etc.)
- What operations are needed? (read, write, both)
- Which agent group should have access?

Implementation:

- If an `/add-<service>-tool` skill exists (e.g. `/add-gmail-tool`, `/add-gcal-tool`), run it — it wires the MCP server and routes credentials through OneCLI so no raw keys reach the container.
- Otherwise wire the MCP server into the agent group's container config: `ncl groups config add-mcp-server --id <group-id> --name <name> --command <cmd> [--args <json-array>] [--env <json-object>]`. Changes take effect on the next container spawn; if an immediate restart is needed, get explicit human approval before running `ncl groups restart --id <group-id>` from the host (it targets running containers in that group, stopping active sessions and resolved pending survivors while leaving unresolved pending survivors untouched). From inside a container the agent uses the `add_mcp_server` self-mod tool, which requires one admin approval.

### Changing Assistant Behavior

Questions to ask:

- What aspect? (persona, response style, instructions)
- Apply to one agent group or several?

Implementation:

- Role, persona, and standing instructions live in one file, `groups/<folder>/standing-instructions.md`. `CLAUDE.md` and `AGENTS.md` are generated at spawn for default agent surfaces; edit the source, not either generated file.
- Durable facts, decisions, and knowledge live in the workgroup memory canon.
  Use `write_memory_file` for ordinary agent edits; do not put memory into
  `CLAUDE.md` or `standing-instructions.md`. Use `/migrate-memory` for legacy stores.
- Container runtime behavior (provider, model, packages, MCP servers) is authored in `groups/<folder>/container.json`; use `ncl groups config get/update --id <group-id>` so the central projection and authoritative file remain synchronized.

### Adding New Commands

Questions to ask:

- What should the command do?
- Which agent group(s)?
- Does it need new MCP tools?

Implementation:

- The agent interprets requests naturally — add standing behavior to the group's `standing-instructions.md`, not generated `CLAUDE.md`.
- For routing or trigger changes (which messages wake which agent group), update the wiring's trigger rules: `ncl wirings update --id <wiring-id> ...`.

### Adding Workflow Automation

For a recurring monitor, event-triggered handler, continuation, or recovery wake, read [Workflow automation](../../../docs/workflow-automation.md).

1. Use deterministic observation only when it can establish quiet state; requested briefings, research, planning reviews, and full campaigns may be explicit reasoning jobs.
2. Keep pending and completed work durable, inspect prior effects before retrying, and use the existing claim or atomic state mechanism for each effect identity.
3. Before adding a series, compare active workflows by owner, cadence, and purpose. A host-side script is an operator-only `--script-host` choice, never a template default.
4. Verify quiet, material change, pending work, failure/recovery, and duplicate delivery before enabling; capture receipts before claiming saved model turns or host spawns.

### Changing Deployment

Questions to ask:

- Target platform? (Linux server, different Mac)
- Service manager? (launchd, systemd)

Implementation:

1. Create the appropriate service files.
2. Update paths in `.env` / config.
3. Provide setup instructions.

## After Changes

Run build and verification commands directly from the NanoClaw project root — don't tell the user to run them. Before restarting, identify which systemd unit and manager own this checkout (`setup` installs per-checkout `nanoclaw-v2-<slug>.service` in the user manager for non-root installs or the system manager for root installs; some deployments run a fixed system unit such as `nanoclaw-v2.service` instead of a per-checkout unit), verify that container-preserving stop settings remain intact (`KillMode=process` with no `ExecStop` on setup-generated units, or `KillMode=mixed` and an empty `ExecStop` on fixed units with a container-survival drop-in — when live containers should survive restart), and get explicit human approval before restarting the identified service.

```bash
# Rebuild directly
pnpm run build

# Linux — list active units in both managers and verify the loaded unit that owns
# this checkout and its stop behavior (inspect loaded state via `show`, not on-disk
# `cat` or env-derived slugs):
systemctl list-units 'nanoclaw*' --all
systemctl --user list-units 'nanoclaw*' --all 2>/dev/null || true
systemctl show <unit>.service -p WorkingDirectory -p ExecStart -p FragmentPath -p ExecStop -p KillMode
systemctl --user show <unit>.service -p WorkingDirectory -p ExecStart -p FragmentPath -p ExecStop -p KillMode

# Stop without restarting if WorkingDirectory/ExecStart do not match this checkout,
# or if live containers should survive restart and ExecStop is non-empty or KillMode
# is neither `process` (setup-generated unit) nor `mixed` (fixed-unit survival drop-in).

# Restart ONLY the verified, explicitly human-approved unit in its owning manager:
# System-manager unit (for example a fixed nanoclaw-v2.service or a root setup-managed unit):
sudo systemctl restart <identified-unit>.service
# User-manager unit (non-root setup-managed unit):
systemctl --user restart <identified-unit>.service

# macOS (after explicit human approval):
source setup/lib/install-slug.sh
launchctl unload ~/Library/LaunchAgents/$(launchd_label).plist 2>/dev/null || true
launchctl load ~/Library/LaunchAgents/$(launchd_label).plist
```

## Example Interaction

User: "Add Telegram as an input channel"

1. Verify the owning service before running `/add-telegram`: on Linux, inspect the loaded systemd unit and owning manager for this checkout (`WorkingDirectory`, `ExecStart`, `FragmentPath`, `ExecStop`, `KillMode`) and verify its container-preserving stop settings (`KillMode=process` with empty `ExecStop` on a setup-generated unit, or `KillMode=mixed` with empty `ExecStop` on a fixed-unit survival drop-in when live containers should survive restart); on macOS, verify `~/Library/LaunchAgents/$(launchd_label).plist` (after `source setup/lib/install-slug.sh`). Obtain explicit human approval **before** running `/add-telegram` — noting that `/add-telegram` requires a service restart after build and before pairing.
2. Run `/add-telegram` to install the adapter, wire its registration, and build; at the installer's restart step (after build and before pairing, and on any troubleshooting retry), **substitute** the approved restart command **instead of running `setup/lib/restart.sh`** — on Linux, `sudo systemctl restart <identified-unit>.service` or `systemctl --user restart <identified-unit>.service` (avoiding `setup/lib/restart.sh`, which derives its own unit name and tries the user manager first, potentially restarting a same-named user unit even when approval named a system unit); on macOS, `source setup/lib/install-slug.sh && (launchctl unload ~/Library/LaunchAgents/$(launchd_label).plist 2>/dev/null || true; launchctl load ~/Library/LaunchAgents/$(launchd_label).plist)` — then wait for `data/ncl.sock` and complete pairing.
3. Ask: "Should Telegram reach an existing agent group, or a new one?"
4. Ask: "Share an agent group with your other channels, or keep Telegram separate?"
5. Run `/manage-channels` (or `ncl messaging-groups create` + `ncl wirings create`) to create the messaging group and wire it to the chosen agent group with a session mode and trigger rules.
6. Run the build, wiring checks, and adapter registration tests directly, ask the user only for Telegram-side input (bot token, pairing code, or sending a live test message), and get explicit human approval before any subsequent restart of the verified unit.
