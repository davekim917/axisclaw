/**
 * One Codex tool call, two PreToolUse handlers: the runner's chain (codex-hooks/cli.ts) and the bootstrap plugin's
 * shipped codex-guard.sh, each at the pinned commit. They share one approval card only when the requests they stage
 * match field for field, so each runs as it does in a container, against its own fixture /workspace session DBs, and
 * the two staged requests are compared. A bubblewrap namespace provides /workspace: both handlers hard-code it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { pinnedGuardHooksDir } from '../../scripts/guard-pin.js';
import { UNNAMED_GATE_WAIT_MS } from '../gate-wait.js';
import { allowSubprocess } from '../test-hermeticity.js';

const RUNNER = path.resolve(new URL('../..', import.meta.url).pathname);
const PLUGIN_HOOKS = '/workspace/plugins/bootstrap/plugins/workflow-agents/hooks';
const HOOK_CWD = '/workspace/agent/proj';

const INBOUND = `
CREATE TABLE messages_in (id TEXT PRIMARY KEY, seq INTEGER UNIQUE, kind TEXT NOT NULL, timestamp TEXT NOT NULL,
  status TEXT DEFAULT 'pending', process_after TEXT, recurrence TEXT, series_id TEXT, tries INTEGER DEFAULT 0,
  trigger INTEGER NOT NULL DEFAULT 1, platform_id TEXT, channel_type TEXT, thread_id TEXT, content TEXT NOT NULL,
  source_session_id TEXT, on_wake INTEGER NOT NULL DEFAULT 0);
CREATE TABLE delivered (message_out_id TEXT PRIMARY KEY, platform_message_id TEXT,
  status TEXT NOT NULL DEFAULT 'delivered', delivered_at TEXT NOT NULL, gate_receipt TEXT, error TEXT);
CREATE TABLE destinations (name TEXT PRIMARY KEY, display_name TEXT, type TEXT NOT NULL, channel_type TEXT,
  platform_id TEXT, agent_group_id TEXT);
CREATE TABLE session_routing (id INTEGER PRIMARY KEY CHECK (id = 1), channel_type TEXT, platform_id TEXT, thread_id TEXT);
`;
const OUTBOUND = `
CREATE TABLE messages_out (id TEXT PRIMARY KEY, seq INTEGER UNIQUE, in_reply_to TEXT, timestamp TEXT NOT NULL,
  deliver_after TEXT, recurrence TEXT, kind TEXT NOT NULL, platform_id TEXT, channel_type TEXT, thread_id TEXT,
  content TEXT NOT NULL);
CREATE TABLE processing_ack (message_id TEXT PRIMARY KEY, status TEXT NOT NULL, status_changed TEXT NOT NULL);
CREATE TABLE session_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE container_state (id INTEGER PRIMARY KEY CHECK (id = 1), current_tool TEXT, tool_declared_timeout_ms INTEGER,
  tool_started_at TEXT, updated_at TEXT NOT NULL);
`;

const GWS_ACCOUNTS = '/home/node/.config/gws/accounts';
const CREDENTIALS = '{"type":"authorized_user","client_id":"fixture","client_secret":"fixture","refresh_token":"fixture"}\n';

/**
 * A fresh /workspace with empty session DBs, a project directory holding an email body file, a mount point for the
 * plugin's hooks, and the host's record of which mailbox the fixture credentials send from.
 */
