# Channel Isolation Model

NanoClaw decouples messaging channels from agent groups. When you connect a channel (Discord, Telegram, Slack, GitHub, etc.), you decide how it relates to your existing agents. There are three session-isolation levels.

Memory has a separate, explicit boundary: the workgroup. Every agent group in
one workgroup reads and edits the same canonical Markdown tree at
`data/workgroups/<workgroup-id>/memory`. An agent group's `standing-instructions.md`
(composed into `CLAUDE.md`/`AGENTS.md`) holds provider, identity, and standing
instructions; it is not a memory store. Use different workgroups whenever memory
or archived conversation must not cross between agents.

Agent credentials are not an isolation boundary, and were never a reliable one.
Every container carries all four provider credentials whatever its own
provider, so an agent can drive `codex exec`, `agy --print` or OpenCode headless
with the fleet's own accounts, and `claude -p` from any shell the Claude Code CLI did not
start. The Claude CLI deletes `CLAUDE_CODE_OAUTH_TOKEN` (not an
`ANTHROPIC_API_KEY`) from every child it spawns, so in a Claude-provider session
signed in with an OAuth token a plain `claude -p` run from the Bash tool fails
with "Not logged in". Only the tool-less review form reaches the runner's
credentials there ([agent-runner-details.md](agent-runner-details.md)); the token
is still in the container, which is why this is no boundary either. The credentials:

