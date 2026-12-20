# The full suite on Jog

`.github/workflows/ci-full.yml` runs on [Jog](https://usejog.com)'s hosted runners, as jobs that run side by side:

- `static`: format, lint, the three typechecks, hygiene and the three script selfchecks.
- `host-tests`: the correctness lane (`VITEST_LANE=correctness`, `--coverage`), split by `vitest --shard` across twelve jobs. Each still runs one file at a time (`fileParallelism` in `vitest.config.ts`) and writes a blob report.
- `container-tests`: `bun run test` (with the hermeticity preload) and the live-path tests in `container/agent-runner/`. Both run with `--isolate`, each file in a fresh global: bun runs every file in one process, in an order that differs on each Jog VM, and some files leave process-global state (`mock.module`, the provider registry) that a later file would see. The job installs Bun at the image's path, `/usr/local/bin/bun`, and sets `IMAGE_BUN_REQUIRED`, so the hostile-caller hook cases fail rather than skip without it.
- `sandbox-tests`: builds the agent image from the tree (`./container/build.sh`, retried once) and runs every `src/**/*.docker.test.ts` against it with `NANOCLAW_DOCKER_TESTS=1`, the only tests that run the git sandbox in a real container. A run where any of them skipped, or fewer files ran than were found, is red. Only on `jog-8vcpu`; skipped on the self-hosted lane (below).
- `shell-suites`: `container/skill-shell-tests.test.ts`, its suites split across two jobs (`SHELL_SUITE_JOB`) with eight processes each (`SHELL_SUITE_SLOTS`).
- `skill-python`: every skill's Python suite.
- `bookkeeping`: public boundary, upstream ratchet and drift tests.
- `coverage`: merges the host shards' blob reports (`vitest --merge-reports --coverage`) and runs the risk-path coverage ratchet against them and the container suite's lcov. `scripts/ci-full-coverage-inputs.sh` takes each input from the attempt its job last ran in, read from the jobs API (so the job holds `actions: read`): a rerun lists every job under the new attempt, and one it did not rerun keeps the times of the attempt that ran it, and fails when that artifact is missing or the host shards are not the whole matrix.
- `report`: runs on every scheduled run and, when any need or any job did not succeed, opens or updates the red-nightly issue. It reads each job's conclusion itself, because a matrix's needs result can read success while one of its jobs was cancelled before a runner took it. It holds the run's only write scope, so it stays on the trusted self-hosted lane.

## Runners

The labels are `jog`, `jog-4vcpu` and `jog-8vcpu`: 2, 4 and 8 vCPUs, on Ubuntu 24.04 with docker and no ffmpeg (`skill-python` installs it). The Jog GitHub app is installed on this repository. The test jobs hold no secret beyond the read-only workflow token.

## When Jog is down

Set the repository variable `CI_FULL_LANE` to `self-hosted` (`gh variable set CI_FULL_LANE --body self-hosted`), and delete it when Jog is back. Scheduled runs then run on this host's PR lane ([build-and-runtime.md](build-and-runtime.md#self-hosted-ci-runners)), one shard per suite, and stay scheduled runs: the `report` job and the deploy preflight read them as before. A scheduled run already waiting on Jog stays there until it is cancelled, and a cancelled run says nothing about main, so that night is reported by the next one.

`sandbox-tests` is the exception: it builds the 3 GB agent image, which never happens on this host, so on the self-hosted lane it is skipped. The night is then never green: `report` opens or updates the nightly issue with "sandbox tests NOT RUN (Jog lane unavailable)", and the real-container tests stay unproven until a night runs on Jog again.

A dispatch picks its own lane, Jog unless it says `-f lane=self-hosted`. Its result shows in the run only: neither `report` nor the deploy preflight reads a dispatched run. A dispatch on the self-hosted lane skips `sandbox-tests` too, so its green says nothing about the git sandbox; a change to the sandbox needs a Jog dispatch.

On this host's lane `host-tests` and `shell-suites` keep the timeouts they had before the move, 105 and 75 minutes. `static`, `container-tests` and `skill-python` have 30, and `bookkeeping` and `coverage` 20; the same steps took about 6, 5, 7 and 1 minutes in main's last self-hosted run. This host has no Postgres server binaries and its runners no sudo, so the scratch-pg suite cannot run there: a scheduled run skips it, and a dispatched run fails on it (`SCRATCH_PG_REQUIRED`), so a dispatch on this lane never reads green to the merge gate without it.
