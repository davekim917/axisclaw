# Switching an agent group between providers

An operator can move an agent group between Claude, Codex, OpenCode, or another
installed provider without moving its durable memory. Run the switch from the
host.

## Preconditions

1. Install or reapply the target provider's `/add-<provider>` skill.
2. Configure its authentication and supported model settings.
3. Rebuild the container image when the provider skill or container code
   requires it.
4. If this installation has not completed the shared-workgroup cutover, run
   `/migrate-memory` first. Do not switch or restart while its inventory,
   checksummed apply, runtime verification, or rollback is unresolved.

## Switch

```bash
ncl groups config update --id <group-id> --provider codex
ncl groups restart --id <group-id>
```

Sessions resolve their provider at container spawn. An unpinned session uses
the new provider on its next wake.

## Shared across siblings and providers

The workgroup's durable memory canon is
`data/workgroups/<workgroup-id>/memory`. It is mounted at
`/workspace/workgroup/memory`; `/workspace/agent/memory` is a compatibility
view. Recognized provider-native memory paths are also compatibility views, not
authorities. Treat raw provider-native projections as read-only.

Use `write_memory_file` for Markdown edits. Pass the current expected SHA-256
when replacing a file, or `expected_sha256: null` for create-only. This guarded
write reaches the same canon from every sibling.

Before every admissible turn, the host pushes actual session capabilities,
canonical memory, same-thread context, workgroup-wide archive recall, exact
Slack/Discord permalink provenance, and any explicit degraded notice. This
works on first wake, warm continuation, compaction, rotation, and replacement;
it does not depend on provider-native history or an optional tool call.

## Kept separate

The following remain outside the memory canon:

- provider identity and provider instructions;
- provider config, authentication, model, and effort;
- provider state and continuations such as `.claude-shared/` and
  `.codex-shared/`;
- group wiring, roles, destinations, skills, packages, mounts, and CLI scope;
  and
- repositories, worktrees, workspace files, standing instructions, and all
  other non-memory customizations.

These surfaces are not migrated into the memory canon. They are not copied or
merged with one another. Switching providers selects another runtime around the
same workgroup data; it does not collapse sibling bot identity or continuation
state. The prior provider's continuation remains available if you switch back,
subject to its normal rotation policy.

## Roll back the provider choice

```bash
ncl groups config update --id <group-id> --provider claude
ncl groups restart --id <group-id>
```

No reverse memory migration is needed after a completed shared-memory cutover.
If the original cutover itself is unresolved, stop the service and use the
retained `/migrate-memory` report and permanent snapshot rollback before any
restart.

## OpenCode 2 (`opencode2`)

`opencode2` runs OpenCode 2 and replaces OpenCode 1.x (`opencode`), which can
no longer be selected (below). Before switching a group:

1. The agent image must carry the `opencode2` CLI and the vendored models
   catalog (`container/opencode2-models.json.gz`, installed at
   `/usr/local/share/opencode2/models.json`). On an image without them every
   `opencode2` turn fails at lease start.
2. The group has an entry in `NANOCLAW_OPENCODE2_MCP_GRANTS`, even when it uses
   only the built-in server: without one its spawn is refused (`Missing OpenCode
   2 MCP approval for this group`). A server the entry does not grant is left
   out of the container. Propose the entry with `scripts/opencode2-grants.ts`
   ([group preflight](specs/opencode-2-migration/plan.md#group-preflight)); the
   host reads it at startup.
3. The plan's remaining gates are signed off
   ([§7](specs/opencode-2-migration/plan.md#remaining-gates-before-the-first-group-switch)).

```bash
ncl groups config update --id <group-id> --provider opencode2
ncl groups restart --id <group-id>
```

Model, effort and task pins use the OpenCode vocabulary. When an armed task pin
would be invalid under it, the switch is refused with the
`ncl tasks repin --group <group-id> --target-provider opencode2` line that
clears it. Each thread starts a fresh 2.x session; no history is imported.

`opencode2` cannot be a `providerFallback`: its spawn reads the group file's
model, not the fallback's, and needs the grant entry above. The config writers
refuse it, and a file that names it is skipped during an outage.

OpenCode 1.x (`opencode`) is retired as a choice. `ncl groups config update
--provider opencode`, `ncl tasks repin --target-provider opencode` and
`create_agent` refuse to move a group onto it and name `opencode2` instead, and
a `DEFAULT_AGENT_PROVIDER=opencode` install default refuses to stamp a new
group (`ncl groups create`, a template, a channel approval, `create_agent`
without a provider) until it is changed. A
group still on `opencode` keeps running and keeps its other settings
editable; the 1.x binary stays in the image while the precheck fallback and the
security-audit plugin use it.

Roll back to 1.x: revert the change that retired `opencode` as a choice and
restart the host, then

```bash
ncl groups config update --id <group-id> --provider opencode
ncl groups restart --id <group-id>
```

The group's 1.x continuation was never touched by 2.x and resumes. Turns made
on 2.x are not in 1.x history; the host's same-thread context covers them.
