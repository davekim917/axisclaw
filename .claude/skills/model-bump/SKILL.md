---
name: model-bump
description: "Adopt a newly released Anthropic or OpenAI model across the fleet: move the install default and family alias, bump the pinned CLI/SDK that must know the new id, ship the breaking-change contract (CHANGELOG, migration doc, versions.json) in the first push, then repin whatever should follow (groups, channel wirings, scheduled tasks, subagent defs, session stickies). Also answers 'what model/effort runs where'. Triggers: 'Opus X is out', 'new GPT model', 'bump the default model', 'make -m opus resolve to', 'move <agent/task> to <model>', 'model inventory'. Host session only."
---

# Model bump

A model release touches three layers. Only the first two need a PR.

| Layer | Where | How it changes |
|---|---|---|
| **Install default + aliases** | `src/flag-parser.ts` (`DEFAULT_OPUS_MODEL` / `_SONNET_` / `_HAIKU_`, `DEFAULT_FABLE_MODEL`, `MODEL_ALIAS_MAP`, `MODEL_EFFORT_SUPPORT`), `CODEX_FAMILY_DEFAULTS` (`src/codex-model-families.ts`); Claude family default effort in `defaultEffortForModel` (`container/agent-runner/src/providers/claude.ts`); `DEFAULT_CODEX_MODEL` / `DEFAULT_CODEX_EFFORT` (`container/agent-runner/src/providers/codex.ts`) | PR → deploy → image rebuild |
| **Runtime that must know the id** | `container/Dockerfile` `CLAUDE_CODE_VERSION` + `@anthropic-ai/claude-agent-sdk` in `container/agent-runner/package.json` (same patch number); `CODEX_VERSION` | same PR |
| **Fleet pins** | `groups/<g>/container.json`, channel wirings, task pins, subagent frontmatter, session stickies | `ncl` / file edits, no deploy |

**Pins that name a family — `opus` / `sonnet` / `haiku` / `fable`, or Codex `sol` / `luna` / `astra` / `terra` — follow that family's default automatically, on every write path; full ids (`claude-opus-5[1m]`, `gpt-6-sol`) and version aliases (`opus5`, `fable51`, `gpt6-sol`) do not.** The family names are stored as typed and resolved at use:
- **Claude** (`FAMILY_DEFAULTS`, `src/flag-parser.ts`): the host resolves a group/wiring/fallback value at spawn, and the CLI resolves a per-turn or subagent family word through `ANTHROPIC_DEFAULT_<FAMILY>_MODEL`, which `claudeSpawnEnv` (`src/claude-spawn-defaults.ts`) sets from the same constants.
- **Codex** (`CODEX_FAMILY_DEFAULTS`, `src/codex-model-families.ts`): the Codex CLI has no aliases, so the host sends the map to every container as `NANOCLAW_CODEX_MODEL_ALIASES` and the Codex provider resolves every model value through it (`resolveCodexFamily`, `container/agent-runner/src/providers/model-vocabulary.ts`; the map is emitted by `modelAliasEnv`, `src/container-runner.ts`). A container spawned before the host carried the map ignores a family word (logged) instead of sending it.

`ncl tasks list --json` shows a task pinned with `--model sol` as `sol`. When the user wants "the current X", write the family name. A Fable or Codex bump therefore means moving `DEFAULT_FABLE_MODEL` / the `CODEX_FAMILY_DEFAULTS` entry (and `DEFAULT_CODEX_MODEL`, kept equal to `sol` by `setup/lib/codex-model-min-cli.test.ts`), *and* repinning every full id the step-1 inventory finds: task pins, stickies, channel wirings (`messaging_group_agents.default_model`), group `container.json` `model` / legacy `defaultModel` / `providerConfig.model` / `providerFallback.model`, and, for Codex, a host `CODEX_MODEL` if the step-1 check finds one (step 4).

## 1. Inventory: what runs where

Check a user's claim ("X is on Sonnet") against what actually ran before changing anything. It is often a stale session sticky, not a pin.

