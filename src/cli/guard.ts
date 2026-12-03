/**
 * CLI guard adapter — the command registry's catalog derivation and
 * structural decision, moved verbatim out of dispatch.ts.
 * Declaration is registration: registry.register() derives one
 * catalog entry per command from the CommandDef itself; no second file is
 * edited when a command is added.
 *
 * The decide fn carries today's decisions exactly:
 *   host caller → allow (the 0600 socket is the auth story — in code,
 *   unremovable by data);
 *   cli_scope 'disabled' → deny; 'group' → resource allowlist, cross-group
 *   arg denial, cli_scope-change denial;
 *   access 'approval' for agent callers → hold for the group's admin chain.
 *
 * Arg auto-fill, the sessions-get existence oracle, and post-handler row
 * filtering stay in dispatch.ts — mechanics, not policy.
 */
import { withRawDb } from '../db/central-lease.js';
import { AGENT_GROUP_BY_ID_SQL } from '../db/agent-groups.js';
import { CONTAINER_CONFIG_BY_GROUP_SQL } from '../db/container-configs.js';
import { ALLOW, DENY, HOLD, type GuardedActionSpec, type GuardInput } from '../guard/index.js';
import { GROUP_SCOPE_RESOURCES, type CommandDef } from './registry.js';

/** Dotted catalog action name for a command. */
function commandGuardAction(cmd: Pick<CommandDef, 'name' | 'action'>): string {
  return cmd.action ?? `cli.${cmd.name}`;
}

/** Catalog entry derived from a CommandDef at registration time. */
export function commandGuardSpec(cmd: CommandDef): GuardedActionSpec {
  return {
    action: commandGuardAction(cmd),
    grantActionName: cmd.access === 'approval' ? 'cli_command' : undefined,
    // Bind a cli_command grant to the exact command it was approved for.
    grantCoversRequest: (grant) => {
      try {
        const payload = JSON.parse(grant.payload) as { frame?: { command?: string } };
        return payload.frame?.command === cmd.name;
      } catch {
        return false;
      }
    },
    decide: (input) => commandDecide(cmd, input),
  };
}

// Synchronous by design: runs inside dispatch's `withCentralSync` block and never awaits; its central read goes
// through `withRawDb`.
function commandDecide(cmd: CommandDef, input: GuardInput) {
  const { actor } = input;
  if (actor.kind === 'host') return ALLOW('host caller (trusted socket)');
  if (actor.kind !== 'agent') return DENY('CLI commands accept host or agent callers only.');

  // Host-only commands (e.g. mount management) are operator-only: rejected for
  // ANY container caller, regardless of cli_scope (even `global`) or approval.
  // The mount allowlist is the boundary cli_scope itself lives inside, so an
  // agent must never alter it — not even with admin approval.
  if (cmd.hostOnly) {
    return DENY(`"${cmd.name}" is operator-only and cannot be run from inside a container.`);
  }
  const hostOnlyArg = cmd.hostOnlyArgs?.find((name) => input.payload[name] !== undefined);
  if (hostOnlyArg !== undefined) {
    return DENY(`--${hostOnlyArg} on "${cmd.name}" is operator-only: run it from the host CLI.`);
  }

  const args = input.payload;
  const cliScope = cliScopeOf(actor.agentGroupId);

  if (cliScope === 'disabled') {
    return DENY('CLI access is disabled for this agent group.');
  }

  if (cliScope === 'group') {
    // Only allow whitelisted resources and general commands (no resource, like help)
    if (cmd.resource && !cmd.groupScopeVerb && !GROUP_SCOPE_RESOURCES.has(cmd.resource)) {
      return DENY(`CLI access is scoped to this agent group. Cannot access "${cmd.resource}".`);
    }

    // Enforce group scope on all agent-group-related args.
    // Different resources use different arg names for the agent group ID.
    // Only check --id for resources where it IS the agent group ID.
    for (const key of ['agent_group_id', 'group'] as const) {
      if (args[key] !== undefined && args[key] !== actor.agentGroupId) {
        return DENY('CLI access is scoped to this agent group.');
      }
    }
    if (
      (cmd.resource === 'groups' || cmd.resource === 'destinations') &&
      args.id !== undefined &&
      args.id !== actor.agentGroupId
    ) {
      return DENY('CLI access is scoped to this agent group.');
    }

    // Block cli_scope changes from group-scoped agents (privilege escalation)
    if (args.cli_scope !== undefined || args['cli-scope'] !== undefined) {
      return DENY('Cannot change cli_scope from a group-scoped agent.');
    }

    // `--fleet` edits install-wide MCP defaults, and the group-id scope check above cannot see that, so the flag
    // itself is refused, reads included (`config get --fleet` would enumerate other groups' tooling).
    if (args.fleet !== undefined && args.fleet !== false) {
      return DENY('CLI access is scoped to this agent group. Cannot use --fleet.');
    }

    // `--workgroup` reaches every member of a workgroup, so a group-scoped caller may name only its own.
    if (args.workgroup !== undefined && args.workgroup !== workgroupOf(actor.agentGroupId)) {
      return DENY('CLI access is scoped to this agent group. --workgroup may name only its own workgroup.');
    }
  }

  if (cmd.access === 'approval') {
    return HOLD(`agent-initiated "${cmd.name}" requires admin approval`);
  }

  return ALLOW('open command');
}

/** Raw, synchronous, inside the caller's lease block; null when the group has no workgroup. */
function workgroupOf(agentGroupId: string): string | null {
  const row = withRawDb((raw) => raw.prepare(AGENT_GROUP_BY_ID_SQL).get(agentGroupId)) as
    | { workgroup_id: string | null }
    | undefined;
  return row?.workgroup_id ?? null;
}

/** Raw, synchronous, inside the caller's lease block. */
function cliScopeOf(agentGroupId: string): string {
  const row = withRawDb((raw) => raw.prepare(CONTAINER_CONFIG_BY_GROUP_SQL).get(agentGroupId)) as
    | { cli_scope: string | null }
    | undefined;
  return row?.cli_scope ?? 'group';
}
