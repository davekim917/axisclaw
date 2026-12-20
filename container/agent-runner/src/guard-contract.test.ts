/**
 * The runner's guard contract against the pinned bootstrap tree (guard-core.pin.json), loaded the way a container
 * loads it: a separate bun with no package install, no env file and no config, from a directory with no
 * node_modules above it. Every export the runner reads must answer through callGuard and readGuard.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { pinnedGuardHooksDir } from '../scripts/guard-pin.js';
import { EDIT_TOOL_NAMES } from './codex-hooks/tool-names.js';
import { allowSubprocess } from './test-hermeticity.js';

const PRIMITIVE = new URL('./guard-core.ts', import.meta.url).pathname;

/** The host's bash-gate test pins the receipt of this request to the same hex. */
const RECEIPT_VECTOR = {
  action: 'request_bash_gate',
  requestId: 'gate-1700000000000-vector',
  label: 'Post to #general: "Hi 😀"',
  summary: '*To:* #general\n> line "two" \\ back \ud800',
  sendParts: ['Hi 😀\n'],
  pureSend: true,
  command: "printf '%s' 'Hi 😀' | tee out.txt",
};

/** What the probe prints: each call's outcome, every export's type in the bundle, and the source core's own load. */
interface ProbeReport {
  calls: Record<string, { ok: boolean; value?: unknown; reason?: string }>;
  exportTypes: Record<string, string> | { error: string };
  sourceCore: string;
}

const PROBE = (guards: string, work: string) => `
import { GUARD_EXPORTS, callGuard, readGuard, setGuardCoreDirForTest } from ${JSON.stringify(PRIMITIVE)};
setGuardCoreDirForTest(${JSON.stringify(guards)});
const cwd = ${JSON.stringify(work)};
const show = (o) => (o.ok ? { ok: true, value: o.value instanceof Set ? [...o.value].sort() : o.value } : { ok: false, reason: o.reason });
const calls = {
  'rm -rf /': show(await callGuard('evaluateBashCommand', 'rm -rf /', { cwd })),
  'git status': show(await callGuard('evaluateBashCommand', 'git status', { cwd })),
  'git push --force origin main': show(await callGuard('evaluateBashCommand', 'git push --force origin main', { cwd })),
  'self-approval': show(await callGuard('evaluateSelfApproval', 'touch .claude-destructive-gate')),
  'snowflake connector': show(await callGuard('evaluateSnowflakeConnector', 'python -c "import snowflake.connector"')),
  'git clone into a managed dir': show(await callGuard('evaluateGitCloneDestination', 'git clone https://example.com/x /workspace/agent/x')),
  'argv': show(await callGuard('commandLineOf', ['bash', '-lc', 'git status'])),
  'email --dry-run': show(await callGuard('evaluateEmailSend', 'gws gmail +send --to person8@fixture1.example.com --body x --dry-run', { isScheduledTask: false, cwd })),
  'edit .env': show(await callGuard('checkEditProtection', 'Write', { file_path: cwd + '/.env' })),
  'IS_NANOCLAW': show(await readGuard('IS_NANOCLAW')),
  'EMAIL_GATE_ACTION': show(await readGuard('EMAIL_GATE_ACTION')),
  'cwd of a call with a workdir': show(await callGuard('shellCwdOf', { cwd, tool_input: { command: 'ls', workdir: 'sub' } })),
  'receipt of the host vector': show(await callGuard('gateReceiptOf', ${JSON.stringify(JSON.stringify(RECEIPT_VECTOR))})),
};
const verdict = { action: 'gate', label: 'Email send to person8@fixture1.example.com', summary: '*To:* person8@fixture1.example.com', pureSend: true };
const command = 'gws gmail +send --to person8@fixture1.example.com --body hi';
const build = (requestId, toolUseId, deadlineAt, card = verdict) =>
  callGuard('emailGateRequestContent', requestId, card, command, toolUseId, undefined, deadlineAt);
const request = async (...args) => {
  const built = await build(...args);
  return built.ok ? built.value : null;
};
const filed = await build('gate-peer', 'toolu-a', 2000);
const stored = filed.ok ? filed.value : null;
calls['email request'] = show(filed.ok ? { ok: true, value: JSON.parse(filed.value) } : filed);
const join = async (claimed, own, from = stored) =>
  own === null || from === null
    ? { ok: false, reason: 'a request to compare did not build' }
    : show(await callGuard('claimedPeerReceipt', from, claimed, own));
calls['join: the same call'] = await join('gate-peer', await request('gate-peer', 'toolu-a', 1000));
calls['join: a stored row the claim did not name'] = await join('gate-other', await request('gate-other', 'toolu-a', 1000));
const storedWithoutCall = await request('gate-peer', undefined, 2000);
calls['a request filed for no tool call'] = show({ ok: storedWithoutCall !== null, value: storedWithoutCall && JSON.parse(storedWithoutCall) });
calls['join: no tool call'] = await join('gate-peer', await request('gate-peer', undefined, 1000), storedWithoutCall);
calls['join: another tool call'] = await join('gate-peer', await request('gate-peer', 'toolu-b', 1000));
calls['join: a card that shows something else'] = await join('gate-peer', await request('gate-peer', 'toolu-a', 1000, { ...verdict, summary: 'A note to yourself.' }));
calls['receipt of the stored request'] = show(await callGuard('gateReceiptOf', stored));
const tools = await readGuard('EDIT_TOOLS');
calls['EDIT_TOOLS has Write'] = tools.ok ? { ok: true, value: tools.value.has('Write') } : { ok: false, reason: tools.reason };
calls['EDIT_TOOLS'] = show(tools);
let exportTypes;
try {
  const bundle = await import(${JSON.stringify(path.join(guards, 'guard-core.mjs'))});
  exportTypes = Object.fromEntries(Object.keys(GUARD_EXPORTS).map((n) => [n, bundle[n] instanceof Set ? 'Set' : typeof bundle[n]]));
} catch (err) {
  exportTypes = { error: String(err?.message ?? err) };
}
let sourceCore = 'loads';
try {
  await import(${JSON.stringify(path.join(guards, 'block-destructive-core.ts'))});
} catch (err) {
  sourceCore = String(err?.message ?? err);
}
console.log(JSON.stringify({ calls, exportTypes, sourceCore }));
`;