```bash
# Group config (authoritative). An indented line is inside providerConfig OR providerFallback: open the file to tell which.
grep -HE '"(provider|model|effort|reasoning_effort|defaultModel|defaultEffort)":' groups/*/container.json   # defaultModel/defaultEffort = legacy keys, still honoured
# Host-wide Codex default (below providerConfig.model, above DEFAULT_CODEX_MODEL). Check BOTH sources:
# the host loads .env into process.env after exec, so the unit's environment alone misses it (loadEnvIntoProcess in src/main.ts).
# Either one set = the effective default. The environ wins over .env, because .env never overrides an existing key (loadEnvIntoProcess in src/main.ts).
# This reads the unit's configuration, so it matches the running host only if the unit hasn't changed since the host started.
# Never read /proc/<pid>/environ for this: it holds the host's tokens, and agents are blocked from it. If the unit lists EnvironmentFiles, grep those too;
# a CODEX_MODEL in PassEnvironment or UnsetEnvironment also changes the answer.
systemctl show nanoclaw-v2 -p Environment --value | grep -oE '(^| )CODEX_MODEL=[^ ]*'; systemctl show nanoclaw-v2 -p EnvironmentFiles -p PassEnvironment -p UnsetEnvironment
grep -E '^\s*CODEX_MODEL=' .env
# Channel wiring overrides
pnpm exec tsx scripts/q.ts data/v2.db "select mga.id, mg.name, mga.agent_group_id, mga.default_model, mga.default_effort from messaging_group_agents mga join messaging_groups mg on mg.id = mga.messaging_group_id where coalesce(mga.default_model,'') <> '' or coalesce(mga.default_effort,'') <> ''"
# Scheduled-task pins
ncl tasks list --json   # rows with model_pin / effort_pin
# Reviewer and verifier commands name no Codex id: they pass `-m sol`, and codex-exec.sh (also the `codex` shim on the host PATH and in containers)
# resolves it from CODEX_FAMILY_DEFAULTS at call time and gives every new `codex exec` run with no model and no `--oss` the sol id (resume and fork keep their thread's). Nothing to edit there on a bump.
# A `model =` line still governs codex started outside that wrapper (interactive, app-server, top-level `codex review`); with none, codex runs
# the first listed model of its server catalog (`codex debug models`). Set an existing line to the new Sol id.
grep -Hn '^model = ' ~/.codex/config.toml ~/.codex-secondary/config.toml
# Full model ids written into plugins or trunk instructions: none should remain. A hit in a command is a regression to fix, not to bump;
# recorded runs (docs/specs/*/run.md, evals/review-recall/cases) and test fixtures are history and stay as written.
grep -rnE 'gpt-[0-9]' ~/plugins --include=*.md --include=*.json --include=*.mjs --include=*.toml -l --exclude-dir=node_modules --exclude-dir=.git
# Subagent defs: group-local, then plugin agents
grep -rHE '^(model|effort):' groups/*/.claude/agents
find ~/plugins -type d -name agents -not -path '*/node_modules/*' -exec grep -rHE '^(model|effort):' {} +   # plugin agents (delegation roles live here, not in trunk)
# What actually ran
pnpm exec tsx scripts/q.ts data/v2.db "select agent_group_id, trigger, model, effort, count(*) from turn_usage where ts > '<ISO since>' group by 1,2,3,4 order by 1"
```

Session stickies: use the `outbound.db` sweep in the **Detect** block of `docs/codex-default-model.md` (change the `like` pattern to the id you are looking for).

## 2. Does the image's CLI serve the id?

Test against the **container's** pinned CLI, never the host's.

Use **this install's** image. Each install has its own image name (`container/build.sh:39-44`), and a group with `imageTag` in its `container.json` spawns from that image instead (`spawnImageRef`, `src/container-runner.ts`). If you're probing for one group, use its running container's image.

