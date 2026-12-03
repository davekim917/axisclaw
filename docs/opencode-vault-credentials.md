# OpenCode credentials move to the OneCLI vault

OpenCode containers, and the headless `opencode` in every Claude and Codex container, no longer receive an
`auth.json`. OpenCode sends the key `placeholder` and the OneCLI gateway replaces it with the vault secret for the
request's host. The per-group `~/.local/share/opencode-<folder>/auth.json` files are no longer read.

## Detect

You are affected if any OpenCode group, or any agent that runs `opencode` headless, relied on a scoped file:

```bash
ls ~/.local/share/opencode-*/auth.json 2>/dev/null
```

Then check that a vault secret on `opencode.ai` reaches each group (by name; values are never listed):

```bash
onecli secrets list | jq -r '.data[] | select(.hostPattern=="opencode.ai") | "\(.name)\t\(.pathPattern)"'
pnpm exec tsx scripts/q.ts data/v2.db "SELECT id, onecli_secrets FROM workgroups"
grep -E '^NANOCLAW_OPENCODE_FLEET_SECRET=' .env
```

A group with no OpenCode secret at its own level, its workgroup's, or the fleet default sends its OpenCode requests
with the placeholder and gets 401.

## Why

The scoped files had to be created by hand for every new group, and a file staged into a container is a credential the
agent can read. The vault keeps the key out of the container entirely and lets a grant, not a file, decide which
account an agent uses.

## Fix

1. Create the Go key in the vault, if it is not there yet:

   ```bash
   onecli secrets create --name "OpenCode-Go" --type generic \
     --value YOUR_GO_KEY --host-pattern opencode.ai --path-pattern "/zen/go/*" \
     --header-name "Authorization" --value-format "Bearer {value}"
   ```

2. Grant it, either per workgroup (`ncl secrets grant --name OpenCode-Go --workgroups <id>`) or once for the fleet:
   `NANOCLAW_OPENCODE_FLEET_SECRET=OpenCode-Go` in `.env`. A fleet value that is not a vault secret on `opencode.ai`
   is ignored with an error in the host log. Once it is set, every spawn reconciles the agent's grants, so a group
   that declared no secrets before loses any grant made by hand with `onecli agents set-secrets`.
3. A group that used its own OpenCode account gets its own secret, granted to the group:
   `ncl secrets grant --name <its secret> --groups <group-id>`. The spawn grants exactly one `opencode.ai` secret per
   agent: the group's own, else the workgroup's, else the fleet default.
4. An `anthropic/*` OpenCode model needs an Anthropic API key (`sk-ant-api…`) registered with `--type anthropic` on
   `api.anthropic.com` and granted to that group. A Claude subscription token does not work for OpenCode, and on a
   host that sets `CLAUDE_CODE_OAUTH_TOKEN` the runner refuses `anthropic/*` outright: that host takes
   `api.anthropic.com` off the proxy in every container, so the gateway never sees the call.
5. Restart the host. Once Verify passes, delete the scoped files. A directory that still holds an `auth.json` is skipped
   by the agent and skill mirror, so its `agent/` and `skill/` copies stop updating until the file is gone:

   ```bash
   rm ~/.local/share/opencode-*/auth.json
   ```

## Verify

After a group's next turn, the gateway log shows its OpenCode calls authenticated:

```bash
docker logs --since 10m onecli 2>&1 | grep 'opencode.ai' | grep -o 'url=[^ ]* status=[0-9]*' | tail
```

`status=200` on `/zen/go/v1/chat/completions` is the pass. `status=401` means no granted secret matched that path.

## Rollback

Revert the change and restart the host. Rollback needs the scoped files: keep them until the new route is verified,
or recreate each with `opencode providers login` under a throwaway `XDG_DATA_HOME`.


## Short model names

Each registry model can carry a short `-m` word, declared once as `alias` on its
entry in `container/agent-runner/src/providers/opencode-custom-models.json`.
The host reads that file and hands the runner the resulting map at spawn as
`NANOCLAW_OPENCODE_MODEL_ALIASES`, as it does the Codex family words:

