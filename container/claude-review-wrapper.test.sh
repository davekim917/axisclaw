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
if [ -d "$BOOTSTRAP" ]; then guard -v "$BOOTSTRAP:/workspace/plugins/bootstrap:ro"; fi