- the **Claude** ring, as env;
- the **Codex** container logins, shared by default, with an optional primary
  restricted to its own workgroup ([setup](provider-fallback.md#give-a-workgroup-its-own-primary));
- the **agy** login, a private copy per session ([agy-login.md](agy-login.md));
- **OpenCode**: no credential at all. OpenCode sends a placeholder key and the
  OneCLI gateway injects the vault secret on `opencode.ai`, so no `auth.json`
  is staged and each spawn removes one left in the session tree. The agent can
  use the key through the proxy but cannot read it.

What crosses is the CREDENTIAL, not the host home. Every Codex home is staged
per session: the container's `/home/node/.codex` (and each
`/home/node/.codex-fallback-N`) is a session-owned directory with a generated
`config.toml`, whose `auth.json` links into the login's credential directory,
mounted read-write so token refresh writes back
([provider-fallback.md](provider-fallback.md#codex-container-logins)). No container can write the
operator's `config.toml`, `hooks.json`, `hooks/` or `AGENTS.md`, so none can
plant a hook a host-side `codex` run would execute. OpenCode's default-model
config is staged into a session-private XDG tree.

No codex home carries the destructive-action guard chain either. The image
installs it root-owned at `/etc/codex/hooks.json`, beside a `requirements.toml`
that pins `[features] hooks = true` (sources: `container/codex-system/`). Codex
reads that system layer under every `CODEX_HOME` and dispatches it as managed,
with no per-home trust row. So `--disable hooks`, `-c features.hooks=false`, an
edited or emptied home `hooks.json`, a user or project `enabled = false`, or a
copied `auth.json` in a fresh home all still run the guard. The hook command
starts bun by absolute path with a fixed `--config` and unsets bun's preload and
inspector variables, and the runner loads guard cores only from their installed
path (`guard-core.ts`). Each spawn's `hooks/list` check refuses a
provider=codex session, and a peer runtime fails closed, when the system chain
is missing or not dispatchable.

A Claude that an agent starts (`claude -p` from any container's shell, a task
script's included) has the same guards, from Claude Code's policy tier:
`/etc/claude-code/managed-settings.json` (sources: `container/claude-system/`)
runs `guard.sh` before every tool call and every shell command a loading skill
injects. No settings file, `--settings`, `--setting-sources`, `--bare`,
`--safe-mode` or permission flag turns it off. It runs the two guards Codex runs
under, the runner's chain and the plugin's `codex-guard.sh`, and refuses any tool
but Bash that runs commands. The runner's own session has its guards in the
runner, so the hook lets it pass: a CLI that the container's first process started
itself, in its own process session (`container/started-by-runner.sh`). A task
script has a process session of its own. The bootstrap snapshot's validation masks
the policy, because it tests the plugin's own hook.

What this does not close: the agent can read every `auth.json`, so it can call
the model API with the token from its own code, outside codex. Codex runs hook
commands as `<login shell> -c` under the caller's environment, so bash startup
variables (`BASH_ENV`, `SHELLOPTS` with `PS4`, exported functions) and
`LD_PRELOAD` still run code before the guard. The env scrub in the hook command
is a list of names, not an allowlist. Closing these needs a credential the agent
cannot read. Plugin hooks (workflow-agents' `codex-guard.sh` among them) stay
in each home's user layer: they are workflow aids, and the agent can remove
them.

What _is_ bounded is credential SCOPE, not presence — which account a
container reaches — plus the one withholding lever, `excludePlugins: ["codex"]`, which withholds the Codex
login, and the `codex` plugin when one is installed. The login does not depend on that plugin: every other
container gets it with no `~/plugins/codex` on the host. A per-group opt-in flag
for Codex host auth (`codexHostAuth`) used to sit in front of the mount; it is
gone, because presence was the wrong thing to gate.

Codex scope is fleet-wide, not per group: every container shares the container
logins, and none reaches a host session's login. OpenCode scope is a vault grant: the spawn
grants exactly one `opencode.ai` secret — the group's own (`container.json`
`onecliSecrets`), else its workgroup's, else `NANOCLAW_OPENCODE_FLEET_SECRET`
(`resolveSpawnSecrets`, `src/onecli-secrets.ts`). This is the one narrowing of
the workgroup-secrets union: a nearer level's OpenCode key replaces the farther
one, because the gateway resolves two matching secrets in no defined order.
A new group needs nothing; a group or workgroup gets its own account by
granting its own secret.

## The Three Levels

### 1. Shared Session

Multiple channels feed into the same conversation. The agent sees all messages from all channels in one thread.

**What's shared:** The agent workspace, agent instructions, workgroup memory, and the conversation itself. A GitHub PR comment and a Slack message appear side by side in the agent's context.

**Example:** A Slack channel paired with GitHub webhooks. The agent receives PR review requests via GitHub and discusses them in Slack — all in one session. When someone comments on a PR, the agent can reference the earlier Slack discussion about that feature.

**When to use:** When one channel feeds context into another. Webhook/notification channels (GitHub, Linear) paired with a chat channel (Slack, Discord) are the classic case.

**Technical:** Both messaging groups are wired to the same agent group with `session_mode: 'agent-shared'`. Session resolution looks up by agent group ID only, ignoring the messaging group — so all channels converge on one session.

---

### 2. Same Agent, Separate Sessions

Multiple channels share the same agent (same workspace, instructions, personality, and workgroup memory) but have independent conversations.

**What's shared:** The agent workspace, instructions, personality, tools, and the workgroup memory canon. If you tell the agent something in one session, it can save that to the canon and recall it in another.

**What's separate:** The conversation thread. Messages from one channel don't appear in the other channel's session. Each channel has its own context window and conversation history.

**Example:** You have three Telegram chats with your agent — one for a side project, one for personal tasks, one for work. All three share the same agent workspace. If you ask it to remember your API key naming convention in the project chat, it may recall that convention in the work chat too. But the conversations themselves are independent.

**When to use:** When you're the primary (or sole) participant across channels and you want a unified agent identity. This is the most common setup for personal use across multiple platforms or multiple groups within one platform.

**Technical:** Multiple messaging groups are wired to the same agent group with `session_mode: 'shared'` (or `'per-thread'`). Each messaging group gets its own session, but they all run in the same agent group folder.

---

### 3. Separate Agent Groups

Each channel gets its own agent group, with its own workspace, instructions,
provider identity, container, routing, and conversation history. Memory and
archive isolation depends on the workgroup assignment.

**What's shared:** Nothing when the agent groups are also in different
workgroups. Deliberate siblings in the same workgroup share its memory canon and
archive while keeping their agent-scoped surfaces separate.

**Example:** You have a Telegram group with a friend and a Discord server for a
team project. The friend should not know what you discuss with your team, and
vice versa. Put the two agent groups in different workgroups. By contrast, a
Claude agent and Codex agent working on the same project can be separate agent
groups in one workgroup and intentionally share memory.

**When to use:** Use separate agent groups for separate identity, provider,
container, or routing. Also use separate workgroups when the information in one
channel must never be available to the other.

**Technical:** Each channel is wired to a different agent group, each with its
own folder under `groups/`. `agent_groups.workgroup_id` determines whether
their canonical memory and archive are shared or isolated.

**Owner-only agent groups.** `"owner_only": true` in a group's `container.json`
closes the group in Slack, where its owner shares workspaces with other people.
Other platforms, the native CLI channels included, are not affected.

- **Admission:** in Slack the router admits only an owner (`user_roles` role
  `owner`) and this install's own Slack agent bots, matched by namespaced id
  within one workspace. That verdict replaces the access and sender-scope gates,
  so `sender_scope` and `unknown_sender_policy` neither widen nor narrow it.
  Members and admins do not count. A refused message is neither answered,
  carded, declined nor kept as context. The phone app asks the same for what it
  lists and before a read, a reply or a call, and a group call asks it of
  everyone who joins, again every minute.
- **Wiring:** in Slack the group may be wired, and may hold a channel destination,
  only to the owner's DM or to a room listed in `"owner_only_rooms"` (messaging
  group ids). Every write of a wiring or destination refuses anything else inside
  its own transaction, whatever wrote it (`ncl`, register, auto-wire, a card).
  Only another owner-only group may hold a send grant to it, so a sibling that
  faces other people cannot relay their requests.
- **Listed rooms:** keeping those rooms to the owner and the bots is the operator's
  job; nothing checks their membership.
- **Fail closed:** the host stores the last verdict it read, at spawn too. A group stored as
  protected stays protected until its file says `"owner_only": false`. Turning
  protection off takes that explicit `false`: a file without the key keeps it on
  and spawns normally. A missing, unreadable or malformed file for such a group,
  or a non-boolean `owner_only`, admits nobody and spawns nothing until it is
  fixed; the spawn reads that group's file strictly, so it never boots from
  defaults. The flag is read before any other setting, so an invalid unrelated
  field cannot hide it. `owner_only_rooms` is read only when `owner_only` is true.
- **Cards:** an owner-only group's approval and choice cards post where they
  were asked, with a copy in the owner's DM, only where owner_only lets nobody
  else see them: the owner's own DM, or a Discord channel, where membership is
  the access decision. Anywhere else (a Slack room, `owner_only_rooms` included,
  since it can hold other people; another platform's rooms; another 1:1
  conversation such as the CLI's; a session with no conversation), and whenever
  the conversation refuses the card, it goes to the owner's DM alone. Only
  owners get copies and only an owner's click counts, on any copy; answering
  one closes them all. No admin approver and no approvals-channel copy. A choice
  answer goes to the session that asked, wherever the card was posted. An
  action that must be approved by a named person (a background post's
  `sends_as_user_id`) is refused unless that person is an owner, and then only
  their click counts.
- **Workgroup:** every agent group in an owner-only group's workgroup must be
  owner-only too. Siblings share the chat archive, so an open sibling could
  repeat a protected reply.
- **Boot check:** at boot the host DMs the owner once about any existing wiring
  or destination that breaks these rules.

---

## Outside Discord bots

A Discord bot NanoClaw doesn't run, such as a bot that relays the owner's messages, is dropped at the adapter unless it is listed in `data/outside-bots.json`. The list is managed by `ncl outside-bots list|add|remove`, which is operator-only, and changes apply from the bot's next message. A listed bot is treated as a person, under its listed display name. Its access is a person's: each channel's `unknown_sender_policy` and each wiring's `sender_scope` and engage rules apply, so on a gated channel it needs a membership (`ncl members add`), and a `public` channel admits it as it admits anyone. Like any member it holds no role, so every owner and admin gate still applies to it. Its messages count toward a per-thread hop limit (`DISCORD_MAX_BOT_HOPS`, default 24, `0` turns it off), which stops it and an agent from answering each other indefinitely. A person's message in the thread resets the count, and so do 15 minutes without a message from the bot.

Each Discord bot this host runs names its senders under its own channel type (`discord:<id>`, `discord-codex:<id>`, …), so membership is one row per channel type and group. Setup is a production data change, run from the host:

```bash
ncl outside-bots add --user-id 123456789000000001 --display-name "Owner Relay"
# Every Discord-wired agent group, with the channel type its wiring receives on:
pnpm exec tsx scripts/q.ts data/v2.db "SELECT DISTINCT mg.channel_type, mga.agent_group_id FROM messaging_group_agents mga JOIN messaging_groups mg ON mg.id = mga.messaging_group_id WHERE mg.channel_type = 'discord' OR mg.channel_type LIKE 'discord-%'"
# For each row:
ncl users create --id <channel_type>:123456789000000001 --kind <channel_type> --display-name "Owner Relay"
ncl members add --user <channel_type>:123456789000000001 --group <agent_group_id>
```

## Bind sources

An agent can plant a symlink in any tree it can write, and Docker follows a symlinked bind source as root. So `buildMounts` ends with one pass over every mount (`pinMountSources`, `src/mount-source-gate.ts`), whichever site added it:

- **Agent-writable trees** are the spawn's writable mounts, plus the group's own and sibling folders and the workgroup tree. A sibling's container writes those even when this spawn does not mount them.
- A source inside those trees must resolve inside them, and is bound by its resolved path, so a later swap of the link moves nothing. Anything else is dropped with a WARN, and the spawn continues.
- A real source swapped for a link after that pass aborts the spawn at the last check before `docker run` (log: `Spawn stage timing` `stage="mount-sources-pinned"`). Only runc's own resolution, a window of milliseconds, stays open.

Two rules sit beside it. A relative link into a sibling's folder mounts read-only where it resolves (`/workspace/<sibling>/…`), and a link never reaches a group folder or a `container.json`. A path bound read-only over a writable parent (`plugins/`, for one) stays read-only by every other route.

### Group-folder links that are not mounted

A link in a group folder is bind-mounted only where it resolves inside the container. A link that could be bound only at its own name is skipped, and the spawn continues. That covers an absolute link, and a relative link that resolves outside the groups folder (into the workgroup tree, say). The host logs `Skipping symlink-overlay alias: its only destination is the link itself` with the link and its target. Such a bind would land on the link, and runc follows a link at a mount destination to wherever its text points, so a spawn that bound it would be refused by the destination check ([Mount destinations](#mount-destinations)).

Links that never resolve on the host are not affected. The workgroup convenience links (`repos -> /workspace/workgroup/repos` and the like) are container paths, never mounted, and keep working inside the container.

**Detect.** Before a deploy, from the install root, list candidates. The list includes links that a spawn would also refuse for other reasons:

```bash
for link in groups/*/*; do
  [ -L "$link" ] || continue
  real=$(realpath -e "$link" 2>/dev/null) || continue
  case "$(readlink "$link")" in
    /*) echo "absolute: $link -> $(readlink "$link")" ;;
    *) case "$real" in "$(realpath groups)"/*) ;; *) echo "outside groups/: $link -> $(readlink "$link")" ;; esac ;;
  esac
done
```

After a deploy, the same links show up as the WARN above in `logs/nanoclaw.error.log`, one per spawn.

**Fix.** Point the link at a path that resolves in the container:

- A sibling's folder: replace the link with a relative one, `ln -sfn ../<sibling>/<path> groups/<group>/<name>`. It mounts read-only at `/workspace/<sibling>/<path>`, and the relative link resolves there.
- The workgroup tree, when the group mounts it: link to its container path, `ln -sfn /workspace/workgroup/<path> groups/<group>/<name>`. The tree itself is the mount.
- The workgroup tree in memory-only mode: that mode withholds the tree by design. If the group still needs a part of it, mount that part read-only from the host (operator-only; it needs approval, and the host path must sit under an allowed root in the mount allowlist), then repoint the link at the mounted path:
  ```bash
  ncl groups config add-mount --id <group-id> --host <host-path> --container <name> --ro
  ln -sfn /workspace/extra/<name> groups/<group>/<name>
  ncl groups restart --id <group-id>
  ```
  The mount appears at `/workspace/extra/<name>`. The repointed link is a container path, which the host does not mount, so it resolves inside the container.
- The group's own folder: replace the absolute link with a relative one inside the folder.

**Verify.** At the group's next spawn, the WARN no longer names the link, and from inside the container `stat -L /workspace/agent/<name>` succeeds. That works for a file or a directory, and it fails on a dangling link.

**Rollback.** Revert the change and restart the host. That also removes the destination check, which these aliases would otherwise trip.

## Mount destinations

runc resolves each bind's destination inside the container as it mounts it, following any link on the way, and binds at the same depth mount in no fixed order. A link an agent leaves at a destination its own spawn did not mount (a session folder or group folder entry) can therefore carry a later spawn's bind anywhere in the container. `buildContainerArgs` walks every destination that lies below another bind, through that bind's host folder, and refuses the spawn when a component is a link, or a non-directory where a directory is needed (`src/mount-destinations.ts`). The error names each path and its link target. The spawn stays refused until the link is removed. Destinations are compared as Docker stores them: `//`, `.` and a trailing slash are cleaned first.

## How to Decide

Decide the conversation boundary and memory boundary separately:

- **No information may cross** → Separate agent groups in separate workgroups
- **Yes, and the channels should see each other's messages** → Shared session (level 1)
- **Yes, but the conversations should be independent** → Same agent, separate sessions (level 2)
- **Separate provider identities should share durable knowledge** → Separate sibling agent groups in one workgroup

### Rules of Thumb

| Scenario                                                     | Recommended Level                     |
| ------------------------------------------------------------ | ------------------------------------- |
| Just you, multiple platforms (Telegram + Discord + Slack)    | Same agent, separate sessions         |
| Just you, multiple groups on one platform (3 Telegram chats) | Same agent, separate sessions         |
| Webhook channel + chat channel (GitHub + Slack)              | Shared session                        |
| Channel with friend A and channel with friend B              | Separate agent groups and workgroups  |
| Personal channel and work channel                            | Separate agent groups and workgroups  |
| Team channel with different access levels                    | Separate agent groups and workgroups  |
| Claude + Codex siblings on one project                       | Separate agent groups, same workgroup |

### When in Doubt

If the participants are the same across channels → same agent group is usually fine.

If different people are involved → use separate agent groups and separate
workgroups. Agent-group separation alone does not isolate memory between
intentional workgroup siblings.

## Entity Model

```
workgroups (one canonical memory tree and archive)
    ↑ 1:many
agent_groups (workspace, standing-instructions.md, personality)
    ↕ many-to-many
messaging_groups (a specific channel/chat/group on a platform)
    via
messaging_group_agents (session_mode, engage_mode, engage_pattern, sender_scope, ignored_message_policy, priority, threads)
```

Wiring-creation defaults for engage mode/pattern, thread policy, and unknown-sender policy come from the channel adapter's declaration (per DM/group context), overridable per wiring at creation — see [setup-wiring.md](setup-wiring.md#channel-defaults-two-level-model) and [api-details.md](api-details.md#channel-defaults).

- **Shared session:** multiple messaging_groups → same agent_group, `session_mode = 'agent-shared'`
- **Same agent, separate sessions:** multiple messaging_groups → same agent_group, `session_mode = 'shared'`
- **Separate agents:** each messaging_group → different agent_group; choose the
  same or different workgroup explicitly based on whether memory should pool
