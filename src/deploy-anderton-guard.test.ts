/**
 * Single-deployer mode, run through the real script up to its first refusal.
 *
 * Every fixture leaves a tracked file dirty, so a first-leg deploy the guard lets through stops at the preflight
 * refusal after it, and a post-pull one stops because no rollback snapshot exists; reaching either is what proves the
 * guard allowed it, and nothing past it runs.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'child_process';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REFUSAL = 'deploy.sh: only the repository Anderton deploys; send it DEPLOY: <what and why>';
const SESSION = '11111111-2222-4333-8444-555555555555';

let dir: string;
let repo: string;
let bin: string;
let claims: string;
let stranger: ChildProcess | null = null;

interface Claim {
  root: string;
  scope?: string | null;
  pid?: number;
  provider?: string;
  sessionId?: string;
  codexHome?: string;
}

function writeClaim(name: string, claim: Claim): void {
  fs.writeFileSync(path.join(claims, `${name}.json`), JSON.stringify({ ...claim, claimedAt: '2031-03-09T09:30:00Z' }));
}

function writeRepositoryCodexClaim(overrides: Partial<Claim> = {}): void {
  const codexHome = path.join(dir, '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  const key = execFileSync('git', ['hash-object', '--stdin'], { cwd: repo, input: repo, encoding: 'utf-8' }).trim();
  writeClaim(key, { root: repo, scope: null, provider: 'codex', sessionId: SESSION, codexHome, ...overrides });
}

/** A live process that is not an ancestor of the deploy: a sibling of the shell the test spawns. */
function strangerPid(): number {
  stranger = spawn('sleep', ['60'], { stdio: 'ignore' });
  return stranger.pid as number;
}

/** The checkout's own tsx, so the script's notify-owner call lands here and records what it would have sent. */
function fakeNotifier(exitCode = 0): string {
  const record = path.join(dir, 'notify.txt');
  const tsx = path.join(repo, 'node_modules', '.bin', 'tsx');
  fs.mkdirSync(path.dirname(tsx), { recursive: true });
  fs.writeFileSync(tsx, `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\nexit ${exitCode}\n`, { mode: 0o755 });
  return record;
}

/** What `systemctl show -p MainPID --value nanoclaw-v2` answers; any other systemctl call fails. */
function fakeHostPid(pid: number): void {
  fs.writeFileSync(
    path.join(bin, 'systemctl'),
    `#!/bin/sh\n[ "$*" = "show -p MainPID --value nanoclaw-v2" ] || exit 1\necho ${pid}\n`,
    { mode: 0o755 },
  );
}

function deploy(extra: Record<string, string> = {}, script = path.join(projectRoot, 'scripts', 'deploy.sh')) {
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: dir, NANOCLAW_DEPLOY_ROOT: repo, ...extra };
  const result = spawnSync('bash', [script], {
    cwd: repo,
    encoding: 'utf-8',
    env,
  });
  return { stderr: result.stderr, exitCode: result.status };
}

/**
 * deploy.sh run by a child of a process named agy, which first records its own claim with that scope the way
 * agent-anderton's claim.sh does: under the scope's key, with its session id derived from its pid and start time.
 */
function deployUnderAgy(scope: string | null): ReturnType<typeof deploy> {
  const key = execFileSync('git', ['hash-object', '--stdin'], {
    cwd: repo,
    input: scope === null ? repo : `${repo}\nscope=${scope}`,
    encoding: 'utf-8',
  }).trim();
  const agy = path.join(dir, 'agy-bin', 'agy');
  fs.mkdirSync(path.dirname(agy), { recursive: true });
  fs.writeFileSync(
    agy,
    `#!/bin/bash
stat=$(cat /proc/$$/stat)
start=$(printf '%s\\n' "\${stat##*) }" | awk '{ print $20 }')
jq -n --arg root ${JSON.stringify(repo)} --arg scope ${JSON.stringify(scope ?? '')} --arg pid "$$" --arg start "$start" \\
  --arg sid "agy-$$-$(printf '%s' "$start" | sha256sum | cut -c1-12)" \\
  '{root: $root, scope: (if $scope == "" then null else $scope end), provider: "agy", sessionId: $sid,
    agyPid: ($pid | tonumber), agyStart: $start, dir: $root}' > ${JSON.stringify(path.join(claims, `${key}.json`))}
"$@"
`,
    { mode: 0o755 },
  );
  const launcher = path.join(dir, 'agy-launch.sh');
  fs.writeFileSync(
    launcher,
    `exec ${JSON.stringify(agy)} bash ${JSON.stringify(path.join(projectRoot, 'scripts', 'deploy.sh'))}\n`,
  );
  return deploy({}, launcher);
}

