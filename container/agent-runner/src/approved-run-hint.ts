import fs from 'fs';
import { fileURLToPath } from 'url';

import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';

const CAPABILITIES_PATH = '/workspace/capabilities.json';

let capabilitiesPathForTest: string | null = null;

/** Test seam. In-process state, so a caller outside the process (the hook's env, argv or cwd) cannot reach it. */
export function setCapabilitiesPathForTest(p: string | null): void {
  capabilitiesPathForTest = p;
}

export const APPROVED_RUN_HINT_OPENCODE_PLUGIN_PATH = fileURLToPath(
  new URL('./approved-run-hint-opencode.ts', import.meta.url),
);

/**
 * Snowflake's own error for a statement the session's role may not run, with the error class it prints first, so prose
 * that only names the phrases, such as the capability notes, never matches. Not-found-or-unauthorized (002003) counts
 * only for account-level objects: on a table or database it is the everyday error of a mistyped or ungranted read.
 * A GRANT the role may not issue fails as 003102 or 003011 instead, keyed here on that code.
 */
const PRIVILEGE_ERROR_RE =
  /SQL (?:compilation|access control) error:?.{0,400}?(?:insufficient privileges to operate on|(?:role|user|warehouse|integration|share) '[^']*' does not exist or not authorized)|\b003(?:102|011)\b.{0,200}?grant (?:not|partially) executed/i;

/** `snow` draws its error in a box and wraps it at the terminal width, splitting the words this matches across lines. */
const BOX_DRAWING_RE = /[\u{2500}-\u{257f}]/gu;

interface ApprovedRunLane {
  target: string;
  roles: string[];
}

/** The lanes the host's capability snapshot lists for this session; none when the file is missing or malformed. */
function readApprovedRunLanes(): ApprovedRunLane[] {
  let services: unknown;
  try {
    services = (
      JSON.parse(fs.readFileSync(capabilitiesPathForTest ?? CAPABILITIES_PATH, 'utf8')) as {
        session?: { services?: unknown };
      }
    )?.session?.services;
    // eslint-disable-next-line no-catch-all/no-catch-all -- no snapshot means no lane to name, never a failed tool call
  } catch {
    return [];
  }
  if (!Array.isArray(services)) return [];
  const lanes: ApprovedRunLane[] = [];
  for (const service of services) {
    const listed = (service as { approvedRun?: unknown } | null)?.approvedRun;
    if (!Array.isArray(listed)) continue;
    for (const lane of listed as Array<{ target?: unknown; roles?: unknown }>) {
      if (typeof lane?.target !== 'string' || !Array.isArray(lane.roles) || lane.roles.length === 0) continue;
      if (!lane.roles.every((r): r is string => typeof r === 'string')) continue;
      lanes.push({ target: lane.target, roles: lane.roles });
    }
  }
  return lanes;
}

function stringLeaves(value: unknown, out: string[], depth = 0): void {
  if (typeof value === 'string') out.push(value);
  else if (value && typeof value === 'object' && depth < 6) {
    for (const v of Object.values(value as Record<string, unknown>)) stringLeaves(v, out, depth + 1);
  }
}

function outputText(output: unknown): string {
  const leaves: string[] = [];
  stringLeaves(output, leaves);
  return leaves.join(' ').replace(BOX_DRAWING_RE, ' ').replace(/\s+/g, ' ');
}

/**
 * The note a tool result gets when Snowflake refused it for privilege and the session has an approved-run lane, or
 * null. The snapshot is read only after the output matches, so an ordinary tool call never touches the file.
 */
export function approvedRunHint(output: unknown): string | null {
  if (!PRIVILEGE_ERROR_RE.test(outputText(output))) return null;
  const lanes = readApprovedRunLanes();
  if (lanes.length === 0) return null;
  const routes = lanes.map((l) => `target \`${l.target}\` runs it as ${l.roles.join(', ')}`).join('; ');
  return (
    "Snowflake refused that for your own connection's privileges (if the object exists). That is not a dead end: " +
    `\`propose_run\` with ${routes}, once a named approver approves the card. ` +
    'Write the exact SQL to a file that begins with `USE ROLE <role>;` and propose it before telling anyone this cannot be done. ' +
    'Running as a role the target lists is the normal case; the lane refuses granting a system role or granting anything to one, and a file that names ACCOUNTADMIN or ORGADMIN anywhere, even in a comment.'
  );
}

/** Claude: the note rides on the tool result as context, on success and on a failed call alike. */
export function createApprovedRunHintHook(event: 'PostToolUse' | 'PostToolUseFailure'): HookCallback {
  return async (input) => {
    const i = input as { tool_response?: unknown; error?: unknown };
    const hint = approvedRunHint(event === 'PostToolUse' ? i.tool_response : i.error);
    return hint
      ? { continue: true, hookSpecificOutput: { hookEventName: event, additionalContext: hint } }
      : { continue: true };
  };
}