function fixtureWorkspace(root: string): string {
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(path.join(workspace, 'agent', 'proj', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'agent', 'proj', 'sub', 'note.txt'), 'The quarterly numbers are attached.\n');
  fs.writeFileSync(path.join(workspace, 'agent', 'proj', 'sub', 'report.csv'), 'quarter,total\nQ3,12\n');
  const signatures = path.join(workspace, '.host', 'email-signatures');
  fs.mkdirSync(signatures, { recursive: true });
  const hash = new Bun.CryptoHasher('sha256').update(CREDENTIALS).digest('hex');
  fs.writeFileSync(
    path.join(signatures, 'identities.json'),
    JSON.stringify({ [hash]: { account: 'team', mailbox: 'team@fixture1.example.com' } }),
  );
  fs.mkdirSync(path.join(root, 'accounts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'accounts', 'team.json'), CREDENTIALS);
  fs.mkdirSync(path.join(workspace, PLUGIN_HOOKS.slice('/workspace/'.length)), { recursive: true });
  for (const [file, schema] of [['inbound.db', INBOUND], ['outbound.db', OUTBOUND]] as const) {
    const db = new Database(path.join(workspace, file));
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec(schema);
    db.close();
  }
  return workspace;
}

function sandboxed(workspace: string, command: string[]): string[] {
  const accounts = path.join(path.dirname(workspace), 'accounts');
  return [
    'bwrap',
    '--die-with-parent',
    '--unshare-pid',
    '--ro-bind', '/usr', '/usr',
    '--ro-bind', '/etc', '/etc',
    '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64',
    '--symlink', 'usr/bin', '/bin',
    '--symlink', 'usr/sbin', '/sbin',
    '--proc', '/proc',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
    ...(process.execPath.startsWith('/usr/') ? [] : ['--ro-bind', path.dirname(process.execPath), path.dirname(process.execPath)]),
    '--ro-bind', RUNNER, RUNNER,
    '--bind', workspace, '/workspace',
    '--ro-bind', pinnedGuardHooksDir(), PLUGIN_HOOKS,
    '--ro-bind', accounts, GWS_ACCOUNTS,
    '--chdir', HOOK_CWD,
    '--clearenv',
    '--setenv', 'PATH', `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
    '--setenv', 'HOME', '/tmp',
    '--',
    ...command,
  ];
}

interface Staged {
  request: Record<string, unknown>;
  answer: unknown;
  stderr: string;
  startedAt: number;
  stagedAt: number;
}

/**
 * The staged request without its id and deadline. A deadline is the wall clock at staging plus the wait, so two hooks
 * staging one call differ in it by however far apart they ran; each must hold one unnamed wait from its own staging.
 */
function filed(side: Staged): Record<string, unknown> {
  const { requestId: _id, deadlineAt, ...rest } = side.request;
  expect(deadlineAt).toBeGreaterThanOrEqual(side.startedAt + UNNAMED_GATE_WAIT_MS);
  expect(deadlineAt).toBeLessThanOrEqual(side.stagedAt + UNNAMED_GATE_WAIT_MS);
  return rest;
}

/** Runs one handler on the call, waits for the request it stages, declines it, and returns that request. */
/** Runs one hook to exit in its own sandbox and returns its answer with the requests it staged. */
async function answeredBy(root: string, command: string[], call: Record<string, unknown>): Promise<{ answer: unknown; staged: number }> {
  const workspace = fixtureWorkspace(root);
  const [bin, ...args] = sandboxed(workspace, command);
  const child = spawn(bin!, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.on('data', (d) => (stdout += d));
  const exited = new Promise<void>((resolve) => child.on('close', () => resolve()));
  child.stdin.end(JSON.stringify(call));
  await exited;
  const db = new Database(path.join(workspace, 'outbound.db'), { readonly: true });
  try {
    const { n } = db.prepare('SELECT count(*) AS n FROM messages_out').get() as { n: number };
    return { answer: JSON.parse(stdout), staged: n };
  } finally {
    db.close();
  }
}

async function stagedBy(root: string, command: string[], call: Record<string, unknown>): Promise<Staged> {
  const workspace = fixtureWorkspace(root);
  const [bin, ...args] = sandboxed(workspace, command);
  const startedAt = Date.now();
  const child = spawn(bin!, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  const exited = new Promise<void>((resolve) => child.on('close', () => resolve()));
  child.stdin.end(JSON.stringify(call));

  const outbound = path.join(workspace, 'outbound.db');
  const deadline = Date.now() + 60_000;
  let row: { id: string; content: string } | null = null;
  while (!row && Date.now() < deadline) {
    const db = new Database(outbound, { readonly: true });
    try {
      db.exec('PRAGMA busy_timeout = 2000');
      row = db.prepare("SELECT id, content FROM messages_out WHERE kind = 'system'").get() as typeof row;
    } catch (err) {
      if ((err as { code?: string }).code !== 'SQLITE_BUSY') throw err;
    } finally {
      db.close();
    }
    if (!row) {
      if (child.exitCode !== null) break;
      await Bun.sleep(100);
    }
  }
  const stagedAt = Date.now();
  if (row) {
    const inbound = new Database(path.join(workspace, 'inbound.db'));
    inbound.exec('PRAGMA busy_timeout = 5000');
    inbound
      .prepare("INSERT INTO delivered (message_out_id, status, delivered_at, error) VALUES (?, 'failed', ?, 'declined')")
      .run(row.id, new Date().toISOString());
    inbound.close();
  } else {
    child.kill('SIGKILL');
  }
  await exited;
  if (!row) throw new Error(`${command.join(' ')} staged no request; it answered ${stdout || '(nothing)'}\n${stderr}`);
  return {
    request: JSON.parse(row.content) as Record<string, unknown>,
    answer: stdout ? JSON.parse(stdout) : null,
    stderr,
    startedAt,
    stagedAt,
  };
}

describe('one Codex call staged by the runner chain and by the plugin hook', () => {
  let root: string;

  beforeAll(() => {
    allowSubprocess(['bwrap']);
    const probe = spawnSync('bwrap', ['--ro-bind', '/', '/', '--', 'true']);
    if (probe.status !== 0) {
      throw new Error(`bubblewrap cannot start a namespace here (${probe.error?.message ?? probe.stderr.toString()})`);
    }
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-parity-'));
  });

  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('files the same approval request, field for field, for a gated command run in its tool workdir', async () => {
    const call = {
      hook_event_name: 'PreToolUse',
      session_id: 'parity-session',
      tool_name: 'exec_command',
      tool_input: { cmd: 'git push --force origin main', workdir: 'sub' },
      tool_use_id: 'call_parity_1',
      cwd: HOOK_CWD,
    };
    const [runner, plugin] = await Promise.all([
      stagedBy(fs.mkdtempSync(path.join(root, 'runner-')), [process.execPath, path.join(RUNNER, 'src/codex-hooks/cli.ts'), 'PreToolUse'], call),
      stagedBy(fs.mkdtempSync(path.join(root, 'plugin-')), ['bash', path.join(PLUGIN_HOOKS, 'codex-guard.sh'), 'PreToolUse'], call),
    ]);
    const [fromRunner, fromPlugin] = [filed(runner), filed(plugin)];
    expect(fromRunner.action).toBe('request_destructive_gate');
    expect(String(fromRunner.summary)).toContain(`${HOOK_CWD}/sub`);
    expect(fromRunner).toEqual(fromPlugin);
    for (const side of [runner, plugin]) {
      expect((side.answer as { hookSpecificOutput?: { permissionDecision?: string } })?.hookSpecificOutput?.permissionDecision).toBe('deny');
    }
  }, 90_000);

  /** A send with fixture credentials and a heredoc body, run from `workdir` with `flags` after its body. */
  const emailCall = (toolUseId: string, flags = '', workdir?: string) => ({
    hook_event_name: 'PreToolUse',
    session_id: 'parity-session',
    tool_name: 'exec_command',
    tool_input: {
      cmd: [
        `export GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE=${GWS_ACCOUNTS}/team.json`,
        "BODY=$(cat <<'EOF'",
        'The quarterly numbers are attached.',
        'EOF',
        ')',
        `gws gmail +send --to person8@fixture1.example.com --subject Numbers --body "$BODY"${flags}`,
      ].join('\n'),
      ...(workdir ? { workdir } : {}),
    },
    tool_use_id: toolUseId,
    cwd: HOOK_CWD,
  });

  it('files the same email approval request, field for field, for a send with fixture credentials and mailbox', async () => {
    const call = emailCall('call_parity_2');
    const [runner, plugin] = await Promise.all([
      stagedBy(fs.mkdtempSync(path.join(root, 'runner-')), [process.execPath, path.join(RUNNER, 'src/codex-hooks/cli.ts'), 'PreToolUse'], call),
      stagedBy(fs.mkdtempSync(path.join(root, 'plugin-')), ['bash', path.join(PLUGIN_HOOKS, 'codex-guard.sh'), 'PreToolUse'], call),
    ]);
    const [fromRunner, fromPlugin] = [filed(runner), filed(plugin)];
    expect(fromRunner.action).toBe('request_bash_gate');
    expect(String(fromRunner.summary)).toContain('The quarterly numbers are attached.');
    expect('waitMs' in fromRunner).toBe(false);
    expect(fromRunner).toEqual(fromPlugin);
  }, 90_000);

  it('files the same email approval request for a send attaching a file by a path relative to its tool workdir', async () => {
    const call = emailCall('call_parity_4', ' --attach report.csv', 'sub');
    const [runner, plugin] = await Promise.all([
      stagedBy(fs.mkdtempSync(path.join(root, 'runner-')), [process.execPath, path.join(RUNNER, 'src/codex-hooks/cli.ts'), 'PreToolUse'], call),
      stagedBy(fs.mkdtempSync(path.join(root, 'plugin-')), ['bash', path.join(PLUGIN_HOOKS, 'codex-guard.sh'), 'PreToolUse'], call),
    ]);
    const [fromRunner, fromPlugin] = [filed(runner), filed(plugin)];
    expect(String(fromRunner.summary)).toContain('report.csv');
    expect(fromRunner).toEqual(fromPlugin);
  }, 90_000);

  it('refuses, on both sides and without a card, a send attaching a file its tool workdir does not hold', async () => {
    const call = emailCall('call_parity_5', ' --attach missing.csv', 'sub');
    const sides = await Promise.all([
      answeredBy(fs.mkdtempSync(path.join(root, 'runner-')), [process.execPath, path.join(RUNNER, 'src/codex-hooks/cli.ts'), 'PreToolUse'], call),
      answeredBy(fs.mkdtempSync(path.join(root, 'plugin-')), ['bash', path.join(PLUGIN_HOOKS, 'codex-guard.sh'), 'PreToolUse'], call),
    ]);
    for (const side of sides) {
      const out = (side.answer as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } })
        ?.hookSpecificOutput;
      expect([side.staged, out?.permissionDecision]).toEqual([0, 'deny']);
      expect(out?.permissionDecisionReason).toContain(`because it does not exist`);
      expect(out?.permissionDecisionReason).toContain(`(\`${HOOK_CWD}/sub\`)`);
    }
  }, 90_000);

  it('refuses, on both sides and without a card, a send whose body is read with cat from a file', async () => {
    const call = {
      hook_event_name: 'PreToolUse',
      session_id: 'parity-session',
      tool_name: 'exec_command',
      tool_input: {
        cmd: [
          `export GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE=${GWS_ACCOUNTS}/team.json`,
          `BODY=$(cat ${HOOK_CWD}/sub/note.txt)`,
          'gws gmail +send --to person8@fixture1.example.com --subject Numbers --body "$BODY"',
        ].join('\n'),
      },
      tool_use_id: 'call_parity_3',
      cwd: HOOK_CWD,
    };
    const sides = await Promise.all([
      answeredBy(fs.mkdtempSync(path.join(root, 'runner-')), [process.execPath, path.join(RUNNER, 'src/codex-hooks/cli.ts'), 'PreToolUse'], call),
      answeredBy(fs.mkdtempSync(path.join(root, 'plugin-')), ['bash', path.join(PLUGIN_HOOKS, 'codex-guard.sh'), 'PreToolUse'], call),
    ]);
    for (const side of sides) {
      const out = (side.answer as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } })
        ?.hookSpecificOutput;
      expect([side.staged, out?.permissionDecision]).toEqual([0, 'deny']);
      expect(out?.permissionDecisionReason).toContain('Email send refused: run it as its own Bash command.');
    }
  }, 90_000);
});