const statusFile = () => path.join(repo, 'logs', 'deploy-status.json');
const deployLog = () => fs.readFileSync(path.join(repo, 'logs', 'deploy.log'), 'utf-8');

function expectAllowed(result: ReturnType<typeof deploy>): void {
  expect(result.stderr).not.toContain(REFUSAL);
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(fs.readFileSync(statusFile(), 'utf-8')).error).toContain('tracked source changes present');
}

function expectRefused(result: ReturnType<typeof deploy>): void {
  expect(result.exitCode).toBe(4);
  expect(result.stderr.trim()).toBe(REFUSAL);
  expect(fs.existsSync(statusFile())).toBe(false);
  expect(fs.existsSync(path.join(repo, 'logs', 'deploy.lock'))).toBe(false);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-deploy-anderton-'));
  repo = path.join(dir, 'checkout');
  bin = path.join(dir, 'bin');
  claims = path.join(dir, '.claude', 'anderton');
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.mkdirSync(bin);
  fs.mkdirSync(claims, { recursive: true });
  fs.copyFileSync(
    path.join(projectRoot, 'scripts', 'write-deploy-json.mjs'),
    path.join(repo, 'scripts', 'write-deploy-json.mjs'),
  );
  fs.writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fakeHostPid(0);
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, env: { PATH: process.env.PATH, HOME: dir }, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one\n');
  git('add', 'tracked.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'seed');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'two\n');
});

