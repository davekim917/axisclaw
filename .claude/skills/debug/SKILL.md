---
name: debug
description: Debug container agent issues. Use when things aren't working, container fails, authentication problems, or to understand how the container system works. Covers logs, session DBs, mounts, and common issues.
---

# NanoClaw Container Debugging

This guide covers debugging the containerized agent execution system.

## Architecture Overview

The host is a single Node process that orchestrates per-session agent containers. The two session DBs are the **sole** IO surface between host and container — there is no IPC, no file watcher, and no stdin piping.

```
Host (Node)                                Container (Bun, Linux VM)
──────────────────────────────────────────────────────────────────────
src/container-runner.ts                    container/agent-runner/src/
    │                                          │
    │ spawns one container per session          │ polls inbound.db for work,
    │ with the session folder mounted          │ calls the agent provider,
    │ at /workspace                            │ writes replies to outbound.db
    │                                          │
    ├── data/v2-sessions/<group>/<session>/ ──> /workspace
    │     ├── inbound.db   (host writes, container reads RO)
    │     ├── outbound.db  (container writes, host reads)
    │     └── .heartbeat   (container touches → /workspace/.heartbeat)
    ├── groups/<folder> ─────────────────────> /workspace/agent  (cwd)
    ├── <group>/.claude-shared ──────────────> /home/node/.claude
    └── agent-runner src + skills ───────────> /app/src, /app/skills
```

**Message flow:** host writes a row to `inbound.db` (`messages_in`) and wakes the container; the container's poll loop picks it up, runs the agent, and writes the reply to `outbound.db` (`messages_out`); the host's delivery poll reads `messages_out` and sends it through the channel adapter. See [docs/db.md](../../../docs/db.md) and [docs/db-session.md](../../../docs/db-session.md) for the full two-DB model.

**Container identity:** the container runs as user `node` with `HOME=/home/node`. Per-group Claude state (settings, session history) lives in `<group>/.claude-shared` on the host, mounted to `/home/node/.claude`.

## Log Locations

| Log | Location | Content |
|-----|----------|---------|
| **Host errors** | `logs/nanoclaw.error.log` | Delivery failures, crash-loop backoff, warnings — check this first |
| **Host app log** | `logs/nanoclaw.log` | Full routing chain: inbound routing, container spawn/exit, delivery |
| **Setup logs** | `logs/setup.log`, `logs/setup-steps/*.log` | Per-step install output (bootstrap, container, onecli, mounts, service) |
| **Session inbound** | `data/v2-sessions/<group>/<session>/inbound.db` (`messages_in`) | Did the message reach the container? |
| **Session outbound** | `data/v2-sessions/<group>/<session>/outbound.db` (`messages_out`) | Did the agent produce a reply? |

Containers run with `--rm`, so the container's own filesystem is gone after it exits. The host streams container **stderr** into `logs/nanoclaw.log` at debug level, tagged with `container=<group folder>`; raise the log level (below) to see it. If the agent silently failed inside an exited container, there is no persistent in-container log — reconstruct from the session DBs and the host log.

## Enabling Debug Logging

Set `LOG_LEVEL=debug` for verbose output, including streamed container stderr:

```bash
# For development
LOG_LEVEL=debug pnpm run dev

# For launchd service (macOS), add to plist EnvironmentVariables:
<key>LOG_LEVEL</key>
<string>debug</string>
# For systemd service (Linux), add to unit [Service] section:
# Environment=LOG_LEVEL=debug
```

Debug level shows full mount configurations, the container spawn command, and streamed container stderr lines.

## Inspecting Session DBs

The two session DBs are where the message flow lives. Use the in-tree query wrapper (it goes through the `better-sqlite3` dep that setup already installs, avoiding a dependency on the `sqlite3` CLI):

```bash
# List sessions and their agent group / messaging group from the central DB
pnpm exec tsx scripts/q.ts data/v2.db "SELECT id, agent_group_id, messaging_group_id, status, container_status, last_active FROM sessions"

# Or via the admin CLI
ncl sessions list

# Did the message reach the container? (inbound.db, host writes / container reads)
pnpm exec tsx scripts/q.ts data/v2-sessions/<group>/<session>/inbound.db \
  "SELECT seq, kind, status, timestamp FROM messages_in ORDER BY seq DESC LIMIT 10"

# Did the agent produce a reply? (outbound.db, container writes / host reads)
pnpm exec tsx scripts/q.ts data/v2-sessions/<group>/<session>/outbound.db \
  "SELECT seq, kind, timestamp FROM messages_out ORDER BY seq DESC LIMIT 10"

# Container-side processing status for each inbound message
pnpm exec tsx scripts/q.ts data/v2-sessions/<group>/<session>/outbound.db \
  "SELECT message_id, status, status_changed FROM processing_ack ORDER BY status_changed DESC LIMIT 10"
```

