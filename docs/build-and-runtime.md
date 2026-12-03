# Build & Runtime

NanoClaw runs a split stack: the host is Node + pnpm, the agent container is Bun. They communicate exclusively through two SQLite files per session — there are no shared modules between them, which is what lets them use different runtimes cleanly.

## Why the split

- **Host stays on Node** because Baileys (WhatsApp) depends on `libsignal-node` native bindings and a long-tested WebSocket/HTTP stack. Bun's Node-API compat has improved, but this isn't where we want risk.
- **Container runs Bun** because `bun:sqlite` is built-in (no native compile of `better-sqlite3` per image rebuild), source runs directly (no tsc build step at image build or session wake), and `bun install` is ~5-10× faster than `npm install`.

Host and container each have their own package tree:

```
/                             pnpm + Node 22
  pnpm-lock.yaml              host deps (channels, Chat SDK, Baileys, better-sqlite3, etc.)
  pnpm-workspace.yaml         allowBuilds + latest-stable policy

/container/agent-runner/      Bun 1.3+
  bun.lock                    agent-runner runtime deps (Claude Agent SDK, MCP SDK, zod, etc.)
  package.json                @types/bun, typescript devDeps for type-checking
```

The container image also has pnpm + Node inside for global CLIs (`@anthropic-ai/claude-code`, `agent-browser`, `vercel`). Those are Node binaries the agent invokes at runtime, not library deps. Keeping them on pnpm preserves the supply-chain policy for CLI versions.

## Lockfiles

| Tree         | Lockfile                          | Manager                  | Regenerate after dep change                |
| ------------ | --------------------------------- | ------------------------ | ------------------------------------------ |
| Host         | `pnpm-lock.yaml`                  | package.json-pinned pnpm | `pnpm install`                             |
| Agent-runner | `container/agent-runner/bun.lock` | Bun 1.3+                 | `cd container/agent-runner && bun install` |

All are committed. CI and the Dockerfile run frozen/hash-locked install variants — any dependency drift fails the build.

## Supply chain

- **Host + global CLIs** (pnpm): latest stable releases, including majors, with committed manifests/lockfiles and the unchanged `allowBuilds` map. `minimumReleaseAge: 0` makes the no-delay policy explicit across pnpm 10 and 11. See `pnpm-workspace.yaml`, `docs/SECURITY.md`, and `docs/dependency-updates.md`.
- **Agent-runner** (Bun): the same latest-stable policy, exact manifest declarations, and committed `bun.lock`. High-impact SDK majors still require review and the full container test lane.

## Image build surface

`container/Dockerfile` uses a pinned helper stage for MCP Toolbox, then a `node:22-slim` runtime stage:

- **Pinned ARGs** — Bun, pnpm, helper tools, and global Node CLI versions are explicit Dockerfile build arguments. Bump deliberately in PRs. `INSTALL_CJK_FONTS` is the only feature-style build argument.
- **CJK fonts** — `ARG INSTALL_CJK_FONTS=false`. `container/build.sh` reads `INSTALL_CJK_FONTS` from `.env` and passes it through. Default build saves ~200MB; opt in when the user works with Chinese/Japanese/Korean content.
- **BuildKit cache mounts** — `/var/cache/apt`, `/var/lib/apt`, `/root/.bun/install/cache`, `/root/.cache/pnpm`. Rebuilds where `package.json`/`bun.lock` haven't changed are fast. Requires BuildKit (default on Docker 23+, Apple Container-compat).
- **`tini` as init** — reaps Chromium zombies, forwards signals so in-flight `outbound.db` writes finalize on SIGTERM.
- **`entrypoint.sh`** (extracted) — `exec bun run /app/src/index.ts` under tini. Readable and diffable.
- **No compiled `/app/dist`** — Bun runs TS directly. The host also mounts source over `/app/src` at session start. Since PR 0 of the mailbox seam (`src/agent-runner-source.ts`), that mount is a snapshot of `container/agent-runner/src` taken once at host boot, not the live checkout — a runner-source edit takes effect at the next host restart, not the next spawn. `NANOCLAW_AGENT_RUNNER_SRC_LIVE=1` mounts the checkout directly for local dev.

## Build versus activation

`./container/build.sh` produces and exercises a candidate image only. It does
not restart `nanoclaw-v2.service`, replace an active container, or make the
candidate live. Rollout is a separate decision that must check in-flight turns
before activation.

