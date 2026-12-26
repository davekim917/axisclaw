import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { getUndeliveredMessages } from '../db/messages-out.js';
import { closeSessionDb, initTestSessionDb } from '../modules/mailbox/testing.js';
import { allowSubprocess, resetHermeticityAllowances } from '../test-hermeticity.js';
import { hookFailureDenyReason, recordHookFailure, summarizeHookError } from './hook-failure.js';

describe('summarizeHookError', () => {
  it('keeps the error class and message on one line', () => {
    const err = new TypeError('database is locked\n    at open (connection.ts:55)');
    expect(summarizeHookError(err)).toBe('TypeError: database is locked at open (connection.ts:55)');
  });

  it('bounds a long message', () => {
    const summary = summarizeHookError(new Error('x'.repeat(500)));
    expect(summary.length).toBe(201);
    expect(summary.endsWith('…')).toBe(true);
  });

  it('never includes the stack', () => {
    const err = new Error('boom');
    err.stack = 'Error: boom\n    at secretFrame (/workspace/agent/secret.ts:1:1)';
    expect(summarizeHookError(err)).not.toContain('secretFrame');
  });

  it('stringifies a non-Error throw', () => {
    expect(summarizeHookError('plain failure')).toBe('plain failure');
  });
});

describe('hookFailureDenyReason', () => {
  it('names the stage and cause and asks for one retry, not a report-only halt', () => {
    const reason = hookFailureDenyReason('mailbox start', new Error('database is locked'));
    expect(reason.startsWith('BLOCKED: ')).toBe(true);
    expect(reason).toContain('at mailbox start (Error: database is locked)');
    expect(reason).toContain('not a policy verdict');
    expect(reason).toContain('retry the command once');
    expect(reason).toContain('UTC time');
    expect(reason).not.toContain('rather than retrying');
  });
});

describe('recordHookFailure', () => {
  afterEach(() => closeSessionDb());

  it('writes a record-only work_log row naming the stage and cause', async () => {
    initTestSessionDb();
    await recordHookFailure('hook chain', new Error('database is locked'));
    const rows = getUndeliveredMessages().filter((row) => row.kind === 'work_log');
    expect(rows).toHaveLength(1);
    const text = (JSON.parse(rows[0].content) as { text: string }).text;
    expect(text).toContain('PreToolUse failed closed at hook chain');
    expect(text).toContain('Error: database is locked');
    expect(text).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
  });

  it('marks the row as a hook failure the host logs, naming the call and what was decided', async () => {
    initTestSessionDb();
    await recordHookFailure('module load', new Error('Cannot find module'), { tool: 'view_image', decision: 'allow' });
    const [row] = getUndeliveredMessages().filter((r) => r.kind === 'work_log');
    const content = JSON.parse(row.content) as { text: string; hookFailure: unknown };
    expect(content.hookFailure).toEqual({
      stage: 'module load',
      detail: 'Error: Cannot find module',
      tool: 'view_image',
      decision: 'allow',
    });
    expect(content.text).toContain('PreToolUse failed open at module load on view_image');
  });

  it('resolves without throwing when no mailbox is available', async () => {
    await expect(recordHookFailure('mailbox start', new Error('unable to open database file'))).resolves.toBeUndefined();
  });
});

