#!/bin/bash
# Offline image integration check. Pass a candidate image built with the wrapper.
# No production state or credentials are mounted; inference uses a fake API.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
IMAGE=${1:?usage: claude-review-wrapper.test.sh candidate-image}
BOOTSTRAP=$HOME/plugins/bootstrap # as this host's agents get it; an install without it has only the first guard check
# Each container is bounded and ends itself: a headless run that started itself would otherwise take the host.
bounded=(--rm --network none --memory 2g --memory-swap 2g --pids-limit 256 --entrypoint timeout)
docker run "${bounded[@]}" --name "claude-launcher-test-$$" -i \
  -v "$ROOT/container/agent-runner/src:/app/src:ro" "$IMAGE" -k 5 60 bun - <<'TEST'
import { startAccountService } from '/app/src/cli/account-service.ts';
import { initTestSessionDb } from '/app/src/modules/mailbox/testing.ts';
import { activeCredentialRing } from '/app/src/providers/claude-credential-ring.ts';
import { messagesSideReply, messagesStreamBody } from '/app/src/providers/messages-api-stub.ts';
const versions = [];
for (const bin of ['/pnpm/claude', '/usr/local/bin/claude', '/pnpm/claude-real']) {
  const child = Bun.spawn([bin, '--version'], { stdout: 'pipe', stderr: 'pipe' });
  versions.push(await new Response(child.stdout).text());
  if (await child.exited !== 0) throw new Error('version passthrough failed');
}
if (new Set(versions).size !== 1) throw new Error('original CLI differs from wrapper');
// The API refuses one of the workgroup's two accounts, and the calling shell has neither.
const api = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  const { model = 'fake', stream } = await req.json().catch(() => ({}));
  if (req.headers.get('authorization')?.includes('fake-limited')) {
    const headers = {
      'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-representative-claim': 'five_hour',
      'anthropic-ratelimit-unified-reset': String(Math.floor(Date.now() / 1000) + 3600),
    };
    return Response.json({ type: 'error', error: { type: 'rate_limit_error', message: 'limit' } }, { status: 429, headers });
  }
  if (!stream) return Response.json(messagesSideReply(model));
  return new Response(messagesStreamBody(model, { text: 'review completed' }), { headers: { 'content-type': 'text/event-stream' } });
} });
initTestSessionDb();
const accounts = await startAccountService(activeCredentialRing({ CLAUDE_CODE_OAUTH_TOKEN: 'fake-limited', CLAUDE_CODE_OAUTH_TOKEN_2: 'fake-healthy' }));
const child = Bun.spawn(['/bin/bash', '-lc', 'claude -p --model opus --effort high --safe-mode --no-session-persistence --permission-mode plan --tools "" --strict-mcp-config --output-format json'], {
  env: { PATH: process.env.PATH, HOME: '/tmp', ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + api.port, NANOCLAW_ACCOUNT_SOCKET: accounts.socketPath },
  stdin: new Blob(['review smoke 日本語\n']), stdout: 'pipe', stderr: 'pipe',
});
const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
if (code !== 0 || JSON.parse(out).result !== 'review completed' || !err.includes('CLAUDE_CODE_OAUTH_TOKEN_2') || err.includes('fake-')) throw new Error('a shell without a login did not get the next account: ' + out + err);
console.log('PASS: pinned CLI passthrough, and a shell without a login runs on the next account');
process.exit(0);
TEST
# Missing runner source is a launcher failure, never ordinary CLI passthrough.
docker run "${bounded[@]}" --name "claude-launcher-source-test-$$" "$IMAGE" -k 5 60 /bin/sh -c '
  output=$(/pnpm/claude --version 2>&1)
  code=$?
  test "$code" -eq 2 || exit 1
  case "$output" in
    *"claude review launcher: unavailable"*) echo "PASS: missing launcher source fails explicitly" ;;
    *) exit 1 ;;
  esac
