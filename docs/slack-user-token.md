# Slack user token

Lets an agent read (and, when you ask, write) your Slack from **your lens**, as far as the token's scopes reach (the channels you're in, and with the full-lens profile your DMs, search and files), by calling the Slack Web API directly: `curl https://slack.com/api/<method>` from inside the container. No bot-invite-to-channel needed. The token is your personal Slack user-OAuth token (`xoxp-…`) stored in the OneCLI vault; the OneCLI gateway injects it at the proxy boundary, so the agent sends no auth header and never sees the token.

There is no Slack MCP. The korotovsky `slack-mcp-server` that used to sit on top of this was removed: it failed to connect on every spawn, no agent ever called it, and its "failed to connect" notice led an agent to conclude Slack was unavailable when curl worked.

## Security model

| Where the agent runs | Default behavior | Override |
|---|---|---|
| Your 1:1 DM with the agent (primary↔you, helper↔you) | Token injected — agent can read your Slack within the token's scopes | n/a (already the safe path) |
| A shared channel the agent is invited to (`#engineering`, etc.) | Token **withheld** for that spawn | Add the channel's `messaging_groups.id` to `container.json` → `slack_user_token.also_allowed_in` |
| A scheduled task | Judged by where the task delivers (`src/modules/permissions/task-slack-subject.ts`) | Same allow-list |

The gate runs at spawn time. A session that is not owner-safe spawns under a second OneCLI identity, `<group>-noslack`, whose secret set excludes the Slack user token, so the gateway has nothing to inject and every Slack call from that container fails auth — curl, a script, or anything else. Fail-closed by construction: the boundary is the credential, not a tool registration.

The capabilities snapshot tells the agent which case it is in (`src/capabilities.ts`, the `Slack` entry): live access with the method and permalink recipe in an owner-safe session, an explicit WITHHELD notice everywhere else.

## One-time setup per workspace

### 1. Mint an `xoxp-` user-OAuth token

Slack doesn't let you generate arbitrary `xoxp-` tokens — you need a Slack App with user-token scopes installed to your workspace.

1. Go to <https://api.slack.com/apps> → **Create New App** → **From scratch**.
2. App name: `<your-handle>-agent` (e.g., `operator-agent`). Workspace: pick the workspace.
3. **OAuth & Permissions** → **User Token Scopes**. Pick a profile per workspace:
   - **Channels only**, for a workspace where other people also talk to your agents: `channels:history`, `channels:read`, `groups:history`, `groups:read`, `users:read`, `search:read.public`, `search:read.private`. With no `im:*`, `mpim:*`, `search:read` or `files:read`, an agent can't read your DMs or search across them, so it can't pass their contents on to someone else. Channel search goes through `assistant.search.context` (`"channel_types": ["public_channel", "private_channel"]`), which works on a user token without Slack's assistant features turned on; `search.messages` needs the broader `search:read` and answers `missing_scope`.
   - **Full lens**, for a workspace where only you talk to your agents: the above, plus `im:history`, `im:read`, `mpim:history`, `mpim:read` (your DMs and group DMs), `search:read` and `files:read`.
   - **No** `chat:write` or `files:write` in either profile. Containers hold this token, and a write scope here lets any script in them post as you. Posting goes through `post_as_owner` and its own token (below).
4. **Install to Workspace** → approve the prompts. Copy the **User OAuth Token** (`xoxp-…`).
5. **Don't** add any Bot Token Scopes — this app is user-token-only and shouldn't be a bot.

The app is for your personal use; no need to publish to the directory.

### 2. Add the token to OneCLI vault

Use the OneCLI UI at <http://127.0.0.1:10254> or the CLI:

```bash
onecli secrets create --name "Slack-User-Token-Example Labs" --value "xoxp-…"
onecli secrets create --name "Slack-User-Token-ExampleRetail" --value "xoxp-…"
# (one per workspace)
```

Name convention: `Slack-User-Token-<WorkspaceLabel>`. The host identifies which secrets to withhold by that convention — a name containing both `slack` and `user`, case-insensitive (`slackUserTokenSecrets`, `src/onecli-secrets.ts`). If a secret doesn't follow it, list it explicitly in `slack_user_token.onecli_secret_names`, or it will be injected in every session.

### 3. Configure OneCLI gateway injection for `slack.com`

In the OneCLI UI:

1. **Vault → Secrets → Slack-User-Token-Example Labs → Host patterns**: add `slack.com`.
2. **Auth method**: `Bearer` header.
3. Same for `Slack-User-Token-ExampleRetail`.

File bytes (`url_private`) live on `files.slack.com`, which the gateway matches separately. To let the agent download attachments, the token needs `files:read` (the full-lens profile), plus a second vault entry with the same token, host `files.slack.com`, path `*`, and make sure it is withheld in the same sessions: give it `slack` and `user` in its name, **and if the group sets `slack_user_token.onecli_secret_names`, add this entry's name to that list too** — a non-empty list is authoritative and the naming convention is not consulted (`slackUserTokenSecrets`, `src/onecli-secrets.ts`), so an unlisted file credential would be injected into shared-channel sessions.

