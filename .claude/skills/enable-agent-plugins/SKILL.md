---
name: enable-agent-plugins
description: Enable a ~/plugins/<name> plugin across all three container agent providers (Claude, Codex, OpenCode) with parity. Use after cloning a plugin repo into ~/plugins/ when you want its skills/commands — and, for "mode" plugins that inject a standing ruleset, its always-on file — available to every agent group. Default is all groups, with per-group opt-out. Also adds the plugin to the operator's own host CLIs (Claude Code, Codex, agy), but only the ones they ask for.
---

# Enable Agent Plugins

Bring a plugin in `~/plugins/<name>` to **all three** container agent providers with
parity. The container mount + `CLAUDE_PLUGINS_ROOT` already gives Claude groups any
plugin that carries a Claude manifest — this skill closes the gaps that aren't
automatic: missing manifests, and always-on activation on
Codex/OpenCode. Hook delivery is **conditional, and the condition is the manifest**:
Claude always fires a plugin's SessionStart hook, Codex fires it only for a plugin it
can register — one shipping `.codex-plugin/plugin.json` that declares a hook — and
OpenCode has no plugin loader, so no hook path at all.
A plugin that ships Codex hooks only as a per-project install template (`.codex/hooks.json`,
impeccable's layout) is made registerable: only when a container would trust none of the
plugin's own hooks (so nothing can be shadowed or run twice), and the template runs the same
command as the plugin's published Claude hook for an event, the enabler rebases that command onto
`${PLUGIN_ROOT}` in `.codex-plugin/nanoclaw-codex-hooks.json` and links it from a Codex
manifest NanoClaw generated (never one the plugin's repo tracks). `Codex hooks:` in the summary
is what the agent-runner's own registration and trust code reports (run through Bun), so
`bun` must be on PATH; without it the enabler stops before writing or retiring any Codex hook
file (manifests generated earlier in the same run stay, and a re-run is idempotent).
The one OpenCode exception is a module the host itself names in the container's OpenCode
config: the destructive guard and bootstrap's comment-rule feedback
(`src/providers/opencode2.ts`).

## Scope: containers by default; a host CLI only when the operator names it

A plain run delivers the plugin to the **fleet** and registers it with no host CLI: no
`codex plugin add`, no Claude marketplace, nothing under `~/.codex`, `~/.claude` or
`~/.gemini`. Host registration buys the fleet nothing. Containers strip every inherited
`[plugins.*]` / `[marketplaces.*]` table out of the host Codex config and register
fresh from `/workspace/plugins` at spawn
(`container/agent-runner/src/codex-companion-setup.ts`).

The operator's own CLIs are a separate, opt-in choice, made per plugin and per CLI. Ask
which host CLIs they want unless they already said, then pass exactly those:

```bash
pnpm exec tsx scripts/enable-agent-plugin.ts <name> --host claude,codex,agy   # or: --host all
```

Never add `--host` on your own: it changes the operator's terminal sessions. Each CLI's
own config is the record of what is registered, so there is no state file and a re-run
is safe. No host step writes under `~/plugins`, the tree every container mounts.

The host step is all-or-nothing. It is planned once, before the run writes anything,
the container side included, and that plan is the one applied: a CLI that will not run,
a host config it cannot read or a folder it refuses stops the run with "nothing was
changed". If a step fails later, what the host
step added is undone in reverse, the container side stays applied and the message says
so, and the command exits non-zero. The undo is confirmed by reading the CLIs back; a
registration still listed is reported as `UNDO INCOMPLETE` with its name. A registration
that was already there before the run is never removed, and a Codex re-copy of a plugin
that was already installed cannot be undone. Run one `--host` command at a time: a run
that fails undoes what was absent when it started, so it can remove a registration a
second run added meanwhile.

| Host CLI | What `--host` does | After `git pull` in the clone |
|---|---|---|
| **Claude Code** | `claude plugin marketplace add` then `claude plugin install <plugin>@<marketplace>` for each listed plugin that is on disk. A repo that ships no marketplace gets one under `~/.local/share/nanoclaw/host-marketplaces/claude/<name>/`, which lists the clone through a link | Nothing: a directory marketplace is read in place, live at the next session or `/reload-plugins` |
| **Codex** | `codex plugin marketplace add <clone>` and `codex plugin add <entry>@<marketplace>`, for exactly the entries the container's own Codex planner registers | Codex keeps a copy in `~/.codex/plugins/cache`. **If the repo has `.agents/plugins/marketplace.json`**, usually nothing: the `nanoclaw-codex-sync` service re-copies an enabled plugin listed there when a file under it changes. **If its only catalog is `.claude-plugin/marketplace.json`**, the service skips it: re-run `--host codex` after every pull. The service also reads `~/.codex/config.toml` only and ignores `dist/` and `build/`, so re-run whenever host Codex still shows the old version |
| **agy** | Links each skill into `~/.gemini/config/skills/<skill>/`, invoke-only ones included (agy honors `disable-model-invocation`) | Nothing for changed files; re-run when a skill gains or loses a file |

Limits to tell the operator, not discover later:

- **Host OpenCode is not selectable.** There is no `--host opencode`, and nothing here
  writes to `~/.config/opencode`. Skill copies an older version left there (marked
  `.nanoclaw-managed`) no longer update.
- **Host Claude Code is the user scope.** A project or local install of the same plugin
  is left alone and does not count as already installed.
- **A plugin denied for a runtime is skipped on that runtime's host CLI too.** The
  denial is the `denySiblings` list in the clone's `.nanoclaw-plugin.json`; `--deny` sets
  it for `claude`, `codex` and `opencode`, so an `agy` denial is written into that file by hand.
- **Host Codex registers what a Codex container would.** A repo the container planner
  skips (no marketplace or no Codex manifest, such as one whose only skill is a
  `SKILL.md` at its root) is reported as `SKIPPED` on the host too.
- **A host folder that is a link is refused.** If the agy skills folder, the Claude
  marketplace folder, the Codex home or Claude Code's config folder resolves into
  `~/plugins` or into any folder an entry there links to (dot-prefixed entries
  included), or a folder below one the script writes is a link, the run stops before
  changing anything.
- **agy gets skills only.** A plugin's hooks and always-on ruleset do not reach host agy
  this way; host agy loads those from plugins that ship an `.antigravity-plugin`
  manifest, through `~/.gemini/config/plugins.json`.
- **An agy session cannot run `--host agy`**: its guard refuses writes under
  `~/.gemini`. Run it from a Claude Code or Codex host session.
- **Nothing here removes a registration.** To undo: `claude plugin uninstall`,
  `codex plugin remove`, or delete the linked folders under `~/.gemini/config/skills`.
- Anything the script did not create is left alone and reported as `SKIPPED`: a skill
  folder of the same name, or a file you added inside a linked skill folder.

## The model (why this skill exists)

Each provider reaches the plugin by its own path, all rooted at the `~/plugins` →
`/workspace/plugins` container mount:

| Plugin provides | Claude group | Codex group | OpenCode group |
|---|---|---|---|
| **Skills / commands** (`skills/<n>/SKILL.md`) | `.claude-plugin/plugin.json` + mount (`CLAUDE_PLUGINS_ROOT`) | native registration at spawn from the mount, needs `.codex-plugin/plugin.json` + `.agents/plugins/marketplace.json` | mirrored in the container at spawn, from the mount into `~/.agents/skills` (no plugin loader) |
| **Keyless remote MCP server** (`.mcp.json` at the repo root) | in the group's server list ([precedence](../../../docs/fleet-mcp-servers.md#precedence)); the plugin's own copy gives way to it | same | same list, plus a grant per group (`scripts/opencode2-grants.ts`) |
| **Always-on directive, plugin's own** | plugin SessionStart hook (auto, via `CLAUDE_PLUGINS_ROOT`) | plugin SessionStart hook (Codex fires plugin hooks; a hook that injects context delivers it natively) | composed from the plugin's own `always-on.md` → `AGENTS.md` — the only provider with no hook path |
| **Always-on ruleset, operator override** (e.g. impeccable) | not composed — hook only | `~/plugins/<n>/.nanoclaw-always-on.md` → `AGENTS.md`. Only for a plugin we do NOT control — never alongside the plugin's own `always-on.md`, or the directive lands twice | same |
| **Opt-out** | `excludePlugins` (drops mount) | `excludePlugins` (drops mount) + skip the ruleset | `excludePlugins` (drops mount, so its skills go too) + skip the ruleset (and, for `bootstrap`, the comment-rule module) |
| **Sub-plugin opt-out** | `excludePlugins: ["<n>/plugins/<sub>"]` — dropped from the SDK `plugins:` list, so its skills, commands, SessionStart hook and guards do not load | not registered (`codex plugin add`), so no skills and no hook trust; skills mirror drops it too | its `always-on.md` is not composed, its skills leave the `~/.agents/skills` mirror, and `bootstrap/plugins/comment-rule` also drops its feedback module. A REPO-ROOT ruleset (the repo's own `always-on.md`, or your `.nanoclaw-always-on.md`) is the repo's directive and is NOT withheld by a sub-path entry — exclude the repo to withhold that |
| **Pack** (one entry for many skills) | `packs` in `data/plugin-scopes.json`: files stay mounted, nothing in it registers, one container skill stands for it | same | same |
| **Workgroup scope** | `data/plugin-scopes.json`: mounts only in the listed workgroups | same, and the ruleset skips it elsewhere; the subagent mirror never copies it | same, and the ruleset skips it elsewhere |

So the only artifacts ever worth generating are: **(1)** the manifests a repo ships
none of, and **(2)** a condensed always-on ruleset for a "mode" plugin **we do not
control** — written to `~/plugins/<n>/.nanoclaw-always-on.md`, a NanoClaw-side
filename that belongs on a third-party clone and nowhere else. A plugin we DO own
ships its directive as its own `always-on.md` next to the sub-plugin it belongs to,
and loads it through its own SessionStart hook on Claude and Codex; never add a
NanoClaw-specific file to a repo we maintain. A skills-only plugin that already ships
its manifests needs neither — it reaches all three on the
next spawn, and the enabler run is just a verification pass.

## Steps

1. **Locate the plugin.** It MUST live directly under `~/plugins/` — that's the only
   directory the container mount reads. If the user cloned it elsewhere, have them
   move/clone it there first: `git clone <url> ~/plugins/<name>`.

2. **Run the deterministic enabler** (generates the Claude/Codex manifests if missing
   and classifies the plugin):

   **`--report-json` is not a probe — it writes.** It only changes the OUTPUT
   FORMAT; every mutation is gated on `--dry-run` alone. Pair the two to inspect
   safely, then re-run without:

   ```bash
   # safe: classify only, writes nothing
   pnpm exec tsx scripts/enable-agent-plugin.ts <name> --dry-run --report-json

   # commits the change
   pnpm exec tsx scripts/enable-agent-plugin.ts <name> --report-json
   ```

   Read the JSON. `sessionStartHook: true` means it's an always-on "mode" plugin →
   do step 3. `false` means skills-only → skip to step 5. `codexRegisterable: true`
   means Codex **containers** will register it themselves at spawn — there is no
   command for you to run.

   **Then read `skill list:` in the summary.** It gives what this plugin adds and each
   group's new total. Claude Code caps that list, and over the cap agents lose the texts
   that tell them when to load a skill. On a `WARNING`, don't leave it there: scope the
   plugin to the workgroups that need it, or make it a pack with one entry
   ([docs/workgroups.md](../../../docs/workgroups.md#keeping-the-skill-list-short)).
   A plugin of many small vendor skills should be a pack from the start.

3. **Author the always-on ruleset** — only for a plugin we do NOT control, and only
   when `sessionStartHook` is true, `hasOwnRuleset` is false, and `hasAlwaysOnFile` is
   false/stub. **Skip this step entirely for a plugin we maintain.** Such a repo already
   carries its directive as its own `always-on.md` beside the sub-plugin it belongs to;
   adding the NanoClaw-side override on top would deliver the directive twice on
   OpenCode (the plugin's own file AND the override) and, on Codex, the override on top
   of the plugin's own SessionStart hook. `scripts/enable-agent-plugin.ts` applies the
   same three-way condition, so its "next steps" output is the check, not your memory.
   This is the one judgment step — do NOT dump the raw hook output. Read the plugin's hook/instructions/primary `SKILL.md`, then write
   `~/plugins/<name>/.nanoclaw-always-on.md` containing the **clean, condensed** ruleset:
   - **Strip runtime noise**: activation banners ("X MODE ACTIVE"), statusline/setup
     nudges, and anything host-Claude-specific. Codex/OpenCode agents should see only
     the behavioral rules.
   - **Keep it tight, but NEVER condense away the plugin's own carve-outs.** If a rule
     has an exception or scope limit in the source ("only unrequested prose", "unless
     the user asks", "except at trust boundaries"), the condensed version MUST carry
     it. A ruleset once lost its requested-explanation carve-out in transcription,
     which turned an output cap into an absolute that contradicted the Completion
     Protocol in the same AGENTS.md — an exception IS the rule's scope, not optional
     detail.
   - Size is not a constraint worth distorting rules for: container Codex spawns set
     `project_doc_max_bytes=262144` (codex-app-server.ts), and nothing evicts sections
     anymore. Condense for signal, not for bytes.
   - This file is what `composeGroupClaudeMd` folds into each non-Claude group that has
     not excluded the plugin (`src/claude-md-compose.ts:167,177`). Claude groups get the
     ruleset through the plugin mount instead, not through this path.

4. **Re-run the enabler** so it re-checks the now-present ruleset file (drop
   `--report-json` for the human summary; both forms write either way):

   ```bash
   pnpm exec tsx scripts/enable-agent-plugin.ts <name>
   ```

5. **Withholding a plugin — read this before promising anyone an opt-out.**

   Three mechanisms exist and none of them is a general per-provider, per-group
   switch. Every statement below was measured against this tree, not inferred:

   | Mechanism | Claude | Codex | OpenCode |
   |---|---|---|---|
   | `excludePlugins` (per group, via `--exclude`) | drops the mount | drops **both** | drops **both**, and for `bootstrap` the comment-rule feedback module |
   | `excludePlugins` with a sub-plugin path (per group, by hand) | not registered as a plugin: no skills, no commands, no hook | not registered: no skills, no hook trust | no ruleset, no skills |
   | `--deny <provider>` (per plugin, all groups) | only before a manifest exists | drops the skills, **keeps the ruleset** | drops the skills, **keeps the ruleset** |
   | remove from `~/plugins` | effective | effective | effective |

   A sub-plugin path is written into the group's `container.json` by hand —
   `"excludePlugins": ["bootstrap/plugins/wwbd"]` — and the enabler's
   `--exclude` flag does not produce one. Both sub-plugin layouts the container-side
   walkers descend are accepted: `<repo>/plugins/<sub>` and `<repo>/<sub>`, and a
   malformed entry throws rather than being silently ignored.

   **What it does and what it does NOT do, so state it plainly when you use it.** The
   repo still mounts whole, so the sub-plugin's FILES stay readable at
   `/workspace/plugins/<repo>/<sub>` — an agent that goes looking can read them. What
   the entry withholds is REGISTRATION, and it is withheld in the container, by each
   walker, in its own namespace (`container/agent-runner/src/plugin-exclusions.ts`, a
   verbatim copy of `src/plugin-exclusions.ts`): the Claude SDK plugin list (`plugins:`,
   which carries the SessionStart hook and any PreToolUse guard), the Codex registration
   plan (and, keyed off it, hook trust), and the `~/.agents/skills` mirror both Codex and
   OpenCode read. The always-on composer skips the sub-plugin's `always-on.md` as
   before. Not withheld: the guard cores the runner imports by absolute path from
   `bootstrap/plugins/workflow-agents/hooks/guards/` — loaded by file presence, never
   through a walker — so excluding that sub-plugin keeps the destructive-command guard.

   Masking the sub-path with an empty bind mount was tried and removed — it required the
   HOST to predict what a container's own walkers would resolve, and an absolute symlink
   inside the repo is absent to a host `statSync` while live once the repo is mounted, so
   the exclusion silently did not apply. Nothing here predicts: each walker asks about a
   path it assembled itself. An entry naming a path this install does not carry REFUSES
   THE SPAWN — the mount builder walks every entry segment by segment against the real
   tree and throws on the first one missing, naming the group and the entries, because an
   exclusion that matches nothing withholds nothing. Fix or remove the entry; a typo and
   an uninstalled plugin look identical from the config. Use a
   TOP-LEVEL entry when you want the bytes gone from the mount as well.

   `excludePlugins` is the only per-group opt-out. (A plugin that
   carries one workgroup's content belongs in `data/plugin-scopes.json` instead: opt-in,
   and uniform across all three providers. See docs/workgroups.md.) The plugin
   mount has no provider conditional, so an excluded plugin is absent from
   `/workspace/plugins` for every provider, and Codex and OpenCode lose its skills with
   it: both read them from that mount. **So for one Codex or OpenCode
   group, prefer `--exclude` over the provider-wide `--deny`** — it already withholds both halves, for that group only.

   The two traps, each with the code that causes it:

   - **`--deny` never withholds an always-on ruleset.** `composeGroupClaudeMd` reads
     the group's `excludePlugins` and nothing else (`src/claude-md-compose.ts:233`);
     it does not consult `denySiblings`. A denied mode plugin keeps injecting its
     rules after restart.
   - **`--deny claude` works only on a plugin that has no Claude manifest yet.**
     `deny.has('claude')` skips `generateClaudeManifest`
     (`scripts/enable-agent-plugin.ts:480`), so it prevents one being created. Once a
     manifest exists — shipped with the plugin, or generated by an earlier step 2 —
     the mount assembly reads only `containerConfig.excludePlugins`
     (`src/container-runner.ts:5040-5090`) and the plugin auto-loads regardless. Use
     `excludePlugins` for Claude on an already-enabled plugin.

   To withhold a plugin's skills from every OpenCode group:

   ```bash
   pnpm exec tsx scripts/enable-agent-plugin.ts <name> --deny opencode
   ```

   To reverse a denial — a separate operation, not the next step above:

   ```bash
   pnpm exec tsx scripts/enable-agent-plugin.ts <name> --allow opencode
   ```

   Note `--deny` is provider-wide: every OpenCode group loses the skills, not just one.
   For a single group, use `--exclude`.

6. **Group opt-out (default is all groups).** `--exclude` writes `excludePlugins` into
   each named group's `container.json`. Opt-out is per **group folder** — `main`,
   `main-codex` and `main-opencode` are three separate groups — so excluding a
   workgroup means naming every sibling. See the table in step 5 for what it does and
   does not reach on each provider.

   ```bash
   pnpm exec tsx scripts/enable-agent-plugin.ts <name> --exclude <folder1>,<folder2>
   ```

7. **Build + restart.** The composer is host `src/`, so it needs a build, and running
   containers only pick up new mounts/instructions on respawn:

   ```bash
   pnpm run build
   sudo systemctl restart nanoclaw-v2
   ```

   (Surface the restart command and let the user run/approve it if they prefer.)

## Verify

After respawn. **Every expectation below depends on which withholding you applied in
step 5** — with an opt-out in force, absence is the success case, and an agent that
treats it as a fault will undo the opt-out trying to repair it.

- **Claude** groups: with no opt-out, the plugin loads via the mount (confirm the
  manifest exists) and its SessionStart hook fires if it has one. If the group is named
  in `--exclude`, the mount is dropped and absence is correct. `--deny claude` is not a
  verification path here: it only prevents a manifest being generated, so on a plugin
  that already has one the plugin still loads (see the trap in step 5).
- **Codex** groups: the container registered the plugin itself at spawn — skills appear
  namespaced `<plugin>:<skill>`. Predict it without a container:
  ```bash
   # from container/agent-runner/ — matches single plugins AND marketplace monorepos,
   # whose sub-plugins are named "<repo>/<entry>" with the directory in repoName
   bun -e "import {planCodexPluginRegistration as plan} from './src/codex-companion-setup.ts'; \
     const n='<name>'; \
     console.log(plan(process.env.HOME+'/plugins').filter(x=>x.name===n||x.repoName===n) \
       .map(x=>x.name+' -> '+x.action+(x.reason?' ('+x.reason+')':'')).join('\n'))"
   ```

   Filter on `repoName` as well as `name`: a marketplace monorepo's sub-plugins are
   labelled `<repo>/<entry>`, so matching `name` alone returns `[]` even when
   registration is planned correctly. **Always print `reason`** — it is what separates a
   deliberate opt-out from a real failure, and the expectation depends on which
   withholding you applied in step 5:

   | You did | Expect | Meaning |
   |---|---|---|
   | nothing | `-> register` | delivered to every Codex group |
   | `--deny codex` | `-> skip (denied-for-codex)` | **success** — `planCodexPluginRegistration` reads the marker at `codex-companion-setup.ts:634-636` |
   | `--exclude <group>` | `-> register` | expected, and this command cannot confirm the exclusion — see below |

   For any other `skip`, the reason says whether it is a fault:

   | Reason | Verdict |
   |---|---|
   | `in-tree-shadowed` | **expected.** The capability ships in-tree; mounting the plugin would duplicate it. Do not "fix" this by adding a plugin or MCP server. |
   | `no-marketplace-manifest`, `no-codex-plugin-manifest` | failure — step 2 did not produce manifests |
   | `not-a-directory` | failure — the plugin is missing from `~/plugins` |

   The plan reads the **host** `~/plugins` root, so a per-group `--exclude` never appears
   in it — that exclusion is applied when the container mount is built, per group. Verify
   that one against the group's own config instead:

   ```bash
   node -e "const c=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); \
     console.log(c.excludePlugins ?? [])" groups/<folder>/container.json
   ```

   (Read the JSON rather than grepping it — `container.json` is pretty-printed, so the
   array spans lines and a line-based `grep` for the key returns nothing useful.)
- **OpenCode** groups: branch on step 5 the same way. With no opt-out, the skills are in
  the container's `~/.agents/skills` after its next spawn. After `--deny opencode` they are
  **absent, which is the success case**, while any always-on ruleset stays, since `--deny`
  never withholds one. After `--exclude` both are gone.
- For mode plugins, the condensed ruleset is in `groups/<folder>/AGENTS.md` — spot-check
  a group **not** named in `--exclude`: `grep -c "<a distinctive ruleset phrase>"
  groups/<name>-codex/AGENTS.md`. On an excluded group the count is correctly `0` on
  every non-Claude provider, so picking one to spot-check would report the exclusion as
  a failure.

## Notes

- **Skills-only plugins** (no SessionStart hook): steps 3–4 don't apply. They're live on
  all three on the next spawn; a build+restart is only needed if a manifest was generated.
  To withhold one, see step 5.
- Generated manifests (`.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`,
  `.agents/plugins/marketplace.json`) are written into the plugin's own repo (it's your
  clone). Commit them there if you want them to survive a re-clone.
- If the user asks for the plugin in their **own** host CLI, that is the `--host` flag
  (see Scope). Use it only for the CLIs they name, and say what host state it changes.
- `~/plugins/<name>/.nanoclaw-always-on.md` is the **operator override** for a plugin we
  do not control: it injects that ruleset on Codex and OpenCode. Delete it (then rebuild)
  to make such a plugin skills-only again. Do NOT write one into a plugin repo we
  maintain — that repo carries its directive as its own `always-on.md` beside the
  sub-plugin it belongs to (`~/plugins/<name>/plugins/<sub>/always-on.md`, or
  `~/plugins/<name>/<sub>/always-on.md`), which composes as its own fragment **for
  OpenCode only** and is skipped for a group whose `excludePlugins` names that sub-path.
  Claude and Codex read the same directive from the plugin's own SessionStart hook, so
  composing it for them would deliver it twice.