Both `src/config.ts` and `scripts/deploy.sh` resolve `CONTAINER_IMAGE` and
`CONTAINER_IMAGE_BASE` only from `.env` or the install default — ignoring
inherited process env and systemd unit settings. `scripts/deploy.sh` fails
closed before touching Docker if any systemd unit source (`Environment=`,
`PassEnvironment=`, `UnsetEnvironment=`, or `EnvironmentFile=`) mentions either.

## Session wake (two paths)

1. **Base image ENTRYPOINT** — used for stdin-piped test invocations like the sample in `container/build.sh`: `tini --> entrypoint.sh` captures stdin to `/tmp/input.json`, then `exec bun run src/index.ts`.
2. **Host-spawned session** — `src/container-runner.ts` at line ~503 uses `--entrypoint bash` with `-c 'exec bun run /app/src/index.ts'`. Bypasses tini (Docker's default PID 1 handling applies). Stdin is unused; all IO flows through the mounted session DBs.

Both paths end with Bun running the same source file from `/app/src/index.ts`.

## Host liveness and channel catch-up

Storage inventory and cleanup remain enabled, but their synchronous filesystem walks, SQLite reads, recursive cache removals, and Docker commands run in a persistent Node worker thread (`src/storage-maintenance-worker*.ts`). The host sweep only submits/coalesces work and handles the resulting pressure report. Normal container admission uses an asynchronous `statfs` probe; only a filesystem at cleanup pressure enters the serialized maintenance queue. This keeps the main Node event loop available for channel heartbeats and inbound routing without weakening disk-pressure admission.

Channel recovery is an adapter contract rather than a Discord special case. Before platform initialization, each Chat SDK bridge durably preserves the prior cursor as an unresolved startup gap. The host then catches up after startup, transport reconnects, and detected event-loop stalls; platform adapters can augment wired roots and known sessions with native thread discovery (including threads created while the host was unavailable). Live callbacks received during partial startup are held in arrival order until the first recovery pass has run and permissions/delivery wiring is ready. Replayed messages traverse the normal router and are deduplicated by platform message ID at channel ingress and again in each session DB. A cursor advances only after every target was covered successfully, while incomplete passes retain the earliest gap and retry autonomously with bounded exponential backoff.

## CI shape

`.github/workflows/ci-full.yml` (nightly and `workflow_dispatch`; a pull_request only gets `ci.yml`'s typecheck job) installs both Node (with pnpm cache) and Bun, then runs in order:

1. `pnpm install --frozen-lockfile` (host)
2. `bun install --frozen-lockfile` in `container/agent-runner/` (container)
3. `pnpm run format:check`
4. `pnpm exec tsc --noEmit` (host typecheck)
5. `pnpm exec tsc -p container/agent-runner/tsconfig.json --noEmit` (container typecheck)
6. `pnpm exec vitest run` (host tests)
7. `bun run test` in `container/agent-runner/` (container tests; the package script adds the hermeticity tripwire preload, and the suite shares process-global session fixtures)

A failure here does **not** fail a PR by itself: this workflow runs nightly on `main` and on demand. A red nightly opens or updates the issue "Nightly CI is red on main" (the `report` job, schedule runs only), to be fixed forward the same day; a night whose only unsuccessful step is the risk-path coverage ratchet, with bookkeeping green and no job cancelled or timed out, uses its own issue, "Nightly coverage ratchet is red on main", so a coverage row cannot hide a test regression. Each post names the steps that did not succeed, and the deploy preflight names every open issue of either title. `scripts/deploy.sh` prints that state at preflight, warn-only: `NIGHTLY RED on main since <date>: #<issue>`, or `nightly state unknown` when it cannot tell. A PR is blocked only by its own `CI` typecheck run and, if someone dispatched `CI full` on that PR head (`gh workflow run ci-full.yml --ref <branch>`), by that run — the merge gate reads a red or unfinished run on the head as blocking. Everything else is the author's local test run before pushing (CLAUDE.md, Development).

### Self-hosted CI runners

Every workflow job runs on one of two runner lanes on the production host, so the repo's CI costs no GitHub-hosted minutes. A job's lane is its `runs-on` label:

| Lane | Label | Runners | Linux user | Jobs |
|---|---|---|---|---|
| PR | `nanoclaw-pr` | `r2`, `r3` | `ghrunner-pr` (UID/GID 64002) | everything that runs branch code: `ci.yml`, and `ci-full.yml`'s `correctness` and `bookkeeping` |
| Trusted | `nanoclaw-trusted` | `r1` | `ghrunner` (UID/GID 64001) | everything that holds a secret or a write-capable token: labelling, shadow review, main provenance, review metrics, the nightly report |

Each lane's runners live under their own `/opt/gh-runner/<rN>` (mode 750, owned by that lane's user), so a PR-lane job cannot read or plant anything in the trusted runner's files. GitHub's guidance is that a persistent self-hosted runner is not clean between jobs; the split confines that to PR-lane jobs, which carry no secrets.

The split does not stop a branch from editing its own workflow's `runs-on` to the trusted label: a `pull_request` run uses the branch's workflow files, and a personal repository has no runner groups to pin workflows to runners. That is acceptable only while the repo is private and every PR author already holds the account's own GitHub credentials, which outrank anything on a runner. Outside contributions arrive on the public mirror ([public-export.md](public-export.md)) and never run here. Before accepting PRs from anyone else, move to ephemeral just-in-time runners.

Host configuration, outside the repo:

- **Users:** `ghrunner` and `ghrunner-pr`, with no login shell, no sudo and no `docker` group. Pin the IDs explicitly: `useradd --system` hands out IDs just under 1000, and container images run their own users at those IDs (the OneCLI vault's postgres runs as UID 999), so a default system ID would let CI jobs signal or own the same host files as a container's database.
- **Services:** `gh-runner@.service` (trusted: `gh-runner@r1`) and `gh-runner-pr@.service` (`gh-runner-pr@r2`, `gh-runner-pr@r3`). They are identical apart from `User`/`Group`. Each runs `run.sh` with its own `HOME` (`/opt/gh-runner/<rN>/home`), because setup actions such as `pnpm/action-setup` install into `$HOME` and two concurrent jobs sharing one home race and fail with `ENOTEMPTY`. Both use `ProtectHome=yes`, so a job cannot read the operator's home directory, plus `ProtectSystem=full`, `NoNewPrivileges`, `Nice=10`, idle IO, and `KillMode=mixed`, so stopping a runner also ends its job processes (`KillMode=process` left orphaned jobs running).
- **Slice:** `gh-runner.slice` caps all runners together at 4 CPUs (`CPUQuota=400%`), `MemoryMax=16G` and `CPUWeight`/`IOWeight` 10, so a nightly suite cannot starve the agent fleet. Under that cap the host tests took 61–90 minutes on main's nightly runs of 2026-11-20 to 11-24, 23–30 of them in `container/skill-shell-tests.test.ts`, against the `correctness` job's 105-minute timeout; when the fleet is busy the slice's low `CPUWeight` stretches them further. So that file runs as its own `shell-suites` job (`VITEST_LANE=shell`, 75-minute timeout) beside `correctness`, and a nightly whose job times out ends `cancelled`, which the `report` job treats as red.

To re-register a runner (for example after the host is rebuilt), fetch a token with `gh api -X POST repos/<owner>/<repo>/actions/runners/registration-token -q .token`, then run as that lane's user:

```
/opt/gh-runner/<rN>/config.sh --unattended --replace --url https://github.com/<owner>/<repo> --token <token> --name nanoclaw-host-<rN> --labels <nanoclaw-pr|nanoclaw-trusted> --work _work
```

Then start it with `sudo systemctl enable --now gh-runner@<rN>` (trusted) or `gh-runner-pr@<rN>` (PR). A job needing a tool the host lacks fails on the runner; install it host-wide rather than widening a runner's privileges.

### Local test runs on this host

`scripts/test-safe.sh` is the one way to run vitest or the typed lint on the production host. At most two runs go at a time host-wide, each holding one of two slot locks: `/tmp/nanoclaw-vitest.lock` and `/tmp/nanoclaw-vitest.lock.2`. A run from a checkout older than the second slot takes the first slot's path, so it counts against the same cap. Each run uses two vitest workers at most (`TEST_SAFE_MAX_WORKERS=1` lowers that to one), at idle IO priority and `nice 10`. A run that finds both slots busy waits for one; `TEST_SAFE_NO_WAIT=1` exits 75 instead (the pre-push hook). `scripts/test-safe.sh lint` runs the PR lane's typed lint (`scripts/lint-changed.ts`, which takes the whole tree when the eslint config, a root `tsconfig*.json` or `pnpm-lock.yaml` changed) over the files changed since origin/main, committed or not; the PR lane itself reads the commits only. `lint --all` lints the whole tree. The script refuses the installed host checkout and the full suite.

To pause every test run, for a deploy check say, hold both slots while a command runs: `flock /tmp/nanoclaw-vitest.lock flock /tmp/nanoclaw-vitest.lock.2 <command>`. It waits for the runs holding each slot to finish, and runs start again when the command exits. The command must not itself run `test-safe.sh`, which would wait on the slots its own caller holds. Keep its work in the foreground: a process it leaves running in the background inherits both slot locks and keeps runs paused until that process exits, unless it closes the inherited descriptors.

### Memory limits on this host

The host has no swap, so a process that outgrows memory is killed rather than paged out. Three limits stop one runaway from taking the host down:

- **Per run.** Run from a host login (under `/user.slice/user-<uid>.slice`), `scripts/test-safe.sh` and each `codex exec` run through `codex-exec.sh` move into a transient systemd user scope of their own before starting any work: `test-safe-<pid>-<random>.scope` once a test run holds a slot, before `vitest list`; `codex-exec-<pid>-<random>.scope` for every attempt, and for a resume or fork.
  - The limit is 6G for a test run (`TEST_SAFE_MEMORY_MAX`) and 8G for a Codex run (`CODEX_EXEC_MEMORY_MAX`). Each limit is an absolute size (e.g. 8G); a run outside the user's own slice, or already under a limit set below that slice, is not scoped. Exact validation rules are in `container/skills/pr-review-loop/scripts/memory-scope.sh` and its tests.
  - `OOMPolicy=stop` ends the whole run, its test workers and builds included, when the kernel kills any process in it.
  - Once in the scope, the run raises its `oom_score_adj` to 1000, so when a limit above it fires first, the kernel kills from the run before an interactive session.
  - A run that already sits under a memory limit below the user slice, such as a test run a Codex run starts, stays where it is, under that limit.
  - The scope's description and start message carry a fixed label. The D-Bus calls carry no part of the command line.
  - `memory-scope.sh` does this with a `busctl` call, bounded at 10 s, that moves the shell itself. If the shell has not moved by then, it cancels the start job systemd may still hold, so the shell cannot move once the work has begun.
  - CI runners, system services and containers are outside the user slice and run unscoped, as before.
  - When the scope cannot be had, the work still runs exactly once, unscoped and at its own `oom_score_adj`, and prints one line to stderr saying why. A closed stderr does not stop it.
- **Interactive sessions.** `user-1001.slice` holds every host login session and herdr under `MemoryMax=40G` (host config, set with `systemctl set-property`).
  - It has no `MemoryHigh`: without swap, a cgroup over `MemoryHigh` stalls rather than being killed.
- **herdr.** pairfob starts the herdr server as the transient unit `pairfob-herdr-<hex>.service`. Its default `OOMPolicy=stop` ends every session when the kernel kills a single process in it.
  - The drop-in `~/.config/systemd/user/pairfob-herdr-.service.d/50-oom-continue.conf` sets `OOMPolicy=continue` for every such unit.
  - Started by hand from a login with no server running, `herdr` starts its server inside that login session instead. It is then outside the unit, though still inside the slice.

`memhist.timer` samples per-cgroup memory every minute into `/var/log/memhist/`, kept for 30 days, so these limits can be sized from history.

## Test hermeticity

Unit tests on both trees run behind a tripwire that records and reports any call
reaching outside the process (issue #305). It exists because two suites were
found doing exactly that on the same day: one advanced fake timers past the
plugin updater's startup delay and ran a real `git pull` across every repo under
`~/plugins` — a live, fail-closed mount into every agent container, where a
mid-pull tree denies every tool fleet-wide — and another had been doing a real
disk walk plus a GitHub and an Anthropic API call since before anyone looked.

- Host: `src/test-hermeticity.ts`, loaded from `setupFiles` in `vitest.config.ts`.
- Agent-runner: `container/agent-runner/src/test-hermeticity.ts`, added as a
  `--preload` by the package's own `test` script. Run the runner suite as
  `bun run test`, not bare `bun test`, or the guard is not installed.
  `bunfig.toml` would be the natural home for the entry, but that file is a
  byte-for-byte upstream port pinned by `src/mailbox-seam-upstream-tripwire.test.ts`.

Three seams are guarded. `child_process` and `node:child_process` have every
spawning export wrapped. `globalThis.fetch`, and `undici`'s `fetch`/`request` on
the host, are wrapped the same way. Writes through `fs` and `fs/promises` are
checked against a denylist of paths a unit test has no business touching:
`~/plugins`, and the checkout's own `data/`, `groups/`, `dist/`, `logs/` and
`node_modules/`, plus `$HOME` dotfiles. Writes under the temp directory, where
`uniqueTmpRoot` puts every fixture, are untouched — a denylist rather than an
allowlist, because fixtures live all over `/tmp` while the escapes worth
catching are a short known list.

A test that legitimately needs one of these opts in by name, so the exemption
shows up in the diff:

```ts
import { allowSubprocess, allowNetwork, allowWritesTo } from './test-hermeticity.js';
beforeAll(() => allowSubprocess(['git']));
```

`NANOCLAW_TEST_HERMETICITY` sets the mode: `warn` (the default) records and logs
the call site, `enforce` throws, `off` disables the guard. The default is `warn`
because the suite is not clean yet — the first full host run under the guard
failed 40 of 313 files, nearly all of them suites that shell out to real `git`
against a scratch checkout. The ratchet is per file: a host suite that is
hermetic calls `enforceHermeticity()` in its own body and can never regress.
There is no per-file equivalent on the runner, because `bun test` shares one
process across every file and flipping the mode would silently enforce
everything that ran afterwards; a runner suite wraps the call in
`withHermeticityMode('enforce', ...)` instead.

Recording matters independently of throwing. Most host callers already wrap
their real work in `try`/`catch` so a git or network failure never crashes the
host, which means a throw-only tripwire can fire and still leave a test green.
Under `enforce`, the end-of-scope teardown therefore fails on any recorded
escape that was never acknowledged, whether or not the throw survived. A test
that means to assert on the record calls `clearHermeticityAttempts()` once it
has done so.

## Single-deployer mode and merge authority

Only the session holding a checkout's repository Anderton claim deploys it. The claim is a record in `~/.claude/anderton/` with a null `scope` (project and workgroup Andertons hold scoped ones). It is matched to the caller's own agent session: for agy, the agy process the caller runs under; else the Claude session id; else, for Codex, its thread and Codex home. A caller that has one of these never matches by another, and never through a claimed pid among its ancestors, so a worker started under an Anderton does not inherit its claim. Only a caller with no session identity of its own matches a claimed pid among its ancestors. The agy id, `agy-<pid>-<first 12 hex of the sha256 of its start time>`, is the one agent-anderton's `agy_session_env` derives, read from the process tree, never from an environment variable. `scripts/deploy.sh` exits 4 for anyone else, who sends the repository Anderton `DEPLOY:`. A descendant of the `nanoclaw-v2` service (a host task script) may deploy too, logged as via host, and `ANDERTON_DEPLOY_OVERRIDE=operator` goes around the guard and alerts the owner.

Claims also decide who merges the repos the host names in `~/.config/nanoclaw/merge-authority.json`, each with the checkout whose claims may merge it. A listed repo merges for its repository Anderton alone, unless `~/.config/nanoclaw/merge-any-anderton.json`, beside it, also names it. Then any Anderton claim on that checkout may merge it: the repository Anderton's, or a project or workgroup Anderton's, since a project Anderton is the repository Anderton narrowed to one topic and gates its own merges. Leave out a repo whose merge reaches agents with no deploy step.

```json
{ "repos": { "<owner>/<name>": "<absolute checkout path>" } }
{ "repos": ["<owner>/<name>"] }
```

The first shape is `merge-authority.json`, the second `merge-any-anderton.json`. For a listed repo, `codex-review.sh merge` exits 32 unless the caller holds a claim the rule accepts for that checkout, matched as for deploys. A scoped Codex or agy claim counts only under the file name `claim.sh` gives that scope. When a claim names the caller's agy process (pid and start) under another id, the merge refusal says so, since agent-anderton's id format may have changed; `deploy.sh` refuses without that note. The refusal names whom to send the PR to: the repository Anderton, or that project's or the repository's Anderton. With `REPO` set it checks before any GitHub read. Either way it checks again once repo and PR discovery settle the repo, which `BRANCH` can move to a fork's parent, and before any merge read. When discovery fails nothing can merge, and the failure still names the repos the file lists and the handoff. Everyone else, workers and plain sessions included, stops at an approved PR and sends it where the refusal says. Deploys stay with the repository Anderton alone. `merge-check`, `receipt` and `audit` stay open to every session, and the operator's own `gh pr merge` is outside the gate. `audit` does not replay the check, so a merge made around it is judged on the gate's other rules alone. The lists live on the host, never in a repo: public repos cannot name host paths. Both scripts call one claim check, `container/skills/pr-review-loop/scripts/anderton-claim.sh`. `deploy.sh` asks for the repository claim; the gate asks for any claim or the repository claim, as `merge-any-anderton.json` says.

- **Agent containers.** The host bind-mounts `merge-authority.json` read-only at `/app/merge-authority.json` in every agent container that carries the gate, and the gate knows it runs in one by `/workspace/agent`, the group folder. The restricted wiki runtime gets no bind; it mounts no skills and cannot merge. The bind is host-protected, so no allowlisted writable mount of the directory holding the host file is let through. No claim can be held in a container, so a container's merge of a listed repo is always refused, and `merge-any-anderton.json` is never mounted; since a container cannot know the host's rule, its refusal sends the PR to the repository Anderton, who may merge it under either. A repo the file does not name (a client repo) merges as before. A container keeps the file it was bound at spawn: a rewrite that replaces the file, as most editors do, reaches it at its next spawn, and a container spawned before the file existed sees none.
- **Missing or malformed files.** A missing or malformed `merge-authority.json` limits nothing: merges go on as before, with a warning, on the host wherever `~/.claude/anderton/` exists and in any container. A missing, malformed or non-listing `merge-any-anderton.json` keeps each listed repo with its repository Anderton, with a warning when it is malformed. So a gate that predates the second file, or a stale copy of one, is only ever stricter. Malformed means anything but exactly one JSON document of its shape, an empty file and two concatenated documents included. A repo named twice in different case is ambiguous, not malformed, and the rest of the file still holds. In `merge-authority.json` that repo stays with its repository Anderton, whose claim must hold for every checkout its names give; in `merge-any-anderton.json` it stays with its repository Anderton. Either way the gate warns, naming it. A listed repo whose checkout no longer exists refuses every merge.
- **Names.** Repo names match case-insensitively. A renamed repo that GitHub still redirects needs each name it can be reached by.

None of this holds against a process set on getting around it under the same Unix user: any session can write a claim record, edit the file, or call `gh pr merge` itself. It is a guard against mistakes, and going around it is never an accident.

## Key invariants

- **Session DBs must use `journal_mode=DELETE`.** WAL's `-shm` memory-map doesn't cross VirtioFS between host and guest. See the doc comment at the top of `container/agent-runner/src/db/connection.ts` and `src/session-manager.ts`.
- **Named SQL parameters in the container require the prefix in JS object keys.** `bun:sqlite` does not auto-strip `@`/`$`/`:` the way `better-sqlite3` does on the host. Use `$name` in both SQL and keys: `.run({ $id: msg.id })`. Positional `?` params work normally.
- **Agent-runner tests run under `bun:test`, not vitest.** `vitest.config.ts` excludes the `container/agent-runner/` tree because vitest runs on Node and can't load `bun:sqlite`.
- **No tsc build step in the container image.** Re-adding one would reintroduce the ~200-500ms per-session-wake cost we removed.
- **Global container CLIs stay on pnpm, not Bun.** `agent-browser`, `@anthropic-ai/claude-code`, `vercel` and any future Node CLIs the agent invokes should be pinned versions under the Dockerfile's pnpm global-install block. `bun install -g` would bypass the pnpm supply-chain policy.

## Migration history

This structure replaced a uniform npm-on-Node stack across both host and container. The pnpm migration landed first (PR #1771) to bring the host under supply-chain policy, then the container moved to Bun to eliminate native-module compilation and the per-wake tsc step. The split was chosen over going full-Bun because Baileys' native deps are the main risk surface on the host — the container has no such deps, so it benefits from Bun without taking the risk.