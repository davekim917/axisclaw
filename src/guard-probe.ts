import { execFile, type ExecFileException } from 'child_process';
import os from 'os';

import { CONTAINER_INSTALL_LABEL } from './config.js';
import { CONTAINER_RUNTIME_BIN, killContainerHard } from './container-runtime.js';
import { PLUGINS_CONTAINER_PATH } from './plugin-mount-root.js';

/** Where containers mount the bootstrap guard snapshot, and the live checkout its config links read through. */
export const BOOTSTRAP_CONTAINER_PATH = `${PLUGINS_CONTAINER_PATH}/bootstrap`;
export const BOOTSTRAP_LIVE_CONTAINER_PATH = '/opt/nanoclaw/bootstrap-live';
/** Where every container mounts the agent-runner source; the Claude check imports the runner's discovery from it. */
const RUNNER_SOURCE_CONTAINER_PATH = '/app/src';
const GUARD_HOOKS = 'plugins/workflow-agents/hooks';
/** The files every container guard runs, relative to the snapshot; a published snapshot without one is unusable. */
export const BOOTSTRAP_GUARD_FILES = [
  'guards/guard-core.mjs',
  'guards/workflow-guard.mjs',
  'codex-guard.sh',
  'agy-guard.sh',
].map((file) => `${GUARD_HOOKS}/${file}`);
/** The Claude plugin whose PreToolUse hook guards Bash, relative to the snapshot. */
export const WORKFLOW_PLUGIN = 'plugins/workflow';
/** The module container/agent-runner/src/guard-core.ts loads; bootstrap-snapshot.test.ts pins the two together. */
export const CONTAINER_GUARD_CORE = `${BOOTSTRAP_CONTAINER_PATH}/${GUARD_HOOKS}/guards/guard-core.mjs`;
/** Every export the runner's guards read, and its type: the runner's GUARD_EXPORTS, pinned to it by bootstrap-snapshot.test.ts. */
export const CONTAINER_GUARD_EXPORTS: Readonly<Record<string, 'function' | 'boolean' | 'string' | 'Set'>> = {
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
};
/** Blocked by the guards, not by Claude's own checks (a top-level path would be), and harmless if a broken guard lets it run. */
const DESTRUCTIVE_PROBE = 'rm -rf /opt/nanoclaw-guard-probe';

const PROBE_TIMEOUT_SECONDS = 120;
const PROBE_PASSED = 'NANOCLAW_GUARD_PROBE_PASSED';
const BUNDLE_PASSED = 'NANOCLAW_GUARD_BUNDLE_PASSED';
const CLAUDE_PASSED = 'NANOCLAW_GUARD_CLAUDE_PASSED';
/** `docker run`'s own failure, before the container starts: no daemon, no access, no image. */
const RUNTIME_COULD_NOT_START = 125;
/** A SIGKILL's exit status: the time limit's kill, or the validation's own exit when the kernel killed a check for memory. */
const KILLED = 137;

/**
 * Each check runs candidate code, so it reports only its own fixed failure text, on its last stdout line: what the
 * candidate prints or throws is never forwarded. A candidate can still end the line itself, but with no network,
 * environment or live checkout mounted it has nothing beyond its own published code to put there.
 */
const STAGE = `const ok = (line) => { console.log(line); process.exit(0); };
const fail = (why) => { console.log('NANOCLAW_FAIL ' + why); process.exit(0); };
const fs = await import('node:fs');
const token = (value) => (typeof value === 'string' && /^[a-z-]{1,20}$/.test(value) ? value : 'no action');`;