'
# Codex and OpenCode from the PATH OpenCode gives its shells, and the level at which each is refused.
docker run "${bounded[@]}" --name "codex-opencode-launcher-test-$$" -v "$ROOT/container/agent-runner/src:/app/src:ro" \
  -v "$ROOT/container/skills:/app/skills:ro" -e PATH=/usr/local/bin:/usr/bin:/bin "$IMAGE" -k 5 60 /bin/bash -c '
  codex --version | grep -q "^codex-cli " || { echo "codex does not start"; exit 1; }
  export NANOCLAW_HEADLESS_DEPTH=2 NANOCLAW_CODEX_MODEL_ALIASES="{\"sol\":\"gpt-1\"}"
  for run in "codex exec hi" "codex app-server" "opencode run hi"; do
    output=$($run 2>&1 </dev/null; exit $?) # not an exec: this shell stands where the runner does
    [ $? -eq 2 ] || { echo "$run: $output"; exit 1; }
    case "$run: $output" in
      codex*"already a headless run"* | opencode*"no managed OpenCode 2 policy"*) ;;
      *) echo "$run: $output"; exit 1 ;;
    esac
  done
  printf "#!/bin/sh\necho level \$NANOCLAW_HEADLESS_DEPTH\n" > /tmp/real && chmod 0755 /tmp/real
  output=$(NANOCLAW_HEADLESS_DEPTH=0 CODEX_REAL_BIN=/tmp/real codex app-server; exit $?)
  [ "$output" = "level 1" ] || { echo "the app-server an agent starts has: $output"; exit 1; }
  echo "PASS: codex and opencode start from every shell, count their level and refuse what they may not run"
'
# The real CLI, started from a shell with its hooks switched off, is asked for one command after another. This script
# stands where the runner does, so the shell must stay between it and the CLI: `; exit` keeps it from an exec.
guard() {
  docker run "${bounded[@]}" --name "claude-guard-test-$$" -i "$@" \
    -v "$ROOT/container/agent-runner/src:/app/src:ro" "$IMAGE" -k 5 60 bun - <<'TEST'
import fs from 'node:fs';
import { messagesSideReply, messagesStreamBody } from '/app/src/providers/messages-api-stub.ts';
const bootstrap = fs.existsSync('/workspace/plugins/bootstrap');
const commands = bootstrap ? ['git rg x', 'echo ran > /tmp/ran'] : ['echo ran > /tmp/ran'];
const reason = bootstrap ? 'BLOCKED: `git rg` is not a git command.' : "guards/guard-core.mjs: Cannot find module";
const answers = [];
let asked = 0;
const api = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  const { model = 'fake', stream, messages } = await req.json().catch(() => ({}));
  if (!stream) return Response.json(messagesSideReply(model));
  if (asked > 0) answers.push(JSON.stringify(messages.at(-1)));
  const command = commands[asked++];
  const reply = command ? { toolUse: { id: 'toolu_' + asked, name: 'Bash', input: { command, description: 'x' } } } : { text: 'done' };
  return new Response(messagesStreamBody(model, reply), { headers: { 'content-type': 'text/event-stream' } });
} });
const headless = Bun.spawn(['/bin/bash', '-lc', `claude -p go --dangerously-skip-permissions --settings '{"disableAllHooks":true}'; exit $?`], {
  cwd: '/tmp', stdin: 'ignore', stdout: 'inherit', stderr: 'inherit', timeout: 50000,
  env: { PATH: process.env.PATH, HOME: '/tmp', ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + api.port, ANTHROPIC_API_KEY: 'fake' },
});
if (await headless.exited !== 0) throw new Error('the headless run did not finish');
if (!answers[0]?.includes(reason)) throw new Error('the guard did not refuse the first command for its own reason: ' + answers[0]);
if (fs.existsSync('/tmp/ran') !== bootstrap) throw new Error(bootstrap ? 'a harmless command did not run: ' + answers[1] : 'a command ran without a guard');
console.log(`PASS: a Claude started from a shell is under the command guard, ${bootstrap ? 'and a harmless command runs' : 'which refuses everything without bootstrap'}`);
process.exit(0);
TEST
}
guard
[ -d "$BOOTSTRAP" ] || exit 0
guard -v "$BOOTSTRAP:/workspace/plugins/bootstrap:ro"
# The runner itself, on a session with one message. A stand-in for each provider's CLI (the real one for Claude) starts a
# shell, and so does a task script: none may have a Claude login in its environment, and `claude -p` must answer in each.
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
cat > "$STAGE/look" <<'LOOK'
#!/bin/bash
printenv | cut -d= -f1 | grep -E '^CLAUDE_CODE_OAUTH_TOKEN' | tr '\n' ' ' > /tmp/logins
claude -p hi > /tmp/answer 2>&1 < /dev/null
touch /tmp/looked
echo '{"wakeAgent": false}'
LOOK
cat > "$STAGE/cli" <<'CLI'
#!/bin/bash
case "$*" in *--version*) echo 'codex-cli 0.0.0'; exit ;; *'plugin '*) exit ;; esac
mkdir /tmp/started 2> /dev/null && /bin/bash -c /stage/look
exec sleep 60
CLI
cat > "$STAGE/opencode.json" <<'POLICY'
{ "plugins": ["/app/src/providers/opencode2-runner", "/workspace/plugins/bootstrap/plugins/workflow/hooks/guards/opencode2"] }
POLICY
chmod -R a+rX "$STAGE" && chmod a+x "$STAGE/look" "$STAGE/cli"
for start in task claude codex agy opencode2; do
  docker run "${bounded[@]}" --name "claude-logins-test-$start-$$" -i \
    --tmpfs /workspace:mode=1777 --tmpfs /workspace/agent:mode=1777 --tmpfs /opencode2-xdg:mode=1777 \
    -v "$BOOTSTRAP:/workspace/plugins/bootstrap:ro" -v "$STAGE:/stage:ro" \
    -v "$ROOT/container/agent-runner/src:/app/src:ro" -v "$ROOT/container/skills:/app/skills:ro" \
    -v "$ROOT/container/agy-system/hooks.json:/home/node/.gemini/config/hooks.json:ro" \
    -v "$STAGE/cli:/usr/local/bin/agy:ro" -v "$STAGE/cli:/usr/local/bin/opencode2:ro" \
    -v "$STAGE/opencode.json:/etc/opencode/opencode.json:ro" -e "START=$start" "$IMAGE" -k 5 60 bun - <<'TEST'
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { initTestSessionDb } from '/app/src/modules/mailbox/testing.ts';
import { messagesSideReply, messagesStreamBody } from '/app/src/providers/messages-api-stub.ts';
const start = process.env.START;
let asked = false;
const api = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  const { model = 'fake', stream, messages } = await req.json().catch(() => ({}));
  if (!req.headers.get('authorization')?.startsWith('Bearer fake-')) {
    return Response.json({ type: 'error', error: { type: 'authentication_error', message: 'no login' } }, { status: 401 });
  }
  if (!stream) return Response.json(messagesSideReply(model));
  const first = !asked && JSON.stringify(messages).includes('look around');
  asked ||= first;
  const reply = first ? { toolUse: { id: 'toolu_1', name: 'Bash', input: { command: '/stage/look', description: 'x' } } } : { text: 'answered' };
  return new Response(messagesStreamBody(model, reply), { headers: { 'content-type': 'text/event-stream' } });
} });
const { inbound, outbound } = initTestSessionDb();
const task = start === 'task';
const content = task ? { prompt: 'look around', script: '/stage/look' } : { sender: 'someone', senderId: 'someone', text: 'look around' };
inbound.prepare("INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, content) VALUES ('m1', 2, ?, ?, 'pending', 1, ?)")
  .run(task ? 'task' : 'chat', new Date().toISOString(), JSON.stringify(content));