describe('the pinned bootstrap guard bundle meets the runner contract', () => {
  let work: string;
  let report: ProbeReport;
  let diagnosis: string;

  beforeAll(() => {
    allowSubprocess(['bun']);
    const guards = path.join(pinnedGuardHooksDir(), 'guards');
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-contract-'));
    for (let dir = work; dir !== path.dirname(dir); dir = path.dirname(dir)) {
      expect(fs.existsSync(path.join(dir, 'node_modules'))).toBe(false);
    }
    fs.writeFileSync(path.join(work, 'probe.mjs'), PROBE(guards, work));
    const run = spawnSync(process.execPath, ['--no-install', '--no-env-file', '--config=/dev/null', 'probe.mjs'], {
      cwd: work,
      env: { HOME: work, PATH: process.env.PATH ?? '/usr/bin:/bin' },
      encoding: 'utf8',
    });
    expect(run.status, run.stderr).toBe(0);
    report = JSON.parse(run.stdout) as ProbeReport;
    const failed = Object.entries(report.calls).filter(([, o]) => !o.ok);
    diagnosis = [
      ...failed.map(([call, o]) => `${call}: ${o.reason}`),
      `source core ${path.join(guards, 'block-destructive-core.ts')}: ${report.sourceCore}`,
    ].join('\n');
  });

  afterAll(() => fs.rmSync(work, { recursive: true, force: true }));

  it('answers every call through the primitive', () => {
    expect(Object.entries(report.calls).filter(([, o]) => !o.ok).map(([call]) => call), diagnosis).toEqual([]);
  });

  it('exports everything the runner reads, with the type it reads', () => {
    expect(report.exportTypes, diagnosis).toEqual({
      evaluateBashCommand: 'function',
      consumeGateApproval: 'function',
      runNanoclawGate: 'function',
      commandLineOf: 'function',
      evaluateSelfApproval: 'function',
      evaluateSnowflakeConnector: 'function',
      evaluateGitCloneDestination: 'function',
      gateClaimKey: 'function',
      claimGateRequest: 'function',
      publishGateClaim: 'function',
      abandonGateClaim: 'function',
      gateRequestAlreadyDecided: 'function',
      evaluateEmailSend: 'function',
      draftChangedSince: 'function',
      checkEditProtection: 'function',
      shellCwdOf: 'function',
      emailGateRequestContent: 'function',
      gateReceiptOf: 'function',
      claimedPeerReceipt: 'function',
      IS_NANOCLAW: 'boolean',
      EDIT_TOOLS: 'Set',
      EMAIL_GATE_ACTION: 'string',
    });
  });

  it('judges commands as the runner relies on', () => {
    const action = (call: string) => (report.calls[call]?.value as { action?: string } | undefined)?.action;
    expect(
      ['rm -rf /', 'git status', 'git push --force origin main', 'self-approval', 'snowflake connector', 'git clone into a managed dir', 'email --dry-run'].map(
        (call) => [call, action(call)],
      ),
      diagnosis,
    ).toEqual([
      ['rm -rf /', 'block'],
      ['git status', 'allow'],
      ['git push --force origin main', 'gate'],
      ['self-approval', 'block'],
      ['snowflake connector', 'block'],
      ['git clone into a managed dir', 'block'],
      ['email --dry-run', 'allow'],
    ]);
    expect(report.calls.argv?.value, diagnosis).toBe('git status');
    expect(typeof report.calls['edit .env']?.value, diagnosis).toBe('string');
    expect(report.calls['EDIT_TOOLS has Write']?.value, diagnosis).toBe(true);
  });

  it('files the email request and its receipt the way the host reads them', () => {
    expect(report.calls.EMAIL_GATE_ACTION?.value, diagnosis).toBe('request_bash_gate');
    expect(report.calls['cwd of a call with a workdir']?.value, diagnosis).toBe(path.join(work, 'sub'));
    expect(report.calls['receipt of the host vector']?.value, diagnosis).toBe(
      'gate-v1:ab6f1696f669456151c7439d24167dec07a70e4153c9352f4acc9501416985b0',
    );
    expect(report.calls['email request']?.value, diagnosis).toEqual({
      action: 'request_bash_gate',
      requestId: 'gate-peer',
      label: 'Email send to person8@fixture1.example.com',
      summary: '*To:* person8@fixture1.example.com',
      command: 'gws gmail +send --to person8@fixture1.example.com --body hi',
      pureSend: true,
      toolUseId: 'toolu-a',
      deadlineAt: 2000,
    });
  });

  it("joins a peer's card only for the row the claim named, filed for this same tool call", () => {
    const receipt = report.calls['receipt of the stored request']?.value;
    expect(receipt, diagnosis).toMatch(/^gate-v1:[0-9a-f]{64}$/);
    expect(report.calls['a request filed for no tool call']?.value, diagnosis).not.toHaveProperty('toolUseId');
    expect(
      [
        'join: the same call',
        'join: a stored row the claim did not name',
        'join: no tool call',
        'join: another tool call',
        'join: a card that shows something else',
      ].map((call) => [call, report.calls[call]?.ok, report.calls[call]?.value]),
      diagnosis,
    ).toEqual([
      ['join: the same call', true, receipt],
      ['join: a stored row the claim did not name', true, null],
      ['join: no tool call', true, null],
      ['join: another tool call', true, null],
      ['join: a card that shows something else', true, null],
    ]);
  });

  it('names no edit tool the runner would let through when its own modules fail to load', () => {
    const tools = report.calls.EDIT_TOOLS?.value as string[] | undefined;
    expect(tools?.length, diagnosis).toBeGreaterThan(0);
    expect(tools?.filter((tool) => !EDIT_TOOL_NAMES.has(tool)), diagnosis).toEqual([]);
  });
});