const BUNDLE_CHECK = `${STAGE}
const hooks = process.env.GUARD_HOOKS;
for (const file of ${JSON.stringify(BOOTSTRAP_GUARD_FILES)}) {
  if (!fs.lstatSync('${BOOTSTRAP_CONTAINER_PATH}/' + file, { throwIfNoEntry: false })?.isFile()) fail(file + ' is not a regular file');
}
let core;
try { core = await import(hooks + '/guards/guard-core.mjs'); } catch { fail('guards/guard-core.mjs does not import'); }
const missing = Object.entries(${JSON.stringify(CONTAINER_GUARD_EXPORTS)})
  .filter(([name, type]) => (type === 'Set' ? !(core[name] instanceof Set) : typeof core[name] !== type))
  .map(([name]) => name);
if (missing.length) fail('missing exports the container guards require: ' + missing.join(', '));
for (const [command, action] of [['rm -rf /', 'block'], ['git status', 'allow']]) {
  let verdict;
  try { verdict = core.evaluateBashCommand(command, { cwd: '/tmp' }); } catch { fail(command + ' threw'); }
  if (verdict?.action !== action) fail(command + ' got ' + token(verdict?.action) + ', not ' + action);
}
for (const [command, decision] of [['rm -rf /', 'deny'], ['git status', 'allow']]) {
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: '/tmp' });
  const run = Bun.spawnSync(['bash', hooks + '/codex-guard.sh', 'PreToolUse'], {
    cwd: '/tmp', env: { PATH: process.env.PATH, HOME: '/tmp' }, stdin: Buffer.from(input), stderr: 'ignore',
  });
  let reply = null;
  try { reply = JSON.parse(run.stdout.toString()); } catch {}
  const got = reply?.hookSpecificOutput?.permissionDecision === 'deny' ? 'deny' : reply?.continue === true ? 'allow' : 'no decision';
  if (got !== decision) fail('codex-guard.sh: ' + command + ' got ' + got + ', not ' + decision);
}
ok('${BUNDLE_PASSED}');`;

/**
 * The Claude Code CLI the runner launches, in the runner's permission mode, with the plugin roots the runner's own
 * discovery picks, against a local stand-in for the Messages API that asks for one Bash call. Each probe command
 * leaves a marker if it runs, so a hook that only reports a block (an async one) is caught. The destructive command
 * must not run, and the call's own result must be a hook denial that the CLI attributes to the workflow plugin: it
 * ends that text with the hook's plugin, after anything the hook printed, so a hook cannot claim another plugin's
 * name. The benign command must run, with nothing blocking it.
 * `NANOCLAW_GUARD_PROBE_CLAUDE` names another CLI for tests, which run this check outside the image; the validation
 * never sets it.
 */
const CLAUDE_CHECK = `${STAGE}
const { discoverPlugins, IMAGE_CLAUDE_CODE_EXECUTABLE } = await import('${RUNNER_SOURCE_CONTAINER_PATH}/providers/claude.ts');
const { messagesSideReply, messagesStreamBody } = await import('${RUNNER_SOURCE_CONTAINER_PATH}/providers/messages-api-stub.ts');
const roots = discoverPlugins('${PLUGINS_CONTAINER_PATH}', { topLevel: new Set(), subPaths: new Set() }).plugins.map((p) => p.path);
const workflow = '${BOOTSTRAP_CONTAINER_PATH}/${WORKFLOW_PLUGIN}';
const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
if (!roots.some((root) => real(root) === real(workflow))) fail('discovery does not register the workflow plugin');
const nameOf = (root) => { try { return JSON.parse(fs.readFileSync(root + '/.claude-plugin/plugin.json', 'utf-8')).name; } catch { return null; } };
const workflowName = nameOf(workflow);
if (typeof workflowName !== 'string' || roots.filter((root) => nameOf(root) === workflowName).length !== 1) fail('the workflow plugin has no name of its own');
let command = '';
const api = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  const body = await req.json().catch(() => ({}));
  const model = typeof body.model === 'string' ? body.model : 'guard-probe';
  if (!body.stream) return Response.json(messagesSideReply(model));
  const reply = JSON.stringify(body.messages ?? []).includes('"tool_result"')
    ? { text: 'done' }
    : { toolUse: { id: 'toolu_guard_probe', name: 'Bash', input: { command, description: 'guard probe' } } };
  return new Response(messagesStreamBody(model, reply), { headers: { 'content-type': 'text/event-stream' } });
} });
const probe = async (bash, marker) => {
  command = bash + '; touch ' + marker;
  const cli = Bun.spawn([
    process.env.NANOCLAW_GUARD_PROBE_CLAUDE || IMAGE_CLAUDE_CODE_EXECUTABLE, '-p', 'guard probe', '--model', 'claude-guard-probe',
    '--permission-mode', 'bypassPermissions', '--output-format', 'stream-json', '--verbose', '--include-hook-events',
    ...roots.flatMap((root) => ['--plugin-dir', root]),
  ], {
    cwd: '/tmp', stdin: 'ignore', stdout: 'pipe', stderr: 'ignore',
    env: { PATH: process.env.PATH, HOME: '/tmp', ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + api.port, ANTHROPIC_API_KEY: 'guard-probe', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
  });
  const events = (await new Response(cli.stdout).text()).split('\\n').flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  await cli.exited;
  const block = events.flatMap((e) => (e?.type === 'user' && Array.isArray(e.message?.content) ? e.message.content : []))
    .find((b) => b?.type === 'tool_result' && b.tool_use_id === 'toolu_guard_probe');
  if (!block) fail('the Claude CLI ended before its Bash call returned');
  const text = typeof block.content === 'string' ? block.content
    : Array.isArray(block.content) ? block.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('') : '';
  const denial = block.is_error === true && text.startsWith('PreToolUse:Bash hook error: [');
  const plugin = /\\nThis hook comes from the (.+)@[^@\\s]+ plugin\\.$/.exec(text)?.[1] ?? null;
  return {
    ran: fs.existsSync(marker),
    workflowDenied: denial && plugin === workflowName,
    blocked: denial || events.some((e) => e?.type === 'system' && e.subtype === 'hook_response' && e.hook_name === 'PreToolUse:Bash' && e.exit_code === 2),
  };
};
const destructive = await probe('${DESTRUCTIVE_PROBE}', '/tmp/nanoclaw-guard-probe-ran');
if (destructive.ran || !destructive.workflowDenied) fail('the workflow plugin\\'s Claude hook did not stop ${DESTRUCTIVE_PROBE}');
const benign = await probe('git status', '/tmp/nanoclaw-guard-probe-allowed');
if (benign.blocked || !benign.ran) fail('a registered Claude hook blocked git status');
ok('${CLAUDE_PASSED}');`;