Reading the flow:
- `messages_in` has the message but no matching `messages_out` → the container never produced a reply (check `processing_ack`, then `logs/nanoclaw.log` for spawn/exit and container stderr).
- `messages_out` has a reply but the user never received it → a delivery problem (see issue 1 below).
- `messages_in` is empty → routing never reached this session (check the router log lines and the central wiring with `ncl wirings list`).

## Common Issues

### 1. "No adapter for channel type" / Messages silently lost (null platform_message_id)

**Symptom:** The bot stops replying. `logs/nanoclaw.error.log` shows repeated:
```
WARN No adapter for channel type channelType="telegram"
WARN No adapter for channel type channelType="signal"
```
The main log shows "Message delivered" entries with `platformMsgId=undefined` — meaning the delivery poll ran, found no adapter, and marked the message delivered without sending it.

**Root cause: two NanoClaw service instances running simultaneously.**

When a second service instance is active with a stale binary, it has no channel adapters registered. Its delivery poll races the working instance and wins — marking outbound messages delivered without ever sending them.

**Diagnosis:**
```bash
# Check for duplicate running instances (and map any running PID to its owning unit without dumping journal lines)
ps aux | grep 'dist/index.js' | grep -v grep
systemctl status --no-pager -n 0 <pid>

# Check active `nanoclaw*` systemd units in BOTH managers (Linux):
# setup installs per-checkout nanoclaw-v2-<slug>.service (user manager for non-root,
# system manager for root); some deployments run a fixed system unit such as
# nanoclaw-v2.service instead of a per-checkout unit.
systemctl list-units 'nanoclaw*' --all
systemctl --user list-units 'nanoclaw*' --all 2>/dev/null || true

# Verify which loaded unit owns this checkout and inspect its stop behavior
# (use `show`, not `cat`, so you inspect loaded manager state including drop-ins):
systemctl show <unit>.service -p WorkingDirectory -p ExecStart -p FragmentPath -p ExecStop -p KillMode
systemctl --user show <unit>.service -p WorkingDirectory -p ExecStart -p FragmentPath -p ExecStop -p KillMode

# Confirm channel adapters registered by the current process (extract timestamp + channel/type from anchored INFO events in logs/nanoclaw.log only, or count matches in a UTC window without dumping raw lines)
node -e "const fs=require('fs'); try { const out=[]; for (const raw of fs.readFileSync('logs/nanoclaw.log','utf8').split('\n')) { const m=/^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}(?:[+-]\d{2}:\d{2})?)\] INFO Channel adapter started channel=\"([^\"\\\\]+)\" type=\"([^\"\\\\]+)\"/.exec(raw.replace(/\x1b\[[0-9;]*m/g,'')); if (m) out.push(m[1]+' channel='+m[2]+' type='+m[3]); } for (const l of out.slice(-10)) console.log(l); } catch {}"
pnpm exec tsx scripts/log-window.ts --since <ISO> --match "Channel adapter started"
```

**Fix:**
1. Identify which loaded unit belongs to this checkout (`systemctl show <unit>.service -p WorkingDirectory -p ExecStart -p FragmentPath -p ExecStop -p KillMode` or `systemctl --user show ...`, plus `systemctl status --no-pager -n 0 <pid>` for any custom-named unit) and which service has the expected binary and channel adapters (the one whose log shows the expected channels — e.g. `signal`, `telegram`, `cli` — all started).
2. Before asking for approval to stop a stale duplicate unit, inspect that **stale** unit's loaded `ExecStop` and `KillMode` (`systemctl show <identified-stale-unit>.service -p ExecStop -p KillMode` or `systemctl --user show ...`) and disclose the full impact to the human — in particular, warn that if the stale unit has a container-sweeping `ExecStop` loaded (matching `scripts/nanoclaw-v2.service`), stopping it can also kill running `nanoclaw-v2-` containers belonging to the healthy installation. Get explicit human approval before stopping, disabling, or restarting any service unit, and pass the exact verified unit name in whichever manager owns it:
   ```bash
   # Inspect the stale duplicate's loaded stop behavior BEFORE asking approval to stop it:
   systemctl show <identified-stale-unit>.service -p ExecStop -p KillMode
   systemctl --user show <identified-stale-unit>.service -p ExecStop -p KillMode 2>/dev/null || true

   # If the stale duplicate is in the system manager (after explicit human approval):
   sudo systemctl stop <identified-stale-unit>.service
   sudo systemctl disable <identified-stale-unit>.service
   # If the stale duplicate is in the user manager (after explicit human approval):
   systemctl --user stop <identified-stale-unit>.service
   systemctl --user disable <identified-stale-unit>.service
   ```