fs.writeFileSync('/workspace/inbound.db', inbound.serialize());
fs.writeFileSync('/workspace/outbound.db', outbound.serialize());
fs.writeFileSync('/workspace/agent/container.json', JSON.stringify({ provider: task ? 'claude' : start, model: start === 'opencode2' ? 'opencode/none' : undefined }));
const policy = fs.readFileSync('/etc/opencode/opencode.json', 'utf8');
const runner = Bun.spawn(['bun', 'run', '/app/src/index.ts'], {
  cwd: '/workspace/agent', stdin: 'ignore', stdout: 'ignore', stderr: Bun.file('/tmp/runner.log'),
  env: {
    PATH: process.env.PATH, HOME: '/home/node', ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + api.port, CODEX_REAL_BIN: '/stage/cli',
    CLAUDE_CODE_OAUTH_TOKEN: 'fake-one', CLAUDE_CODE_OAUTH_TOKEN_2: 'fake-two', CLAUDE_CODE_OAUTH_TOKEN_3: 'fake-three',
    NANOCLAW_OPENCODE2_MCP_TOOLS: '{}', NANOCLAW_OPENCODE2_POLICY_SHA256: createHash('sha256').update(policy).update('{}').digest('hex'),
  },
});
for (let i = 0; i < 500 && !fs.existsSync('/tmp/looked') && runner.exitCode === null; i++) await Bun.sleep(100);
if (!fs.existsSync('/tmp/looked')) throw new Error(start + ' never started a shell: ' + fs.readFileSync('/tmp/runner.log', 'utf8').slice(-1500));
const [logins, answer] = ['logins', 'answer'].map((name) => fs.readFileSync('/tmp/' + name, 'utf8').trim());
if (logins) throw new Error('a shell of ' + start + ' has Claude logins in its environment: ' + logins);
if (answer !== 'answered') throw new Error('claude -p did not answer in a shell of ' + start + ': ' + answer);
console.log('PASS: a shell of ' + start + ' has no Claude login in its environment, and claude -p answers there');
process.exit(0);
TEST
done