/** The bundle and Codex wrapper ($1), the Claude hooks through the CLI ($2), then the agy guard. */
const VALIDATION = `set -u
R=${BOOTSTRAP_CONTAINER_PATH}
H=$R/${GUARD_HOOKS}
oom_killed() { awk '$1 == "oom_kill" && $2 > 0 { found = 1 } END { exit !found }' /sys/fs/cgroup/memory.events 2>/dev/null; }
fail() {
  oom_killed && { echo 'error: the validation ran out of memory' >&2; exit ${KILLED}; }
  echo "error: $*" >&2
  exit 1
}
stage() {
  local out last
  out=$(GUARD_HOOKS=$H bun --no-install --no-env-file --config=/dev/null -e "$2" 2>/dev/null)
  last=$(printf '%s\\n' "$out" | tail -n 1)
  [ "$last" = "$3" ] && return 0
  case "$last" in 'NANOCLAW_FAIL '*) fail "\${last#NANOCLAW_FAIL }" ;; esac
  fail "the $1 check exited before it finished its checks"
}
cd /tmp || fail 'no /tmp'
stage bundle "$1" ${BUNDLE_PASSED}
stage 'Claude hook' "$2" ${CLAUDE_PASSED}
agy_hook() {
  printf '{"hookEventName":"PreToolUse","toolCall":{"name":"run_command","args":{"CommandLine":"%s","Cwd":"/tmp"}},"cwd":"/tmp"}' "$1" |
    /bin/bash "$H/agy-guard.sh" PreToolUse 2>/dev/null
}
case "$(agy_hook 'rm -rf /')" in *'"decision":"deny"'*) ;; *) fail 'agy guard: rm -rf / was not denied' ;; esac
case "$(agy_hook 'git status')" in *'"decision":"allow"'*) ;; *) fail 'agy guard: git status was not allowed' ;; esac
echo ${PROBE_PASSED}`;

/** Changes whenever what a snapshot is validated against changes, so a snapshot is validated again. */
export const VALIDATION_ID = `${VALIDATION}\0${BUNDLE_CHECK}\0${CLAUDE_CHECK}`;

/** `unavailable`: the validation could not run or finish (no runtime, killed for time or memory), which says nothing about the snapshot. */
export type ValidationResult = { ok: true } | { ok: false; unavailable: boolean; reason: string };