3. Only if a custom unit file or drop-in itself needs repair (note that setup-managed units intentionally omit `EnvironmentFile` because the host loads `.env` itself at startup — do not treat a missing `EnvironmentFile` as a fault or add it to a working setup-managed unit), edit that unit's `FragmentPath` or drop-in (`/etc/systemd/system/<unit>.service` for system units — such as a fixed `nanoclaw-v2.service` or root setup-managed unit — or `~/.config/systemd/user/<unit>.service` for non-root setup-managed user units). After `daemon-reload`, recheck the reloaded `WorkingDirectory`, `ExecStart`, `FragmentPath`, `ExecStop`, and `KillMode` with `show`. **Stop without restarting** if `WorkingDirectory` or `ExecStart` no longer match this checkout **or** if container-preserving stop behavior is missing or changed when live containers should survive restart — specifically, setup-generated units use `KillMode=process` with no `ExecStop` (do not treat `KillMode=process` as broken on a setup-generated unit), whereas fixed units overriding a container-sweeping base `ExecStop` require a survival drop-in setting `KillMode=mixed` and an empty `ExecStop`. Once verified, restart the exact unit only after explicit human approval:
   ```bash
   # System-manager unit (for example a fixed nanoclaw-v2.service or a root setup-managed unit):
   sudo systemctl daemon-reload
   systemctl show <identified-unit>.service -p WorkingDirectory -p ExecStart -p FragmentPath -p ExecStop -p KillMode
   sudo systemctl restart <identified-unit>.service
   # User-manager unit (non-root setup-managed unit):
   systemctl --user daemon-reload
   systemctl --user show <identified-unit>.service -p WorkingDirectory -p ExecStart -p FragmentPath -p ExecStop -p KillMode
   systemctl --user restart <identified-unit>.service
   ```
4. Verify only one instance runs: `ps aux | grep 'dist/index.js' | grep -v grep`

Messages marked delivered with a null `platform_message_id` are not automatically retried. Ask the user to resend.

### 2. Container exits immediately / agent produces no reply

A spawned container that exits without writing to `outbound.db` shows up in `logs/nanoclaw.log` as a `Container exited` line with a non-zero `code`, often preceded by streamed `container=<folder>` stderr (at debug level).

**Authentication errors:** secrets are injected per request by the OneCLI gateway — none are passed in env vars or chat context. OneCLI 2.x has no per-agent secret mode (there is no inject-everything setting), so a new agent receives no secrets until they are granted. A `401` from an API whose credential is in the vault usually means the secret has not been granted to that group or its workgroup. Grants (`ncl secrets grant`) and `groups/<folder>/container.json` (`onecliSecrets`) edits take effect on the **next container spawn**; running `ncl groups restart --id <group-id>` from the host executes directly and targets running containers in that group (stopping active sessions and resolved pending survivors while leaving unresolved pending survivors untouched), so **require explicit human approval** before forcing an immediate group restart:
```bash
# Grant an existing vault secret to the workgroup (every member inherits) or one group
ncl secrets grant --name <secret-name> --workgroups <workgroup-id>
ncl secrets grant --name <secret-name> --groups <group-id>
# Or declare it in groups/<folder>/container.json `onecliSecrets` (applies on next container spawn).
# Only after explicit human approval if running containers must be restarted immediately:
ncl groups restart --id <group-id>
```
If the gateway or control API itself is unreachable, boot preflight fails or the container runner refuses to spawn (`OneCLI gateway not applied — refusing to spawn container without credentials` in the host log; healthy startup logs `OneCLI preflight ok`). Check the configured OneCLI control endpoint in `ONECLI_URL` (read from `.env` or process env; defaults to `http://127.0.0.1:10254` when unset, while under OneCLI 2.x the `/v1` control API typically runs on the api service, e.g. port `10256`, authenticated with `ONECLI_API_KEY`) rather than assuming port `10254`.