### 4. Assign secrets to workgroups

Each workspace's secret is shared across all sibling agents in that workgroup. Use the workgroup-level OneCLI secret declaration:

```bash
# Example Labs workgroup gets the Example Labs Slack token
pnpm exec tsx scripts/set-workgroup-secrets.ts example-labs \
  --secrets "Anthropic,Exa,...,Slack-User-Token-Example Labs"

# Example Retail workgroup gets the Example Retail Slack token
pnpm exec tsx scripts/set-workgroup-secrets.ts example-retail \
  --secrets "Anthropic,...,Datafold-ExampleRetail,Slack-User-Token-ExampleRetail"
```

The script validates the name against OneCLI vault before writing, fail-closed on typos. Once assigned, the owner-safe scoping above applies to every agent in the workgroup automatically — there is nothing to enable per agent.

## Per-agent config

`groups/<folder>/container.json` only needs a `slack_user_token` block when you want to widen or pin the defaults:

```jsonc
{
  // ... existing fields ...
  "slack_user_token": {
    // optional: extra owner-safe contexts
    "also_allowed_in": ["mg-channel-eng-leads-private"],
    // optional: name the withheld secrets instead of relying on the convention.
    // Authoritative when set — list EVERY Slack user-token entry, including a
    // files.slack.com one, or the unlisted one is injected in shared channels.
    "onecli_secret_names": ["Slack-User-Token-ExampleRetail"]
  }
}
```

`enabled` is **retired**: it used to register the Slack MCP, and no spawn or capability path reads it now. Existing files that set `"enabled": true` keep working unchanged; setting or removing it changes nothing. Sibling-parity checks still compare it so a pair's configs stay identical.

### Adding a trusted channel to the override list

If you have a private channel that's just you + a vetted collaborator, you can let the agent use your Slack token there too:

```bash
# Find the messaging_group_id
pnpm exec tsx scripts/q.ts data/v2.db \
  "SELECT id, name, channel_type FROM messaging_groups WHERE name LIKE '%eng-leads%'"
```

Add the id to `also_allowed_in`. `also_allowed_in` holds exact messaging-group ids, which belong to one adapter, so each sibling lists its own.

**Don't add public/team channels** — anyone in those channels can ask the agent questions, and your Slack lens covers private channels they shouldn't see (and your DMs too, with the full-lens profile).

## How the agent uses it

- Identity: `curl https://slack.com/api/auth.test`
- A permalink `https://<ws>.slack.com/archives/C0123/p1700000000100009` is channel `C0123`, ts `1700000000.100009` (a dot before the last six digits); a `thread_ts` query parameter names the thread parent. Read it with `conversations.replies?channel=C0123&ts=<thread_ts, else that ts>`.
- `conversations.history`, `search.messages`, `users.info`, `conversations.list` for everything else.
- Writes (`chat.*`, `files.*`, `reactions.*`) answer `missing_scope` on this token, whatever path spelling is used, because Slack checks the scope after it resolves the method. With `post_as_owner` on, the agent posts, edits and uploads through those tools instead.

## Posting as the owner (`post_as_owner`)

Slack scopes add up per app and can't be lowered, so the token that can post comes from a **second** Slack app in the workspace, with `chat:write` and `files:write` (plus the read scopes it needs). Its token never enters a container:

```bash
ncl secrets intake --reserved-for approved-run-slack-owner-<workgroup> --host-pattern slack.com --host-wide
```

The host names that agent from the posting group's workgroup (`ownerPostAgent`, `src/modules/post-as-owner/index.ts`), so `post_as_owner` needs a workgroup id of lowercase letters, digits and hyphens, at most 51 characters; any other id is refused before a card. `approved-run-*` agents are reserved (`src/reserved-secrets.ts`): their token can be granted to no other agent, and no container may run as one. Then set `post_as_owner: true` in the group's `container.json`.