- **Claude**: an id the CLI binary doesn't contain silently loses its family behaviour (1M window, effort ladder). Grep the image, with the current default as a control:
  ```bash
  # From the install root, not a worktree: the name is derived from the checkout path.
  IMG=$(pnpm exec tsx -e "import('./src/config.ts').then(m => console.log(m.CONTAINER_IMAGE))" | tail -1)
  docker run --rm --entrypoint sh "$IMG" -c 'p=$(find / -path /proc -prune -o -type d -path "*@anthropic-ai/claude-code" -print 2>/dev/null | head -1); grep -rlao "<new-id>" "$p" | wc -l'
  ```
  If the count is 0, the id needs a newer CLI. Take the audited latest (step 3), which must contain the id; if it doesn't, the model can't be adopted yet.
- **Codex**: the server gates new models **by client version**, and the binary's catalog doesn't list them either way. Grepping proves nothing. Probe each candidate version with a real call under the fleet's auth (ChatGPT account): `codex exec -m <new-id> -c model_reasoning_effort=<effort> "reply ok"`. On 2026-09-22 `gpt-6-sol` returned HTTP 400 on 0.154.0 and worked on 0.155.1. Move the container's CLI with the audited `docker:codex` item (step 3), and keep it equal to the host's `codex --version`.

## 3. The PR: everything in the first push

Work in a scratch worktree off `origin/main`, never the live checkout. **One PR = the runtime change only.** Tooling, inventory scripts, and review-policy changes go in their own PRs.

Code:
- New Claude id: add pinned aliases to `MODEL_ALIAS_MAP` (e.g. `opus55`, `opus5-5`, `opus-5-5` → `claude-opus-5-5[1m]`; Opus and Fable always carry `[1m]`), and add a `MODEL_EFFORT_SUPPORT` row.
- Default: change the constant for the family that shipped: `DEFAULT_OPUS_MODEL`, `DEFAULT_SONNET_MODEL`, `DEFAULT_HAIKU_MODEL`, or `DEFAULT_FABLE_MODEL` (`src/flag-parser.ts`; bare `opus`/`sonnet`/`haiku`/`fable` resolve through these), or, for Codex, that family's entry in `CODEX_FAMILY_DEFAULTS` (`src/codex-model-families.ts`) and, for Sol, `DEFAULT_CODEX_MODEL` with it (`setup/lib/codex-model-min-cli.test.ts` fails when the two differ). Never add a bare family name to `MODEL_ALIAS_MAP` or `CODEX_MODEL_ALIAS_MAP`: those resolve at write and would freeze the pin. Update that family's resolution tests in `src/flag-parser.test.ts`.
- Default effort: `defaultEffortForModel` is the only place a Claude family default lives (`src/claude-spawn-defaults.ts` derives none). For Codex it is `DEFAULT_CODEX_EFFORT`.
- CLI/SDK pins: never hand-edit the manifests. Go through the audited flow (`docs/dependency-updates.md`), which rejects prerelease and yanked releases and regenerates the lock deterministically:
  ```bash
  bun scripts/container-updates.ts audit --format json        # item ids: docker:claude-code, bun:@anthropic-ai/claude-agent-sdk, docker:codex
  bun scripts/container-updates.ts apply --repo <worktree> --items docker:claude-code,bun:@anthropic-ai/claude-agent-sdk   # Claude bump
  bun scripts/container-updates.ts apply --repo <worktree> --items docker:codex                                             # Codex bump
  ```
  Then record the new pins in **`versions.json`**. `setup/lib/image-version-pins.test.ts` fails if `versions.json` drifts from the Dockerfile or `package.json`, or if claude-code and the SDK differ in patch number. If the audited latest versions of the two differ in patch number, stop and ask; don't hand-pick a pair. The SDK bump changes the deps hash, and spawns refuse until the image is rebuilt (`src/agent-runner-image-check.ts`), so the package edit and the rebuild ship together.
- New Codex id: add its `MIN_CODEX_CLI` row in `setup/lib/codex-model-min-cli.test.ts` with the minimum version the step-2 probe proved. The test fails when `DEFAULT_CODEX_MODEL` or any `CODEX_FAMILY_DEFAULTS` target has no row; it reads the map, so a new family is covered automatically. A new family name also goes into the runner's `CODEX_FAMILY_NAMES` (`container/agent-runner/src/providers/model-vocabulary.ts`), which the same test checks against the host map.

