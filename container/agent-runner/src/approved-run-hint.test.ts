import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { ApprovedRunHint } from './approved-run-hint-opencode.js';
import { approvedRunHint, createApprovedRunHintHook, setCapabilitiesPathForTest } from './approved-run-hint.js';
import { runHookForCodex } from './codex-hooks/runner.js';
import { closeSessionDb, initTestSessionDb } from './modules/mailbox/testing.js';

const DENIED = "002003 (42S02): SQL compilation error:\nRole 'EXAMPLE_READER' does not exist or not authorized.";
const INSUFFICIENT =
  "003001 (42501): SQL access control error:\nInsufficient privileges to operate on role 'EXAMPLE_READER'";

const SNOW_BOXED = [
  '╭─ Error ──────────────────────────────────────────────────────────────────────╮',
  '│ 003001 (42501): 01c0ffee-0000-0000-0000-000000000000: SQL access control     │',
  '│ error:                                                                       │',
  "│ Insufficient privileges to operate on user 'EXAMPLE_SERVICE'. Your primary   │",
  '│ role EXAMPLE_AGENT must have MONITOR granted on USER EXAMPLE_SERVICE.        │',
  '╰──────────────────────────────────────────────────────────────────────────────╯',
].join('\n');

let dir: string;

function snapshot(services: unknown[]): void {
  fs.writeFileSync(
    path.join(dir, 'capabilities.json'),
    JSON.stringify({ session: { agentGroupId: 'ag-example', services } }),
  );
}

const LANE_SERVICE = {
  name: 'Snowflake',
  approvedRun: [{ target: 'example-snowflake', roles: ['SECURITYADMIN', 'SYSADMIN'] }],
};

beforeEach(() => {
  initTestSessionDb();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'approved-run-hint-'));
  setCapabilitiesPathForTest(path.join(dir, 'capabilities.json'));
});

afterEach(() => {
  closeSessionDb();
  setCapabilitiesPathForTest(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('approvedRunHint', () => {
  it.each([
    ['a missing-or-unauthorized error in a Bash result object', { stdout: '', stderr: DENIED, interrupted: false }],
    ['an insufficient-privileges error as plain text', INSUFFICIENT],
    ['snow wrapping the error class across its box border', { stdout: '', stderr: SNOW_BOXED }],
    ['a GRANT the role may not issue', '003102 (42501): Grant not executed: Insufficient privileges.'],
  ])('names the target and the roles it runs as for %s', (_label, output) => {
    snapshot([LANE_SERVICE]);
    const hint = approvedRunHint(output);
    expect(hint).toContain('`propose_run` with target `example-snowflake` runs it as SECURITYADMIN, SYSADMIN');
    expect(hint).toContain('USE ROLE <role>;');
  });

  it.each([
    ['output with no privilege error', 'ok, 3 rows', [LANE_SERVICE]],
    [
      'a read of a missing or ungranted table',
      "002003 (42S02): SQL compilation error:\nObject 'EXAMPLE_DB.PUBLIC.ORDERS' does not exist or not authorized.",
      [LANE_SERVICE],
    ],
    [
      'the Snowflake capability notes, which quote the error phrases',
      {
        content: [
          {
            type: 'text',
            text: 'A privilege error on your own connection ("Insufficient privileges", "does not exist or not authorized") means propose it; never tell anyone it cannot be done before you have.',
          },
        ],
      },
      [LANE_SERVICE],
    ],
    ['a group with no lane in its snapshot', DENIED, [{ name: 'Snowflake' }]],
    [
      'a lane entry with no roles',
      DENIED,
      [{ name: 'Snowflake', approvedRun: [{ target: 'example-snowflake', roles: [] }] }],
    ],
  ])('stays silent for %s', (_label, output, services) => {
    snapshot(services);
    expect(approvedRunHint(output)).toBeNull();
  });

  it('stays silent when the snapshot is missing or unreadable', () => {
    expect(approvedRunHint(DENIED)).toBeNull();
    fs.writeFileSync(path.join(dir, 'capabilities.json'), '{not json');
    expect(approvedRunHint(DENIED)).toBeNull();
  });
});

describe('provider adapters carry the hint to the model', () => {
  beforeEach(() => snapshot([LANE_SERVICE]));

  it('Claude: a failed call gets it as PostToolUseFailure context; an unrelated result gets nothing', async () => {
    const hook = createApprovedRunHintHook('PostToolUseFailure');
    const out = (await hook(
      { hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', error: `Exit code 1\n${DENIED}` } as never,
      undefined,
      { signal: new AbortController().signal },
    )) as { hookSpecificOutput?: { hookEventName: string; additionalContext: string } };
    expect(out.hookSpecificOutput?.hookEventName).toBe('PostToolUseFailure');
    expect(out.hookSpecificOutput?.additionalContext).toContain('example-snowflake');

    const quiet = (await createApprovedRunHintHook('PostToolUse')(
      { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: { stdout: 'ok' } } as never,
      undefined,
      { signal: new AbortController().signal },
    )) as { hookSpecificOutput?: unknown };
    expect(quiet.hookSpecificOutput).toBeUndefined();
  });

  it('Codex: a shell result string gets it as PostToolUse additionalContext', async () => {
    const out = (await runHookForCodex('PostToolUse', {
      tool_name: 'exec_command',
      tool_input: { command: 'snow sql -c example -q "GRANT ROLE EXAMPLE_READER TO ROLE EXAMPLE_APP"' },
      tool_response: DENIED,
    })) as { hookSpecificOutput?: { hookEventName: string; additionalContext: string } };
    expect(out.hookSpecificOutput?.hookEventName).toBe('PostToolUse');
    expect(out.hookSpecificOutput?.additionalContext).toContain('example-snowflake');
  });

  it('OpenCode: appended to a built-in tool output, and added as text content to an MCP result', async () => {
    const after = (await ApprovedRunHint())['tool.execute.after'];
    const bash = { output: DENIED };
    await after({ tool: 'bash' }, bash);
    expect(bash.output.startsWith(DENIED)).toBe(true);
    expect(bash.output).toContain('example-snowflake');

    const mcp = { content: [{ type: 'text', text: INSUFFICIENT }] };
    await after({ tool: 'example_mcp_query' }, mcp);
    expect(mcp.content).toHaveLength(2);
    expect(mcp.content[1]!.text).toContain('example-snowflake');
  });
});
