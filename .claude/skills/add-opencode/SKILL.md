---
name: add-opencode
description: Run an agent group on OpenCode (OpenRouter, OpenAI, Google, DeepSeek, OpenCode Go, and more) instead of the Anthropic Agent SDK. Registers the model provider's key in the vault and switches the group with `ncl groups config update --provider opencode2`.
---

# OpenCode agent provider

The OpenCode runtime ships in trunk and in the agent image, as the provider
`opencode2`. There is nothing to copy or install: this skill gives a group a key,
a model and the switch. The older provider `opencode` (OpenCode 1.x) was removed:
a group or command that names it is refused with a message naming `opencode2`.

## Configure

### 1. Credential

Credentials: every OpenCode credential lives in the OneCLI vault, registered with the provider's `--host-pattern` (e.g. `api.deepseek.com`, `openrouter.ai`). No `auth.json` is ever staged into a container: OpenCode sends the key `placeholder`, and the gateway replaces it on the way out through `HTTPS_PROXY`. The key never lives in `.env`, on disk, or in the container environment.

Grant a secret through the workgroup or the group, never `onecli agents set-secrets`: each spawn reconciles the agent's grants to exactly what the workgroup and the group's `container.json` declare, so a direct grant is undone at the next spawn.

```bash
ncl secrets grant --name <vault name> --workgroups <workgroup-id>   # every member of the workgroup
ncl secrets grant --name <vault name> --groups <group-id>           # one group (its container.json onecliSecrets)
```

**One OpenCode key per agent.** Secrets whose host pattern is exactly `opencode.ai` are the exception to the union: the spawn grants exactly one, chosen in this order (`resolveSpawnSecrets`, `src/onecli-secrets.ts`):

1. the group's own, from its `container.json` `onecliSecrets`;
2. else its workgroup's;
3. else the fleet default, `NANOCLAW_OPENCODE_FLEET_SECRET` in `.env` (unset: none).

The losers are withheld and the host logs them. The gateway applies every matching secret and the last header write wins, over vault rows it reads in no defined order, so granting two would pick one at random. Within one level the first declared wins, and a level that lists the fleet secret itself has not declared its own. A new group therefore needs nothing: it inherits its workgroup's key or the fleet default. Give an agent or a workgroup its own account only when it needs separate billing or limits:

```bash
onecli secrets create --name "OpenCode-Go-<label>" --type generic \
  --value YOUR_GO_KEY --host-pattern opencode.ai --path-pattern "/zen/go/*" \
  --header-name "Authorization" --value-format "Bearer {value}"
ncl secrets grant --name "OpenCode-Go-<label>" --groups <group-id>      # or --workgroups <workgroup-id>
```

Each example below gives the `provider/model-id` to pass to `ncl … --model` plus
its OneCLI credential registration. **Nothing about the model goes in `.env`.**

#### Example: DeepSeek

Model id for `--model`: `deepseek/deepseek-chat`. Register the key:

```bash
onecli secrets create --name "DeepSeek" --type generic \
  --value YOUR_KEY --host-pattern "api.deepseek.com" \
  --header-name "Authorization" --value-format "Bearer {value}"
```

#### Example: OpenRouter

Model id for `--model`: `openrouter/anthropic/claude-sonnet-4`. Register the key:

```bash
onecli secrets create --name "OpenRouter" --type generic \
  --value YOUR_KEY --host-pattern "openrouter.ai" \
  --header-name "Authorization" --value-format "Bearer {value}"
```

#### Example: Anthropic

Model id for `--model`: `anthropic/claude-sonnet-4-20250514`. OpenCode's
Anthropic SDK sends the key as `x-api-key`, so an `anthropic/*` model needs an
Anthropic **API key** in the vault, registered with `--type anthropic`: the
gateway sets `x-api-key` for an `sk-ant-api…` value. A Claude subscription
OAuth token (`sk-ant-oat…`) does not work here: the gateway only replaces an
`Authorization` header, which this SDK never sends, so the request leaves with
the placeholder and fails with 401.

On a host that runs Claude on a subscription token (`CLAUDE_CODE_OAUTH_TOKEN`),
every container takes `api.anthropic.com` off the proxy so Claude's own
token rotation works, and the gateway then never sees OpenCode's Anthropic
calls. The runner refuses an `anthropic/*` model there with an error naming
the bypass; use one only on a host without that token.

```bash
onecli secrets create --name "Anthropic-API-<label>" --type anthropic \
  --value YOUR_SK_ANT_API_KEY --host-pattern api.anthropic.com
ncl secrets grant --name "Anthropic-API-<label>" --groups <group-id>
```

#### OpenCode Zen is not available

A group model on Zen (an `opencode/<id>` slug) is refused on every turn: the
managed config withholds that provider, because a stored Zen sign-in would let
OpenCode load a config document from outside. Use `opencode-go/…` instead.

#### OpenCode Go (the default provider)

The code default model is an `opencode-go/*` slug. OpenCode Go takes the key as
`Authorization: Bearer`, and OpenCode sends the `x-opencode-session` header on
its own for every `opencode*` provider. The path pattern must cover the path
the pinned CLI calls; the pinned build calls `/zen/go/v1/…`:

```bash
onecli secrets create --name "OpenCode-Go" --type generic \
  --value YOUR_GO_KEY --host-pattern opencode.ai --path-pattern "/zen/go/*" \
  --header-name "Authorization" --value-format "Bearer {value}"
ncl secrets grant --name OpenCode-Go --workgroups <workgroup-id>   # or set NANOCLAW_OPENCODE_FLEET_SECRET=OpenCode-Go
```

models.dev already lists Go under `/inference/go/…`; a CLI bump that follows
it sends Go calls past this pattern with the placeholder, so re-check the path
in the gateway log (`docker logs onecli | grep opencode.ai`) on every
`OPENCODE2_VERSION` bump.

### 2. MCP servers the group may use

The group needs an entry in `NANOCLAW_OPENCODE2_MCP_GRANTS`, even when it uses only
the built-in server: without one its spawn is refused. Propose it with
`scripts/opencode2-grants.ts`; the host reads it at startup. The other preconditions
are in [provider migration](../../../docs/provider-migration.md#opencode-2-opencode2).

### 3. Switch the group

```bash
ncl groups config update --id <group-id> --provider opencode2
ncl groups config update --id <group-id> --model deepseek/deepseek-chat --effort high   # optional
ncl groups restart --id <group-id>
```

With no model set, the group runs the code default `opencode-go/deepseek-v4.1-flash`
at effort `high`: right for an OpenCode Go key, wrong for any other provider, so a
non-Go group **must** set `--model`. The model provider is the slug's prefix
(`opencode-go/…` → Go, `deepseek/…` → DeepSeek). Effort accepts
`low|medium|high|max`. Model, provider and effort are never read from `.env`.

Do not hand-edit `groups/<folder>/container.json` or legacy
`agent_groups.agent_provider` fields.

## Verify

Send the group a message, then check the answer and the gateway log:

```bash
ncl groups config get --id <group-id> | grep provider     # opencode2
docker logs --since 10m onecli 2>&1 | grep opencode.ai | tail   # status=200
```