| Word | Model |
|---|---|
| `ergo` | `bedrock-runtime/global.amazon.ergo-1.0` |
| `savant` | `subq/subq-savant-latest` |

The word works wherever an OpenCode group takes a model: `-m`/`-m1`, `ncl groups
config update --model` and `ncl tasks … --model`. It is stored as
typed and resolved when a container starts or a turn runs, so it names the last
registry entry that declares it: adding `"alias": "ergo"` to a newer Ergo entry
moves every `ergo` pin there with the next deploy and the next container start.
Bedrock publishes no moving id for Ergo (only the versioned `amazon.ergo-1.0`
behind the `us.`/`global.` profiles), so `ergo` follows the registry; `savant`
names SubQ's own moving `subq-savant-latest`. The words resolve only for an
OpenCode group, and an unknown word is refused with the list of short names.

## Amazon Bedrock (Ergo 1.0)

Model id for `--model`: `bedrock-runtime/global.amazon.ergo-1.0` (or
`bedrock-runtime/us.amazon.ergo-1.0` to stay in US regions; the base id
`amazon.ergo-1.0` cannot be called). `bedrock-runtime` is not in OpenCode's
catalog; the runner declares it (`container/agent-runner/src/providers/opencode-custom-providers.ts`)
with OpenCode's bundled `@ai-sdk/openai-compatible` package, the endpoint
`https://bedrock-runtime.<region>.amazonaws.com/openai/v1`, a 1,048,568-token
context and a 32,000-token output limit (the most OpenCode requests per call).

1. Create a Bedrock API key in the AWS console (Bedrock → API keys) on an IAM
   identity holding AWS's Ergo policy (on its "Use Amazon Ergo-1.0 with coding
   tools" page): `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream`
   on `arn:aws:bedrock:*:*:inference-profile/<profile>` for the profile the group
   selects, and on `arn:aws:bedrock:*::foundation-model/amazon.ergo-1.0`, whose
   `*` region covers every region the profile routes to and the region-less ARN.
   The key's IAM user also needs `bedrock:CallWithBearerToken`: without it AWS
   refuses every call made with the key, whatever its invoke permissions. Take
   the key in through the form, never chat. The host pattern's region must be
   the region the group calls:

   ```bash
   ncl secrets intake --name Bedrock-API-Key \
     --host-pattern bedrock-runtime.us-east-2.amazonaws.com --path-pattern "/openai/v1/*" \
     --workgroups <workgroup-id>
   ```

   The intake defaults are the ones Bedrock takes: header `Authorization`,
   format `Bearer {value}`. `--path-pattern` is optional; without it the key is
   sent on every path of that host. An existing secret is granted with
   `ncl secrets grant --name Bedrock-API-Key --workgroups <workgroup-id>`.

2. The region defaults to `us-east-2`. Another one goes in `.env` as
   `OPENCODE_BEDROCK_REGION=<region>` (fleet) or
   `OPENCODE_BEDROCK_REGION_<FOLDER>=<region>` (one group, folder upper-cased,
   `-` → `_`); the runner refuses a value that is not a region name. The host
   reads `.env` only when it starts, so a region change needs a host restart
   before the group respawns, and the secret's host pattern changes with it. The
   `us.` profile is served only from a US region.
