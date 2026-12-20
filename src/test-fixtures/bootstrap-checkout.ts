import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

/** A guard bundle with every export the validation requires, whose evaluateBashCommand is `evaluate`. */
export const guardBundleSource = (evaluate: string, omit = '') =>
  [
    `export const evaluateBashCommand = ${evaluate};`,
    'export const consumeGateApproval = () => false;',
    "export const runNanoclawGate = () => 'denied';",
    'export const IS_NANOCLAW = false;',
    'export const checkEditProtection = () => null;',
    'export const EDIT_TOOLS = new Set();',
    "export const EMAIL_GATE_ACTION = 'request_bash_gate';",
    "export const evaluateEmailSend = () => ({ action: 'allow' });",
    ...[
      'commandLineOf',
      'evaluateSelfApproval',
      'evaluateSnowflakeConnector',
      'evaluateGitCloneDestination',
      'gateClaimKey',
      'claimGateRequest',
      'publishGateClaim',
      'abandonGateClaim',
      'gateRequestAlreadyDecided',
      'draftChangedSince',
      'shellCwdOf',
      'emailGateRequestContent',
      'gateReceiptOf',
      'claimedPeerReceipt',
    ].map((name) => `export const ${name} = () => null;`),
  ]
    .filter((line) => !omit || !line.includes(omit))
    .join('\n');
export const JUDGES = "(c) => ({ action: c === 'rm -rf /' ? 'block' : 'allow' })";

/** Answers the Codex hook shape, or with `--agy` the agy one, blocking only `rm -rf /`. */
const WORKFLOW_GUARD = `import { readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf-8'));
const agy = process.argv.includes('--agy');
const command = agy ? input.toolCall?.args?.CommandLine : input.tool_input?.command;
const deny = command === 'rm -rf /';
process.stdout.write(JSON.stringify(agy ? { decision: deny ? 'deny' : 'allow' } : deny ? { hookSpecificOutput: { permissionDecision: 'deny' } } : { continue: true }));`;

/** The Claude workflow hook: blocks through a parser it imports from its installed dependencies, as the real one does. */
const CLAUDE_HOOK = `import { verdict } from 'fixture-shell-parser';
const input = JSON.parse(await Bun.stdin.text());
if (verdict(input.tool_input?.command) === 'block') {
  console.error('BLOCKED: fixture');
  process.exit(2);
}`;

const EXECUTABLE = new Set([
  'plugins/workflow-agents/hooks/codex-guard.sh',
  'plugins/workflow-agents/hooks/agy-guard.sh',
  'plugins/workflow/hooks/run-hook.sh',
]);

const BOOTSTRAP_FILES: Record<string, string> = {
  '.gitignore': 'node_modules/\n*.local.json\n*.local.json.lock\n',
  'plugins/workflow-agents/hooks/guards/guard-core.mjs': guardBundleSource(JUDGES),
  'plugins/workflow-agents/hooks/guards/workflow-guard.mjs': WORKFLOW_GUARD,
  'plugins/workflow-agents/hooks/codex-guard.sh':
    '#!/usr/bin/env bash\nexec bun --no-install --no-env-file --config=/dev/null "$(dirname "$0")/guards/workflow-guard.mjs" "$@"\n',
  'plugins/workflow-agents/hooks/agy-guard.sh':
    '#!/usr/bin/env bash\nexec bun --no-install --no-env-file --config=/dev/null "$(dirname "$0")/guards/workflow-guard.mjs" --agy\n',
  'plugins/workflow/hooks/run-hook.sh':
    '#!/bin/bash\ncat | bun --no-install --no-env-file --config=/dev/null "$(cd "$(dirname "$0")" && pwd)/$1"\n',
  'plugins/workflow/hooks/guards/block-destructive.ts': CLAUDE_HOOK,
  'plugins/workflow/.claude-plugin/plugin.json': JSON.stringify({
    name: 'fixture-workflow',
    hooks: './hooks/workflow-hooks.json',
  }),
  'plugins/workflow/hooks/workflow-hooks.json': JSON.stringify({
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: 'true' }] }],
      PreToolUse: [
        {
          hooks: [
            {
              type: 'command',
              command:
                'NANOCLAW_GATE_WAIT_SECONDS=14400 ${CLAUDE_PLUGIN_ROOT}/hooks/run-hook.sh guards/block-destructive.ts',
            },
          ],
        },
        { matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'exit 2' }] },
      ],
    },
  }),
};

/** Writes the checkout's files under `root`, with any replaced by `overrides` (null removes it). */
export function writeBootstrapFiles(root: string, overrides: Record<string, string | null> = {}): void {
  for (const [rel, content] of Object.entries({ ...BOOTSTRAP_FILES, ...overrides })) {
    const target = path.join(root, rel);
    if (content === null) {
      fs.rmSync(target, { force: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    if (EXECUTABLE.has(rel)) fs.chmodSync(target, 0o755);
  }
}

/** What an install leaves beside the workflow hooks: the parser package, and a cache the snapshot must not copy. */
export function installBootstrapDependencies(
  root: string,
  verdict = "(c) => (c?.startsWith('rm -rf /') ? 'block' : 'allow')",
): void {
  const pkg = path.join(root, 'plugins/workflow/hooks/node_modules/fixture-shell-parser');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(
    path.join(pkg, 'package.json'),
    JSON.stringify({ name: 'fixture-shell-parser', type: 'module', main: 'index.js' }),
  );
  fs.writeFileSync(path.join(pkg, 'index.js'), `export const verdict = ${verdict};\n`);
  const cache = path.join(root, 'plugins/workflow/hooks/node_modules/.cache');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, 'entry'), 'cached');
}

const gitEnv = () => ({
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf-8', stdio: 'pipe' }).trim();
}

export function commitAll(root: string, message: string): string {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '--allow-empty', '-m', message);
  return git(root, 'rev-parse', 'HEAD');
}

/** A committed bootstrap checkout at `root` with its dependencies installed; returns the commit. */
export function createBootstrapCheckout(root: string): string {
  fs.mkdirSync(root, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  writeBootstrapFiles(root);
  const commit = commitAll(root, 'bootstrap');
  installBootstrapDependencies(root);
  return commit;
}