A thread reply can also go to the channel (`reply_broadcast` with `thread_ts`; the card says so, and that it may notify the channel's members); an edit or upload can't. A group without `post_as_owner` is not offered the two tools at all; a request that reaches the host anyway is refused and pointed at the workgroup's own posting route. That happens with a container spawned before the change, with a crafted call, or after `post_as_owner` is turned off: a container that started with it on keeps the tools until it respawns, and the host checks the current config on every request and approval replay.

The host itself also posts through that agent, with no card: `ncl threads steer` (host-only) echoes relayed words into a Slack thread in the owner's name whenever the thread's workgroup holds the token, and falls back to the bot when it doesn't or the post is refused. Slack delivers that post back as a message from the owner, so every such post carries a block whose `block_id` starts with `nanoclaw-host-relay-` (`src/channels/slack-host-relay.ts`). A person posting from Slack cannot choose a block id, so the Slack adapter drops any message with that mark, live or recovered, and leaves it out of thread history and quoted links. If Slack stores a post without the mark, the host deletes it, posts the bot copy, and posts nothing more in the owner's name until it restarts. An edit through `post_as_owner` sends text alone, which makes Slack drop the message's blocks, so the owner client reads the message first and refuses to edit one carrying the mark, or one it cannot read. A relay goes out in the owner's name only where the token can read the thread's history; where it lacks that scope, the relay is the bot copy, and an edit that gets `missing_scope` on its read goes through unless the host's relay record (`host_owner_relays`) names the message, which covers a channel made private after a relay went out. Not covered: a container reading the thread itself through the owner's read token sees the post under the owner's name.

## Smoke test

From your 1:1 DM with the agent:

> "Read this thread: <a Slack permalink>"

The agent should answer from the thread's content. In a channel that is not allow-listed the agent should say Slack is withheld in that session rather than attempt it.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `not_authed` / `invalid_auth` in an owner DM | Gateway injection not configured for `slack.com`, or the secret isn't assigned | Steps 3–4; verify `onecli agents get-secrets --id <agent-id>` shows the Slack secret |
| `not_authed` in a shared channel | Working as designed — the session is not owner-safe | Add the channel to `also_allowed_in` only if it is genuinely private |
| Host log `Slack user-token secret withheld for non-owner-safe session` for a session you expected to be owner-safe | Session isn't your 1:1 DM, or the channel id isn't in `also_allowed_in` | Check the logged `slackSafetyMessagingGroupId` against `container.json` |
| Downloaded file is Slack's HTML login page | `files.slack.com` not wired | Second vault entry, step 3 |
| `missing_scope` on a DM, `search.messages` or file call | The channels-only profile leaves `im:*`, `mpim:*`, `search:read` and `files:read` out on purpose (channel search is `assistant.search.context`) | Nothing, if that is the boundary you want; otherwise switch that workspace to the full-lens profile and reinstall the app |

## Migrating off the Slack MCP

**Detect.** An install is affected if any group set `slack_user_token.enabled`, declared a `slack-user-token` entry under `mcpServers` itself, or has any instruction an agent reads that names the MCP's tools:

```bash
for f in groups/*/container.json; do jq -r --arg f "$f" 'select(.slack_user_token.enabled == true or (.mcpServers // {} | has("slack-user-token"))) | $f' "$f"; done
grep -rl 'mcp__slack-user-token__' groups/ container/skills/ 2>/dev/null
```

**Why.** The MCP was a convenience layer over the same token the proxy already injects. It failed to connect on every spawn (`failedMcpServers: slack-user-token`), no agent transcript ever called it, and the failure notice was read as "Slack is down". The credential boundary never depended on it.

**Fix.** Nothing in `container.json` has to change for the spawn to be clean — `enabled` is accepted and ignored, `also_allowed_in` / `onecli_secret_names` keep their meaning, and a leftover `mcpServers["slack-user-token"]` entry is dropped by the agent-runner with an `Ignored MCP server slack-user-token: retired` log line (`container/agent-runner/src/retired-mcp-servers.ts`) rather than failing to connect. Remove such an entry anyway so the config says what runs. Rewrite any instruction the detect step found to use `curl https://slack.com/api/<method>` (see *How the agent uses it*). Deploying needs an agent image rebuild (the binary and wrapper are gone from `container/Dockerfile`) and a host restart (the MCP registration is host code).

**Verify.** After the restart, in an owner-safe session: the session's SDK init no longer lists `slack-user-token` under `failedMcpServers`, `curl https://slack.com/api/auth.test` returns `"ok":true`, and the agent reads a pasted permalink. In a shared channel the host still logs `Slack user-token secret withheld for non-owner-safe session`.

**Rollback.** Revert the change and rebuild the image with the previous `container/Dockerfile`, then restart. No data or config was rewritten, so there is nothing else to restore.

## Where the bits live

| File | Role |
|---|---|
| `src/container-config.ts` (`SlackUserTokenConfig`) | Schema for `slack_user_token` in container.json |
| `src/modules/permissions/slack-user-token-gate.ts` | `isOwnerSafeSlackSession` — the owner-safe predicate (default: owner DM only) |
| `src/onecli-secrets.ts` (`slackUserTokenSecrets`) | Which merged secrets are the Slack user token |
| `src/container-runner.ts` (search `-noslack`) | Two-tier OneCLI identity — withholds the secret in non-owner-safe sessions |
| `src/capabilities.ts` (the `Slack` entry) | What the agent is told about Slack in this session |
| `groups/<folder>/container.json` (`slack_user_token`) | Override allow-list and explicit secret names |
| OneCLI vault | Stores the actual `xoxp-` token |