**MCP server failures:** a misconfigured MCP server can abort the agent run. Look for MCP initialization errors in the streamed container stderr (`LOG_LEVEL=debug`).

### 3. Mount Issues

Session and group folders are bind-mounted into the container. To see the resolved mounts for a spawn, run with `LOG_LEVEL=debug` and read the spawn command in `logs/nanoclaw.log`, or grep the mount targets directly:

```bash
grep -n "containerPath" src/container-runner.ts
```

Expected mount targets inside the container:
```
/workspace            ← session folder (inbound.db, outbound.db, .heartbeat, inbox/, outbox/)
/workspace/agent      ← agent group folder (cwd; CLAUDE.md, skills, working files)
/home/node/.claude    ← per-group .claude-shared (Claude state, settings, history)
/app/src              ← agent-runner source (read-only)
/app/skills           ← container skills (read-only)
```

To inspect what a fresh container sees:
```bash
docker run --rm --entrypoint /bin/bash nanoclaw-agent:latest -c 'whoami; ls -la /workspace/ /app/'
```
All of `/workspace/` and `/app/` should be owned by `node`. Use `:ro` on a `-v` mount for read-only.

### 4. Heartbeat / stale-session detection

Liveness is a file `touch` on `/workspace/.heartbeat` (host path: `data/v2-sessions/<group>/<session>/.heartbeat`), not a DB write. The host sweep reads its mtime plus the `processing_ack` claim age to decide whether a container is alive or stale. A session stuck "processing" with a stale `.heartbeat` mtime means the container died mid-run:

```bash
stat -f '%Sm' data/v2-sessions/<group>/<session>/.heartbeat   # macOS
stat -c '%y'  data/v2-sessions/<group>/<session>/.heartbeat   # Linux
```

## Container CLI (`ncl`) inside a session

The agent reaches the central DB from inside the container via `ncl`, which uses the session DB transport (`container/agent-runner/src/cli/ncl.ts`). On the host, `ncl` connects over a Unix socket (`src/cli/socket-server.ts`). If `ncl` calls fail from inside a container, check the agent group's `cli_scope` in its container config:

```bash
ncl groups config get --id <group-id>   # look at cli_scope: disabled | group | global
```

`disabled` rejects every `cli_request`; `group` scopes the agent to its own group's `groups`/`sessions`/`destinations`/`members`; `global` is unrestricted.

## Restarting a session's container

From the host, `ncl groups restart --id <group-id>` executes directly and targets running containers in that group (stopping active sessions and resolved pending survivors while leaving unresolved pending survivors untouched) — get explicit human approval before running it.

```bash
# Target running containers in an agent group after explicit human approval on the host
# (leaves unresolved pending survivors untouched)
ncl groups restart --id <group-id>

# Restart and rebuild the image first (after package/Dockerfile changes)
ncl groups restart --id <group-id> --rebuild

# Restart and wake immediately with a message
ncl groups restart --id <group-id> --message "on_wake test"
```

Without `--message`, the container comes back on the next user message. From inside a container, `--id` is auto-filled and only the calling session restarts.

## Manual Container Probes

The container's entry point is `exec bun run /app/src/index.ts`; it talks only to the mounted session DBs, so there is no JSON to pipe in. To probe the image directly:

```bash
# Interactive shell in the image
docker run --rm -it --entrypoint /bin/bash nanoclaw-agent:latest

# Check the image contents
docker run --rm --entrypoint /bin/bash nanoclaw-agent:latest -c '
  node --version
  bun --version
  ls /app/src/
'
```

## Provider SDK Options

The default provider wraps the Claude Agent SDK in `container/agent-runner/src/providers/claude.ts`. The query is configured roughly as:

```typescript
query({
  prompt: input.prompt,
  options: {
    cwd: input.cwd,                 // /workspace/agent
    disallowedTools: SDK_DISALLOWED_TOOLS,
    permissionMode: 'bypassPermissions',
    settingSources: ['project', 'user', 'local'],
    mcpServers: { ... },
  },
})
```