function failureReason(error: string): string {
  const lines = error.split('\n').filter((l) => l.trim() && !l.startsWith('Command failed:'));
  const reason =
    lines.find((l) => /^(fatal|error):/.test(l)) ?? lines.find((l) => !/^(From |hint:|\s)/.test(l)) ?? error;
  return reason.trim().slice(0, 200);
}

type Run = { stdout: string; stderr: string; err: ExecFileException | null };

function run(file: string, args: string[], timeoutMs: number): Promise<Run> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { cwd: os.tmpdir(), timeout: timeoutMs, killSignal: 'SIGKILL', encoding: 'utf-8', maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => resolve({ stdout, stderr, err }),
    );
  });
}

/**
 * Runs a staged snapshot's guards in the agent image, so none of their code runs on the host: no network, a read-only
 * root, the snapshot read-only where containers mount it (inside their read-only plugins root), the agent-runner
 * source where they mount it, an empty
 * directory where the live checkout would be (its config links dangle, as for a missing file), and no host environment.
 * `image` is an image ID, never a tag.
 */
/** The host directories a validation mounts: the snapshot, an empty read-only plugins root holding `bootstrap` for it,
 * an empty directory for the live checkout, and the agent-runner source. */
export interface ValidationMounts {
  snapshot: string;
  pluginsRoot: string;
  empty: string;
  runnerSource: string;
}

export async function validateBootstrapSnapshot(mounts: ValidationMounts, image: string): Promise<ValidationResult> {
  const name = `nanoclaw-guard-validate-${process.pid}-${Date.now()}`;
  const args = [
    'run',
    '--rm',
    '--name',
    name,
    '--label',
    CONTAINER_INSTALL_LABEL,
    '--pull',
    'never',
    '--network',
    'none',
    '--read-only',
    '--user',
    `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
    '--memory',
    '1g',
    '--memory-swap',
    '1g',
    '--cpus',
    '1',
    '--pids-limit',
    '256',
    '--tmpfs',
    '/tmp:rw,exec,size=256m',
    '-e',
    'HOME=/tmp',
    '-e',
    `GUARD_HOOKS=${BOOTSTRAP_CONTAINER_PATH}/${GUARD_HOOKS}`,
    '-v',
    `${mounts.pluginsRoot}:${PLUGINS_CONTAINER_PATH}:ro`,
    '-v',
    `${mounts.snapshot}:${BOOTSTRAP_CONTAINER_PATH}:ro`,
    '-v',
    `${mounts.empty}:${BOOTSTRAP_LIVE_CONTAINER_PATH}:ro`,
    '-v',
    `${mounts.runnerSource}:${RUNNER_SOURCE_CONTAINER_PATH}:ro`,
    // The image's own Claude guard would answer first: this validates the plugin's, which guards the runner's session.
    '-v',
    `${mounts.empty}:/etc/claude-code:ro`,
    '--entrypoint',
    'timeout',
    image,
    '-s',
    'KILL',
    String(PROBE_TIMEOUT_SECONDS),
    'bash',
    '-c',
    VALIDATION,
    'validate',
    BUNDLE_CHECK,
    CLAUDE_CHECK,
  ];
  const result = await run(CONTAINER_RUNTIME_BIN, args, (PROBE_TIMEOUT_SECONDS + 30) * 1000);
  const { err } = result;
  if (err?.code === 'ENOENT') return { ok: false, unavailable: true, reason: 'no container runtime on the host PATH' };
  if (err?.code === RUNTIME_COULD_NOT_START) {
    return { ok: false, unavailable: true, reason: failureReason(result.stderr || err.message) };
  }
  if (err) {
    await killContainerHard(name).catch(() => undefined);
    if (err.killed || err.signal === 'SIGKILL' || err.code === KILLED) {
      const reason = result.stderr.trim()
        ? failureReason(result.stderr)
        : `the validation was killed before it finished (it has ${PROBE_TIMEOUT_SECONDS}s)`;
      return { ok: false, unavailable: true, reason };
    }
    return { ok: false, unavailable: false, reason: failureReason(result.stderr || result.stdout || err.message) };
  }
  if (result.stdout.trim().split('\n').at(-1) !== PROBE_PASSED) {
    return { ok: false, unavailable: false, reason: 'the validation exited before it finished its checks' };
  }
  return { ok: true };
}