describe('codex hook CLI fail-closed deny', () => {
  const BASE = '/tmp/nanoclaw-codex-hook-failure-test';

  beforeEach(() => {
    allowSubprocess(['bun']);
    fs.rmSync(BASE, { recursive: true, force: true });
    fs.mkdirSync(BASE, { recursive: true });
  });
  afterEach(() => {
    resetHermeticityAllowances();
    fs.rmSync(BASE, { recursive: true, force: true });
  });

  // With no session DBs reachable the mailbox cannot start, which is the stage this exercises.
  it.skipIf(fs.existsSync('/workspace/outbound.db'))('denies with the stage and cause when the mailbox cannot start', () => {
    const inputFile = path.join(BASE, 'input.json');
    fs.writeFileSync(
      inputFile,
      JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'exec_command', tool_input: { command: 'echo hi' } }),
    );
    const proc = Bun.spawnSync(['bun', path.join(import.meta.dir, 'cli.ts'), 'PreToolUse'], {
      stdin: Bun.file(inputFile),
    });
    expect(proc.exitCode).toBe(0);
    const out = JSON.parse(proc.stdout.toString()) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('at mailbox start (');
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain('retry the command once');
    expect(proc.stderr.toString()).toContain('runtime error in PreToolUse at mailbox start');
  });

  it('tells the agent, and records for the host, that a text could not be put back', async () => {
    const recorded = path.join(BASE, 'recorded');
    const tree = treeWith({
      'modules/index.ts': '',
      'mailbox/index.ts': MAILBOX_STUB,
      'cli/headless-depth.ts': "export const HEADLESS_DEPTH_ENV = 'NANOCLAW_HEADLESS_DEPTH';\n",
      'compaction-context.ts': 'throw new Error("module did not load");\n',
      'db/messages-out.ts': `import fs from 'fs';
        export const writeMessageOut = async (row) => fs.writeFileSync(${JSON.stringify(recorded)}, row.content);\n`,
    });
    const proc = Bun.spawnSync(['bun', path.join(tree, 'codex-hooks', 'cli.ts'), 'SessionStart', 'tasks'], {
      stdin: new Blob(['{}']),
    });
    expect(proc.exitCode).toBe(0);
    expect(JSON.parse(proc.stdout.toString())).toEqual({
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: expect.stringContaining('could not be put back') },
    });
    for (let attempt = 0; attempt < 100 && !fs.existsSync(recorded); attempt++) await Bun.sleep(50);
    const { text, hookFailure } = JSON.parse(fs.readFileSync(recorded, 'utf8')) as { text: string; hookFailure: unknown };
    expect(text).toContain('[codex-hook] SessionStart failed open at module load on compaction restore: tasks');
    expect(hookFailure).toMatchObject({ detail: 'Error: module did not load', decision: 'allow' });
  });

  it('puts the named text back after a compaction, and nothing in a headless run', () => {
    const tree = treeWith({
      'modules/index.ts': '',
      'mailbox/index.ts': MAILBOX_STUB,
      'cli/headless-depth.ts': "export const HEADLESS_DEPTH_ENV = 'NANOCLAW_HEADLESS_DEPTH';\n",
      'compaction-context.ts':
        "export const compactionTexts = () => ({ tasks: () => 'the live list', bootstrap: () => '' });\n" +
        'export const textWithinBytes = (part, max) => part(max);\n',
    });
    const run = (name: string, env: Record<string, string> = {}) => {
      const proc = Bun.spawnSync(['bun', path.join(tree, 'codex-hooks', 'cli.ts'), 'SessionStart', name], {
        env: { PATH: process.env.PATH, ...env },
      });
      expect([proc.exitCode, proc.stderr.toString()]).toEqual([0, '']);
      return proc.stdout.toString();
    };
    expect(JSON.parse(run('tasks'))).toEqual({
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'the live list' },
    });
    expect(run('bootstrap')).toBe('');
    expect(run('tasks', { NANOCLAW_HEADLESS_DEPTH: '1' })).toBe('');
  });

  function runCli(cwdTree: string | null, input: unknown): { status: number | null; out: unknown; stderr: string } {
    const inputFile = path.join(BASE, 'input.json');
    fs.writeFileSync(inputFile, typeof input === 'string' ? input : JSON.stringify(input));
    const cli = cwdTree ? path.join(cwdTree, 'codex-hooks', 'cli.ts') : path.join(import.meta.dir, 'cli.ts');
    const proc = Bun.spawnSync(['bun', cli, 'PreToolUse'], { stdin: Bun.file(inputFile) });
    const stdout = proc.stdout.toString();
    return { status: proc.exitCode, out: stdout ? JSON.parse(stdout) : null, stderr: proc.stderr.toString() };
  }

  /** The real hook CLI beside the real modules it imports first, with the rest replaced by `stubs`. */
  function treeWith(stubs: Record<string, string>): string {
    const tree = path.join(BASE, 'tree');
    fs.mkdirSync(path.join(tree, 'codex-hooks'), { recursive: true });
    for (const name of ['cli.ts', 'hook-failure.ts', 'tool-names.ts']) {
      const source = path.join(import.meta.dir, name);
      if (fs.existsSync(source)) fs.copyFileSync(source, path.join(tree, 'codex-hooks', name));
    }
    for (const [relative, body] of Object.entries(stubs)) {
      fs.mkdirSync(path.dirname(path.join(tree, relative)), { recursive: true });
      fs.writeFileSync(path.join(tree, relative), body);
    }
    return tree;
  }

  const deny = { hookSpecificOutput: expect.objectContaining({ permissionDecision: 'deny' }) };
  const MAILBOX_STUB = 'export const getAgentMailbox = () => ({ start: async () => {} });\nexport const readMailboxContext = async () => null;\n';

  it.skipIf(fs.existsSync('/workspace/outbound.db'))('lets a read tool run when the mailbox cannot start', () => {
    const result = runCli(null, { hook_event_name: 'PreToolUse', tool_name: 'view_image', tool_input: { path: 'a.png' } });
    expect([result.status, result.out]).toEqual([0, { continue: true }]);
  });

  it.skipIf(fs.existsSync('/workspace/outbound.db'))('denies a call whose tool it cannot read', () => {
    const result = runCli(null, { hook_event_name: 'PreToolUse', tool_input: { command: 'echo hi' } });
    expect([result.status, result.out]).toEqual([0, deny]);
  });

  it.each([
    ['apply_patch', deny],
    ['Bash', deny],
    ['Write', deny],
    ['view_image', { continue: true }],
  ])('answers %s when a module fails to load', (toolName, expected) => {
    const tree = treeWith({ 'codex-hooks/runner.ts': 'throw new Error("module did not load");\n' });
    const result = runCli(tree, { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: {} });
    expect([result.status, result.out]).toEqual([0, expected]);
    expect(result.stderr).toContain('at module load: Error: module did not load');
  });

  it('answers when the guard chain leaves a rejection unhandled', () => {
    const tree = treeWith({
      'modules/index.ts': 'export {};\n',
      'mailbox/index.ts': MAILBOX_STUB,
      'codex-hooks/runner.ts':
        'export async function runHookForCodex() { void Promise.reject(new Error("late")); return new Promise(() => {}); }\n',
    });
    const result = runCli(tree, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect([result.status, result.out]).toEqual([0, deny]);
    expect(result.stderr).toContain('at hook chain: Error: late');
  });

  it('passes a healthy decision through byte for byte', () => {
    const tree = treeWith({
      'modules/index.ts': 'export {};\n',
      'mailbox/index.ts': MAILBOX_STUB,
      'codex-hooks/runner.ts': 'export async function runHookForCodex() { return { continue: true }; }\n',
    });
    const inputFile = path.join(BASE, 'input.json');
    fs.writeFileSync(inputFile, JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} }));
    const proc = Bun.spawnSync(['bun', path.join(tree, 'codex-hooks', 'cli.ts'), 'PreToolUse'], { stdin: Bun.file(inputFile) });
    expect([proc.exitCode, proc.stdout.toString(), proc.stderr.toString()]).toEqual([0, '{"continue":true}', '']);
  });

  it('answers before a slow failure record, which still lands from its own process', () => {
    const marker = path.join(BASE, 'recorded');
    const tree = treeWith({
      'modules/index.ts': 'export {};\n',
      'mailbox/index.ts': MAILBOX_STUB,
      'db/messages-out.ts': `export function writeMessageOut() { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000); require('fs').writeFileSync(${JSON.stringify(marker)}, 'x'); }\n`,
      'codex-hooks/runner.ts': 'export async function runHookForCodex() { throw new Error("guard chain broke"); }\n',
    });
    const started = Date.now();
    const result = runCli(tree, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect(Date.now() - started).toBeLessThan(3000);
    expect([result.status, result.out]).toEqual([0, deny]);
    const until = Date.now() + 10_000;
    while (!fs.existsSync(marker) && Date.now() < until) Bun.sleepSync(100);
    expect(fs.existsSync(marker)).toBe(true);
  }, 15_000);

  it('answers when the failure itself cannot be turned into text', () => {
    const tree = treeWith({
      'modules/index.ts': 'export {};\n',
      'mailbox/index.ts': MAILBOX_STUB,
      'codex-hooks/runner.ts':
        'export async function runHookForCodex() { throw { toString() { throw new Error("no text"); } }; }\n',
    });
    const result = runCli(tree, { hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: {} });
    expect([result.status, result.out]).toEqual([0, deny]);
  });

  it.each([
    ['blank stdin', '  \n'],
    ['an empty tool name', { hook_event_name: 'PreToolUse', tool_name: '', tool_input: {} }],
    ['a whitespace tool name', { hook_event_name: 'PreToolUse', tool_name: '  ', tool_input: {} }],
  ])('denies %s when the runner fails to load', (_name, input) => {
    const tree = treeWith({ 'codex-hooks/runner.ts': 'throw new Error("module did not load");\n' });
    const result = runCli(tree, input);
    expect([result.status, result.out]).toEqual([0, deny]);
  });

  it.each([
    ['no tool name', { hook_event_name: 'PreToolUse', tool_input: {} }],
    ['an empty tool name', { hook_event_name: 'PreToolUse', tool_name: '', tool_input: {} }],
    ['a whitespace tool name', { hook_event_name: 'PreToolUse', tool_name: ' \t', tool_input: {} }],
  ])('denies %s even when the runner would allow it', (_name, input) => {
    const tree = treeWith({
      'modules/index.ts': 'export {};\n',
      'mailbox/index.ts': MAILBOX_STUB,
      'codex-hooks/runner.ts': 'export async function runHookForCodex() { return { continue: true }; }\n',
    });
    const result = runCli(tree, input);
    expect([result.status, result.out]).toEqual([0, deny]);
  });
});