Contract (CONTRIBUTING.md "Breaking Changes"). A moved default is breaking:
- A `[BREAKING]` CHANGELOG entry saying what moves, what's required (CLI minimum, image rebuild), and a link to the migration doc. Anything particular to the release goes here too: an account requirement, a setting the new model refuses, a price.
- **Claude family:** one row per moved id in the Releases table of `docs/claude-default-model.md`, and link the CHANGELOG entry to `#how-a-family-bump-behaves`. Write no new section and rewrite no prose: that section holds for every bump. Change it only when the bump proves a sentence in it wrong, and then fix that sentence.
- **Codex family:** a migration section in `docs/codex-default-model.md` with **detect / why / fix / verify / rollback**, and mark the old section as history. Facts an earlier draft got wrong:
  - a pure task fire ignores session stickies (`effectiveTurnSettings`, `container/agent-runner/src/poll-loop.ts`);
  - a wiring outranks `providerConfig.model`, the opposite of Claude, and `providerConfig.model` outranks a group `model` and a legacy `defaultModel` (step 4);
  - a host restart **adopts** running containers, which keep their spawn-time runner and CLI. Tell operators to recycle with `ncl groups restart`.

Tests:
- Resolution tests reference `DEFAULT_OPUS_MODEL`. The one deliberate literal is `claude_spawn_env_matches_the_live_fleet_baseline` (`src/claude-spawn-defaults.test.ts`); change it on purpose.
- A family-effort change also moves the container tests in `container/agent-runner/src/providers/`: `claude.configSchema`, `claude.resolvedModelEffort`, `claude.spawnEndToEnd`, `claude.fallbackConfig`, `claude.turn-usage-effort`.
- Run them throttled, per CLAUDE.md "Development": the host files you touched plus `setup/lib/image-version-pins.test.ts` and `setup/lib/codex-model-min-cli.test.ts`; in the container, `bun test src/providers/` and `bun run typecheck`.
- Regenerate the ratchet: `pnpm run ratchet:report -- --write`.

Then follow the repo's merge gate. Deploy is the deployer's job, and the restart needs operator approval.

### Before the host restart: per-group images

A group with `imageTag` in its `container.json` spawns from that image (`spawnImageRef`, `src/container-runner.ts`), not from the base. List them with `grep -HE '"imageTag"' groups/*/container.json`. What to do depends on how the image was made:

- **Package image** (tag `<image base>:<group-id>`, built by `install_packages`): nothing. A per-group image must be built on the current base, so any base rebuild makes it stale, and the host rebuilds it at boot (`prewarmAgentGroupImages`, `src/container-runner.ts`). Until that ends, the group's new spawns are refused and retried. Don't run `ncl groups restart --rebuild` for this: it also kills the group's in-flight work.
- **The base image's own tag:** nothing. The deploy rebuilds it.
- **Operator image** (any other tag): nothing rebuilds it, and `--rebuild` fails ("No packages to install", `buildAgentGroupImage`) or builds a different tag. Left alone, it breaks in one of three ways:
  - Codex-only bump: the deps hash doesn't change, so the group spawns the new default on its old baked CLI and gets the HTTP 400.
  - Claude SDK bump, image with a deps label: every new spawn is refused (`checkAgentRunnerDepsDrift`, `src/agent-runner-image-check.ts`).
  - Claude SDK bump, image with no deps label: the check passes, nothing is logged, and it runs the old CLI with the new defaults.

  So build it with its own process on a base built from the bump's commit (`./container/build.sh <candidate tag>`), under a **new** tag, and just before running `scripts/deploy.sh` point the group at it: `ncl groups config update --id <group-id> --image-tag <new tag>`. Switching after the restart leaves a gap in which a message waiting at boot can start the old image. On an SDK bump the running host refuses the new image until it restarts, so the group's new containers pause for the whole deploy run; a refused message stays due, the host sweep retries it every 60 seconds, and it expires only after `PENDING_MESSAGE_MAX_AGE_HOURS` (default 24). On a Codex-only bump the running host accepts it. If the deploy rolls back, set the old tag again: the rollback (`src/deploy-crash-guard.ts`) restores the base image, not a group's tag.

