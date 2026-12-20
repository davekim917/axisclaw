import {
  DEFAULT_PROBE_TIMEOUT_MS,
  hostProbeDeps,
  probeAllTestGroups,
  probeTestGroup,
  PROBE_FOLDER_PREFIX,
  type ProbeOptions,
} from '../../fleet-probe.js';
import { register } from '../registry.js';

interface FleetProbeArgs extends ProbeOptions {
  group?: string;
  all: boolean;
}

function optionalString(raw: Record<string, unknown>, key: string): string | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) throw new Error(`--${key} takes one non-empty value`);
  return value;
}

export function parseFleetProbeArgs(raw: Record<string, unknown>): FleetProbeArgs {
  const group = optionalString(raw, 'group');
  const all = raw.all === true || raw.all === 'true';
  if (all === (group !== undefined)) throw new Error('pass exactly one of --group <folder> or --all');
  const timeout = optionalString(raw, 'timeout');
  const timeoutSeconds = timeout === undefined ? DEFAULT_PROBE_TIMEOUT_MS / 1000 : Number(timeout);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 1800) {
    throw new Error('--timeout is whole seconds from 10 to 1800');
  }
  return {
    group,
    all,
    timeoutMs: timeoutSeconds * 1000,
    expectTool: optionalString(raw, 'expect-tool'),
    expectModel: optionalString(raw, 'expect-model'),
    text: optionalString(raw, 'text'),
  };
}

register<FleetProbeArgs, unknown>({
  name: 'fleet-probe',
  description:
    `Drive one real turn on a test agent group (folder "${PROBE_FOLDER_PREFIX}…", wired to its own CLI messaging group) ` +
    'and print a pass/fail verdict: routed, reply delivered, turn_usage provider/model, optional --expect-tool, no ' +
    '401/403 naming the group. --group <folder> | --all, [--timeout <s>] [--expect-model <id>] [--expect-tool <name>] ' +
    '[--text <extra instruction>]. OPERATOR-ONLY; scripts/fleet-probe.ts wraps it with pass/fail exit codes.',
  access: 'open',
  hostOnly: true,
  parseArgs: parseFleetProbeArgs,
  handler: async ({ group, all, ...options }) =>
    all ? probeAllTestGroups(options, hostProbeDeps()) : probeTestGroup(group!, options, hostProbeDeps()),
});