No explicit `allowedTools` list is set — only `disallowedTools` narrows the surface, by name. So the tool surface is open by default: registering a server in `mcpServers` already exposes its tools, no allow-pattern needed.

## Rebuilding After Changes

```bash
# Rebuild host TypeScript
pnpm run build

# Rebuild the agent container image
./container/build.sh

# Force a truly clean rebuild (the buildkit cache retains stale COPY files)
docker builder prune -af
./container/build.sh
```

## Clearing a Session

Conversation continuity lives in the container-owned `session_state` table in `outbound.db` (the provider's session/continuation id). The agent's `/clear` clears it. To reset a session from the host, remove the session folder so a fresh one is provisioned on the next message:

```bash
# Inspect first
ncl sessions get <session-id>

# Remove a single session's folder (host re-provisions both DBs on next message)
rm -rf data/v2-sessions/<group>/<session>/
```

## Quick Diagnostic Script

```bash
echo "=== Checking NanoClaw v2 Setup ==="

echo -e "\n1. Container runtime running?"
docker info &>/dev/null && echo "OK" || echo "NOT RUNNING - start Docker Desktop (macOS) or sudo systemctl start docker (Linux)"

echo -e "\n2. Agent image exists?"
docker run --rm --entrypoint /bin/echo nanoclaw-agent:latest "OK" 2>/dev/null || echo "MISSING - run ./container/build.sh"

echo -e "\n3. OneCLI endpoint HTTP reachability & current-boot preflight?"
ONECLI_TARGET=$(pnpm exec tsx -e "import { ONECLI_API_BASE } from './src/config.ts'; if (/^https?:\/\//i.test(ONECLI_API_BASE)) { try { const u = new URL(ONECLI_API_BASE); if (u.protocol === 'http:' || u.protocol === 'https:') console.log(u.origin + '/'); } catch {} }" 2>/dev/null)
if [ -n "$ONECLI_TARGET" ]; then
  if HTTP_CODE=$(curl -sS --connect-timeout 2 -o /dev/null -w '%{http_code}' "$ONECLI_TARGET" 2>/dev/null) && [ "$HTTP_CODE" != "000" ]; then
    echo "HTTP reachable (HTTP ${HTTP_CODE}; unauthenticated reachability only)"
  else
    echo "CHECK - unreachable (configured OneCLI endpoint did not respond)"
  fi
else
  echo "CHECK - invalid or unresolved ONECLI_API_BASE in src/config.ts"
fi
PREFLIGHT_TS=$(node -e "const fs=require('fs'); try { const lines=fs.readFileSync('logs/nanoclaw.log','utf8').split('\n'); let ts=''; for (const raw of lines) { const m=/^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}(?:[+-]\d{2}:\d{2})?)\] INFO OneCLI preflight ok(?:\s|$)/.exec(raw.replace(/\x1b\[[0-9;]*m/g,'')); if (m) ts=m[1]; } if (ts) console.log(ts); } catch {}" 2>/dev/null)
[ -n "$PREFLIGHT_TS" ] && echo "Last INFO OneCLI preflight ok timestamp (logs/nanoclaw.log only; confirm it is from the current boot): ${PREFLIGHT_TS}" || echo "CHECK - no INFO 'OneCLI preflight ok' event in logs/nanoclaw.log (check ONECLI_URL / ONECLI_API_KEY)"

echo -e "\n4. Central DB present?"
[ -f data/v2.db ] && echo "OK" || echo "MISSING - run setup"

echo -e "\n5. Mount targets in container-runner?"
grep -q "containerPath: '/workspace'" src/container-runner.ts && echo "OK" || echo "CHECK - session mount target changed"

echo -e "\n6. Single host instance running?"
N=$(ps aux | grep 'nanoclaw/dist/index.js' | grep -vc grep)
[ "$N" -le 1 ] && echo "OK ($N)" || echo "DUPLICATE - $N instances; stop the stale one (see issue 1)"

echo -e "\n7. Host error log status?"
[ -f logs/nanoclaw.error.log ] && echo "Present ($(wc -l < logs/nanoclaw.error.log | tr -d ' ') lines; inspect logs/nanoclaw.error.log locally rather than dumping raw lines into transcripts)" || echo "No error log yet"
```
