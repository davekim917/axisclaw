#!/bin/bash
# Offline image integration check. Pass a candidate image built with the wrapper.
# No production state or credentials are mounted; inference uses a fake CLI.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
IMAGE=${1:?usage: claude-review-wrapper.test.sh candidate-image}
BOOTSTRAP=$HOME/plugins/bootstrap # as this host's agents get it; an install without it has only the first guard check
# Each container is bounded and ends itself: a headless run that started itself would otherwise take the host.
bounded=(--rm --network none --memory 2g --memory-swap 2g --pids-limit 256 --entrypoint timeout)
docker run "${bounded[@]}" --name "claude-launcher-test-$$" -i \
  -v "$ROOT/container/agent-runner/src:/app/src:ro" "$IMAGE" -k 5 60 bun - <<'TEST'
import fs from 'node:fs';
import { startClaudeReviewService } from '/app/src/cli/claude-review-service.ts';
const versions = [];
for (const bin of ['/pnpm/claude', '/usr/local/bin/claude', '/pnpm/claude-real']) {
  const child = Bun.spawn([bin, '--version'], { stdout: 'pipe', stderr: 'pipe' });
  versions.push(await new Response(child.stdout).text());
  if (await child.exited !== 0) throw new Error('version passthrough failed');
}
if (new Set(versions).size !== 1) throw new Error('original CLI differs from wrapper');
const fake = '/tmp/claude-review-fake';
fs.writeFileSync(fake, `#!${process.execPath}
const input=await Bun.stdin.text();
if(input!=='review smoke 日本語\\n') process.exit(9);
const failed=process.env.CLAUDE_CODE_OAUTH_TOKEN!=='fake-healthy';
console.log(JSON.stringify({type:'result',is_error:failed,result:failed?"You've hit your session limit · resets 2:40pm (America/New_York)":'review completed',usage:{input_tokens:0,output_tokens:0,cache_creation_input_tokens:0,cache_read_input_tokens:0},modelUsage:{}}));
process.exit(failed?1:0);
`, { mode: 0o700 });
const service = await startClaudeReviewService({executable:fake,getEnv:()=>({PATH:process.env.PATH,CLAUDE_CODE_OAUTH_TOKEN:'fake-limited',CLAUDE_CODE_OAUTH_TOKEN_2:'fake-healthy'})});
try {
  const child = Bun.spawn(['/bin/bash','-lc','claude -p --model claude-fable-5-1 --effort high --safe-mode --no-session-persistence --permission-mode plan --tools "" --strict-mcp-config --output-format json'], {
    env:{PATH:process.env.PATH,HOME:'/home/node',NANOCLAW_CLAUDE_REVIEW_SOCKET:service.socketPath},
    stdin:new Blob(['review smoke 日本語\n']), stdout:'pipe', stderr:'pipe',
  });
  const [out,err,code] = await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
  if(code!==0 || JSON.parse(out).result!=='review completed' || !err.includes('CLAUDE_CODE_OAUTH_TOKEN_2') || err.includes('fake-')) throw new Error('sanitized-client rotation failed');
  console.log('PASS: pinned CLI passthrough and login-shell review rotation with a sanitized client');
} finally { await service.stop(); }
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