afterEach(() => {
  stranger?.kill('SIGKILL');
  stranger = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('deploy.sh single-deployer guard', () => {
  it('lets the repository Anderton deploy when its claimed pid is an ancestor', () => {
    writeClaim('repo', { root: repo, scope: null, pid: process.pid });
    expectAllowed(deploy());
  });

  it('lets the repository Anderton deploy by session id when its pid is not an ancestor', () => {
    writeClaim('repo', { root: repo, scope: null, pid: strangerPid(), sessionId: SESSION });
    expectAllowed(deploy({ CLAUDE_CODE_SESSION_ID: SESSION }));
  });

  it('lets the Codex repository Anderton deploy by thread id without a claimed pid', () => {
    writeRepositoryCodexClaim();
    expectAllowed(deploy({ CODEX_THREAD_ID: SESSION }));
  });

  it('recognizes the Codex thread after the post-pull handoff', () => {
    writeRepositoryCodexClaim();
    const result = deploy({ CODEX_THREAD_ID: SESSION, NANOCLAW_DEPLOY_POST_PULL: '1' });
    expect(result.stderr).not.toContain(REFUSAL);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(fs.readFileSync(statusFile(), 'utf-8')).error).toContain('missing a valid rollback commit');
  });

  it('uses the fixed claim directory and physical Codex home even with CLAUDE_CONFIG_DIR set', () => {
    writeRepositoryCodexClaim();
    const configDir = path.join(dir, 'custom-claude');
    fs.mkdirSync(configDir);
    const linkedHome = path.join(dir, 'linked-codex');
    fs.symlinkSync(path.join(dir, '.codex'), linkedHome);
    expectAllowed(deploy({ CLAUDE_CONFIG_DIR: configDir, CODEX_HOME: linkedHome, CODEX_THREAD_ID: SESSION }));
  });

  it('refuses a former Codex holder whose saved claim is only in CLAUDE_CONFIG_DIR', () => {
    writeRepositoryCodexClaim();
    const configDir = path.join(dir, 'saved-claude');
    fs.mkdirSync(configDir);
    fs.renameSync(claims, path.join(configDir, 'anderton'));
    fs.mkdirSync(claims);
    writeRepositoryCodexClaim({ sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' });
    expectRefused(deploy({ CLAUDE_CONFIG_DIR: configDir, CODEX_THREAD_ID: SESSION }));
  });

  it('refuses a copy of a Codex claim under a different filename in the fixed registry', () => {
    writeRepositoryCodexClaim();
    const [claim] = fs.readdirSync(claims);
    fs.renameSync(path.join(claims, claim), path.join(claims, 'saved.json'));
    expectRefused(deploy({ CODEX_THREAD_ID: SESSION }));
  });

  it.each<[string, Partial<Claim>]>([
    ['another thread', { sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }],
    ['another provider', { provider: 'claude' }],
    ['another checkout', { root: '/fixture/other-checkout' }],
    ['a project scope', { scope: 'fixture-project' }],
    ['a missing scope', { scope: undefined }],
    ['another Codex home', { codexHome: '/fixture/other-codex-home' }],
  ])('refuses Codex thread matching for a claim with %s', (_label, overrides) => {
    writeRepositoryCodexClaim(overrides);
    expectRefused(deploy({ CODEX_THREAD_ID: SESSION }));
  });

  it("refuses a project Codex Anderton's claim under the file name claim.sh gives that scope", () => {
    const codexHome = path.join(dir, '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const scope = 'fixture-project';
    const key = execFileSync('git', ['hash-object', '--stdin'], {
      cwd: repo,
      input: `${repo}\nscope=${scope}`,
      encoding: 'utf-8',
    }).trim();
    writeClaim(key, { root: repo, scope, provider: 'codex', sessionId: SESSION, codexHome });
    expectRefused(deploy({ CODEX_THREAD_ID: SESSION }));
  });

  it('lets the repository agy Anderton deploy, by the id of the agy process it runs under', () => {
    expectAllowed(deployUnderAgy(null));
  });

  it("refuses a project agy Anderton's claim from its own agy process", () => {
    expectRefused(deployUnderAgy('fixture-project'));
  });

  it('refuses to use the Codex thread id on a Claude invocation', () => {
    writeRepositoryCodexClaim();
    expectRefused(deploy({ CODEX_THREAD_ID: SESSION, CLAUDE_CODE_SESSION_ID: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }));
  });

  it.each(['checkout-link', 'checkout\\link\twith tab'])(
    'matches the claimed root through a symlink named %j',
    (name) => {
      const link = path.join(dir, name);
      fs.symlinkSync(repo, link);
      writeClaim('repo', { root: link, scope: null, pid: process.pid });
      expectAllowed(deploy());
    },
  );

  it.each<[string, () => void, Record<string, string>]>([
    ['no claim at all', () => {}, {}],
    [
      'a scoped Anderton whose pid is an ancestor',
      () => writeClaim('wg', { root: repo, scope: 'workgroup:fixture-team', pid: process.pid }),
      {},
    ],
    [
      "a project Anderton's claim from its own session",
      () => writeClaim('project', { root: repo, scope: 'fixture-project', pid: process.pid, sessionId: SESSION }),
      { CLAUDE_CODE_SESSION_ID: SESSION },
    ],
    [
      'the repository claim of another checkout',
      () => writeClaim('other', { root: path.join(dir, 'elsewhere'), scope: null, pid: process.pid }),
      {},
    ],
    [
      'a repository claim held by a process that is not an ancestor',
      () => writeClaim('repo', { root: repo, scope: null, pid: strangerPid(), sessionId: SESSION }),
      { CLAUDE_CODE_SESSION_ID: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
    ],
    [
      "a worker's own session, under the repository Anderton whose claimed pid is its ancestor",
      () => writeClaim('repo', { root: repo, scope: null, pid: process.pid, sessionId: SESSION }),
      { CLAUDE_CODE_SESSION_ID: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
    ],
    [
      'a claim with no session id, from a session that has none either',
      () => writeClaim('repo', { root: repo, scope: null, pid: strangerPid() }),
      { CLAUDE_CODE_SESSION_ID: '' },
    ],
    [
      'a claim with no pid whose session id is an ancestor pid',
      () =>
        fs.writeFileSync(
          path.join(claims, 'repo.json'),
          JSON.stringify({ root: repo, scope: null, pid: null, sessionId: String(process.pid) }),
        ),
      {},
    ],
    [
      'a claim with a non-numeric pid, even from its own session',
      () =>
        fs.writeFileSync(
          path.join(claims, 'repo.json'),
          JSON.stringify({ root: repo, scope: null, pid: 'fixture', sessionId: SESSION }),
        ),
      { CLAUDE_CODE_SESSION_ID: SESSION },
    ],
    [
      'a session id that matches only once its trailing newline is dropped',
      () => writeClaim('repo', { root: repo, scope: null, pid: strangerPid(), sessionId: `${SESSION}\n` }),
      { CLAUDE_CODE_SESSION_ID: SESSION },
    ],
    [
      'a root that matches only once its trailing newline is dropped',
      () => writeClaim('repo', { root: `${repo}\n`, scope: null, pid: process.pid }),
      {},
    ],
    ['a hand-set post-pull handoff with no claim', () => {}, { NANOCLAW_DEPLOY_POST_PULL: '1' }],
    ['an unreadable claim', () => fs.writeFileSync(path.join(claims, 'repo.json'), '{"root":'), {}],
    ['an override value other than operator', () => {}, { ANDERTON_DEPLOY_OVERRIDE: 'yes' }],
  ])('refuses, before any step, for %s', (_name, arrange, env) => {
    arrange();
    expectRefused(deploy(env));
  });

  it('lets a descendant of the host service deploy, logged as via host and with no owner alert', () => {
    const record = fakeNotifier();
    fakeHostPid(process.pid);
    expectAllowed(deploy());
    expect(deployLog()).toMatch(
      new RegExp(`Deploy authorised via host \\(nanoclaw-v2 MainPID ${process.pid} is an ancestor\\)`),
    );
    expect(fs.existsSync(record)).toBe(false);
  });

  it('refuses when the host service is running but is not an ancestor', () => {
    fakeHostPid(strangerPid());
    expectRefused(deploy());
  });

  it('lets the operator deploy by hand under the override, logs it and alerts the owner who and what', () => {
    const record = fakeNotifier();
    fs.mkdirSync(path.join(dir, '.claude', 'sessions'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.claude', 'sessions', `${process.pid}.json`),
      JSON.stringify({ pid: process.pid, sessionId: SESSION, name: 'fixture-session' }),
    );
    const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf-8' }).trim();
    expectAllowed(deploy({ ANDERTON_DEPLOY_OVERRIDE: 'operator' }));
    const [script, titleFlag, title, bodyFlag, ...body] = fs.readFileSync(record, 'utf-8').trimEnd().split('\n');
    expect([script, titleFlag, title, bodyFlag]).toEqual([
      'scripts/notify-owner.ts',
      '--title',
      'Deploy guard overridden',
      '--body',
    ]);
    const text = body.join('\n');
    expect(text).toContain(`checkout: ${repo} at ${commit}`);
    expect(text).toContain(`session: fixture-session (session ${SESSION}, pid ${process.pid})`);
    expect(text).toMatch(new RegExp(`caller chain: .*\\b${process.pid} `));
    expect(text).toMatch(/^when: \d{4}-\d\d-\d\dT/m);
    expect(deployLog()).toContain('Deploy guard overridden');
    expect(deployLog()).toContain(text);
    expect(deployLog()).toContain('Override reported through notify-owner');
  });

  it('still deploys under the override when the owner alert fails, and says so', () => {
    fakeNotifier(1);
    const result = deploy({ ANDERTON_DEPLOY_OVERRIDE: 'operator' });
    expectAllowed(result);
    expect(result.stderr).toContain('could not alert the owner about this override');
    expect(deployLog()).toContain('Override NOT reported: notify-owner failed');
  });

  it('reports a hand-set post-pull handoff under the override, since no deploy started it', () => {
    const record = fakeNotifier();
    deploy({ ANDERTON_DEPLOY_OVERRIDE: 'operator', NANOCLAW_DEPLOY_POST_PULL: '1' });
    expect(fs.readFileSync(record, 'utf-8')).toContain('Deploy guard overridden');
  });

  it('checks the post-pull handoff again, and passes the Anderton through it', () => {
    writeClaim('repo', { root: repo, scope: null, pid: process.pid });
    const result = deploy({ NANOCLAW_DEPLOY_POST_PULL: '1' });
    expect(result.stderr).not.toContain(REFUSAL);
    expect(JSON.parse(fs.readFileSync(statusFile(), 'utf-8')).error).toContain('missing a valid rollback commit');
  });
});