3. Select the model, and the effort if not the default `high`. Bedrock accepts
   `low|medium|high|max` (AWS's example uses `medium`); `none` is a 400 there
   and is never sent:

   ```bash
   ncl groups config update --id <group-id> --model bedrock-runtime/global.amazon.ergo-1.0 --effort medium
   ncl groups restart --id <group-id>
   ```

A group with the `aws` tool (or no `tools` list) has `amazonaws.com` in
`NO_PROXY`, which would send Bedrock calls past the gateway with the
placeholder key. The runner takes the entries covering the Bedrock host off
`NO_PROXY` for the OpenCode server process only; its shell commands and every
local MCP server, including one a project's own `opencode.json` declares, keep
the container's value. Remote MCP servers are the exception: the OpenCode server
calls them itself, so one on a host that only a removed entry kept direct now
goes through the gateway. A `NO_PROXY` of `*` cannot be worked
around, and the runner refuses to start.

Verify after the group's next turn: `docker logs --since 10m onecli 2>&1 | grep bedrock-runtime`
shows `status=200` on `/openai/v1/chat/completions`. A `403` with
`UnrecognizedClientException` means the key was not injected (no granted secret
matched the host and path) or the key has expired or been revoked. If the
secret's grant, host pattern and path pattern are right, rotate the key with
`ncl secrets intake --rotate --name Bedrock-API-Key`.

## SubQ (Savant 1.4)

Model id for `--model`: `subq/subq-savant-latest`, the alias SubQ moves to each
new Savant version; `subq/subq-savant-1.4` pins the current one. Both carry the
1.4 limits and parameter rules below, so a version the alias moves to with
different ones needs this entry updated. Unless SubQ gives the alias limits of its
own, it counts against the organization's shared rate-limit pool, the pinned id
against Savant's own. `subq` is not in OpenCode's catalog;
the runner declares it (`container/agent-runner/src/providers/opencode-custom-providers.ts`)
with OpenCode's bundled `@ai-sdk/openai-compatible` package, the endpoint
`https://api.subq.ai/v1`, a 4,000,000-token context (shared by input and
output; SubQ publishes no separate output cap) and a 32,000-token output limit,
the most OpenCode requests per call.

Savant samples at temperature 1 only and cannot turn reasoning off, so the
runner declares the model without a temperature (OpenCode then sends none, not
even its title agent's 0.5) and maps effort onto the three levels SubQ
documents: `low`→`low`, `medium`→`high`, `high`→`high`, `max`→`max`. An
OpenCode group's effort is one of `low|medium|high|max`; the host stores an
unset or unknown value as `high` and `xhigh` as `high`. Should `xhigh` reach
the runner it goes as `max`, and `none` sends no `reasoning_effort`.
NanoClaw's prompts never ask OpenCode for structured output, the one case where
OpenCode forces a tool call (`tool_choice: "required"`, which SubQ rejects); its
turns send `tool_choice: "auto"`. These rules belong to the `subq` provider, so
they hold for every model id under it. A `chat.params` plugin applies them to the
final request parameters, after a project `opencode.json`'s agent options merge:
it drops any temperature, keeps only an effort SubQ takes, and drops every other
option, since the SDK would send it as a body field.

1. Take the API key in through the form, never chat. The intake defaults are
   the ones SubQ takes: header `Authorization`, format `Bearer {value}`:

   ```bash
   ncl secrets intake --name SubQ-API --host-pattern api.subq.ai --workgroups <workgroup-id>
   ```

   An existing secret is granted with
   `ncl secrets grant --name SubQ-API --workgroups <workgroup-id>`.
2. Select the model, and the effort if not the default:

   ```bash
   ncl groups config update --id <group-id> --model subq/subq-savant-latest --effort medium
   ncl groups restart --id <group-id>
   ```

SubQ counts rate limits per organization. Its published defaults for
`subq-savant-1.4`'s own pool are 10 concurrent requests and 5,000,000 input
tokens a minute; the alias draws on the organization's shared pool unless it
has limits of its own; the console's Organization page shows both. Every step of a turn resends the
whole context, so a long session can hit those limits within a few steps a
minute (OpenCode retries the `429`). A smaller window declared through
`OPENCODE_MODEL_CONTEXT_LIMIT` and `OPENCODE_MODEL_OUTPUT_LIMIT` (both, for that
model) makes OpenCode compact earlier.

Verify after the group's next turn: `docker logs --since 10m onecli 2>&1 | grep api.subq.ai`
shows `status=200` on `/v1/chat/completions`. A `401` with `invalid_api_key`
means no granted secret matched the host, or the key was revoked.