## 4. Fleet pins (no deploy)

**Never pin a live task or wiring to an id the running image can't serve.** Wait until the deploy that carries the CLI is live.

**Deployed is not enough for task pins and stickies.** They apply per turn inside whatever container is already running (`effectiveTurnSettings`, `container/agent-runner/src/poll-loop.ts`; `resolveQueryModel`, `container/agent-runner/src/providers/codex.ts`). A host restart *adopts* running containers, and they keep their old CLI. So a repin right after deploy can send the new id to an old-CLI container; for Codex that's the HTTP 400. Before repinning a task or setting a sticky:
1. Check that the session's container is gone or on the new image. Find it in `docker ps` by its `nanoclaw-session=<session-id>` label, or all of a group's containers by `nanoclaw-group=<agent-group-id>` (the id, not the folder: `CONTAINER_GROUP_LABEL_KEY` in `src/container-runner.ts`, fed `agentGroup.id`; the two coincide only for groups whose id is their folder name). Then compare `docker inspect -f '{{.Image}}' <container>` (always a `sha256:` id) with `docker image inspect -f '{{.Id}}' "$IMG"` (`$IMG` from step 2; for an `imageTag` group, that group's own tag). As a quick visual check: after the base rebuild, `docker ps`'s IMAGE column shows a bare hex id for an old-image container instead of the tag.
2. If it's still on the old image, recycle the group first with `ncl groups restart --id <group-id>`, at a quiet moment.
3. For `ncl tasks repin --all`, which repins every group at once: run the step-5 rollover listing first, and recycle every group that still has an old-image container.

```bash
ncl tasks update --id <series> --group <ag-id> --model opus --effort low       # "" clears
ncl tasks repin --all --from-model <old> --to-model <new> --dry-run             # bulk; literal match, see `ncl tasks help repin`
ncl tasks repin --all --from-model <old> --to-model <new>                       # then apply, after reviewing the dry-run report
ncl wirings update <mga-id> --default-model opus --default-effort low          # "" clears; applies at the next spawn, a running session keeps its old value
ncl groups config update --id <ag-id> --model <full-id> --effort medium        # writes DB + container.json; applies at restart
```

- **`groups config update --model` also clears `providerConfig.model`** (`writeContainerConfigScalars`, `src/container-config.ts`) and outranks a legacy `defaultModel`, so one command repins a group whichever of the three held the old id. On a Claude group that also uncovers any channel wiring the old `providerConfig.model` was hiding, and the wiring then wins over the new pin: check the group's wirings (step 1) and pin those too. `--effort` does the same for `providerConfig.effort` and `reasoning_effort`. **`providerFallback.model` has no `ncl` verb**; edit it in `groups/<g>/container.json` directly:
  - check `git -C groups status` first, since another session may have uncommitted edits;
  - the edit applies at the group's next restart;
  - the `container_configs` DB projection doesn't see it, so `ncl groups config get` won't show it. Read the file to confirm.

- **Host `CODEX_MODEL`** (found by the step-1 check) overrides `DEFAULT_CODEX_MODEL` for every Codex group with nothing more specific set. A family word there (`astra`) follows the bump through the family map; a full id doesn't, so the bump does nothing for those groups while it's set. Change or remove it at its source: the service unit's environment wins (`systemctl show nanoclaw-v2 -p Environment`, set in a unit drop-in, or an `EnvironmentFile` or `PassEnvironment` entry if step 1 showed one); otherwise `.env`, since `.env` never overrides an existing key (`loadEnvIntoProcess`, `src/main.ts`). The host reads it once at startup, and each container gets it at spawn (`src/providers/codex.ts`). So the change needs a host restart (operator approval) and then a recycle of each running Codex group.

- **Subagent defs**: edit the canonical source.
  - Group-local: `groups/<g>/.claude/agents/*.md`. Check `git -C groups status` first; another session may have uncommitted edits.
  - Plugin agents: the plugin's own repo.
  - `.codex/agents/*.toml` carrying `# managed by nanoclaw codex-sync` are generated mirrors (`src/codex-sync.ts`); never edit one.
  - Keep model names out of descriptions and prose. Frontmatter is the only place a model is named.
- **Session stickies** come from a chat `-m`/`-e`, which writes `sticky_model`/`sticky_effort` to that session's `outbound.db` `session_state` (`setStickyModel` in `applyFlagBatch`, `container/agent-runner/src/poll-loop.ts`). They override the wiring and the group for that session only. A bump moves one stored as a family word and leaves one stored as a full id or version alias. Report them; clear or set one only when asked. There is no `ncl` verb. The container owns `outbound.db`, so write only while that session's container is stopped: check `sessions.container_status` and the `nanoclaw-session` label in `docker ps`.
- **A task pin covers the task's own fires only.** The support poller also passes its pin to the issue threads it dispatches to, but as a one-turn flag on its own seed and customer-reply messages (`getSupportTaskContext`, `src/modules/support-threads/dispatch.ts`), so it never becomes a thread sticky. A human reply in a task post's thread routes to that channel's thread session. That session's order depends on the provider:
  - **Claude**: sticky → `providerConfig.model` → wiring → `container.json` `model` → legacy `defaultModel` → install default. The host folds the last four into `NANOCLAW_CLAUDE_MODEL` (`modelLayers`, `src/claude-spawn-defaults.ts`), and the runner puts `providerConfig.model` above that env (the `rawModel` chain, `container/agent-runner/src/providers/claude.ts`). **Setting the wiring does nothing for a Claude group whose `providerConfig` sets a model**; change that group's config instead.
  - **Codex**: sticky (per turn, `container/agent-runner/src/providers/codex.ts`) → wiring → `providerConfig.model` → `container.json` `model` → legacy `defaultModel` → host `CODEX_MODEL` env → install default. The host sends only the wiring, as `NANOCLAW_CODEX_MODEL_OVERRIDE` (`providerSpawnDefaultEnvArgs`, `src/container-runner.ts`); the runner reads the other three from the file in that order (`resolvedChannelModel`, `container/agent-runner/src/config.ts`). So the wiring is the only stored pin above a Codex group's `providerConfig.model`: `ncl groups config update --model` repins every channel that has no wiring model, a channel with one needs `ncl wirings update` as well, and a hand edit of `model` does nothing while `providerConfig.model` is set. Below all of those, the host's own `CODEX_MODEL` env is forwarded to the container (`src/providers/codex.ts`) and sits just above `DEFAULT_CODEX_MODEL` (`container/agent-runner/src/providers/codex.ts`): if it's set, it becomes the effective default, not the bump.

  To make follow-ups match the task, set the channel's wiring (subject to the Claude exception above), or send `-e <level>` in the thread.

## 5. Verify after deploy

- A fresh container's env shows the new default for the family that moved: `ANTHROPIC_DEFAULT_OPUS_MODEL`, `_SONNET_MODEL`, or `_HAIKU_MODEL` (`claudeSpawnEnv`, `src/claude-spawn-defaults.ts`). Unpinned groups run Opus, so a Sonnet, Haiku, or Fable bump shows in `turn_usage` only on a turn pinned to that family. For Codex, `docker exec <c> codex --version` shows the new CLI.
- `turn_usage` shows the new id for unpinned work. A config write proves only that the config was written.
- Every `imageTag` group's running container is on its rebuilt image (see "Before the host restart").
- Rollover: use plain `docker ps --format '{{.Names}} {{.Image}} {{.Label "nanoclaw-session"}}'`. `--filter ancestor=<old id>` misses containers whose image is now untagged. An old-image container is not a reason to kill in-flight work. Report it, and let it roll over or be recycled at a quiet moment.
