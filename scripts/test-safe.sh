#!/usr/bin/env bash
# The one supported way to run vitest (or the typed lint) on a host that also runs production: each run waits its
# turn in the host's heavy-run line (src/heavy-line/line.ts) declaring one CPU per worker and its memory limit, then
# runs at idle IO priority and nice 10, on two workers at most. Idle priority stalls any test during a host IO burst, so vitest's limits are
# three times their defaults.
#
#   scripts/test-safe.sh <test files or filters...> [vitest flags]
#   scripts/test-safe.sh changed [vitest flags]
#   scripts/test-safe.sh lint [--all]
#
# File arguments are relative to the repository root, and each must match a test file. `changed` runs
# the tests that import a file this branch changed since origin/main, committed or not. TEST_SAFE_MAX_WORKERS
# lowers the worker count to 1. `lint` runs the typed lint over the files changed since origin/main, committed or
# not (scripts/lint-changed.ts, which lints the whole tree when the eslint config, a root tsconfig or the lockfile
# changed); `lint --all` lints the whole tree. Both refuse a suppression baseline that grew since origin/main. A run
# waits until the line admits it; TEST_SAFE_NO_WAIT=1 exits 75 instead, for a caller that must not block (the
# pre-push hook).
#
# The run declares TEST_SAFE_MEMORY_MAX (default 6G) and is contained at that size (scripts/heavy-run). The line
# starts this script a second time as the admitted command, inside the run, before it asks vitest for anything; that
# copy uses the run's single admission first, and one that cannot is refused. Inside any admitted run, this script is
# refused: the line takes no entry from inside.
set -euo pipefail

orig_args=("$@")

die() {
  echo "test-safe: $*" >&2
  exit 2
}

full_suite="the full suite never runs on this host (it runs nightly, or on demand with: gh workflow run ci-full.yml --ref <branch>)"

root=$(git rev-parse --show-toplevel 2>/dev/null) || die "not inside a git checkout"
if [ -e "$root/data/v2.db" ]; then
  die "refusing to run in $root: it is an installed host (data/v2.db exists), and a suite there competes with the running service and reads its live state. Run from a worktree: git worktree add <dir> origin/main, then install there."
fi

case "${TEST_SAFE_NO_WAIT:-0}" in
  0 | 1) ;;
  *) die "TEST_SAFE_NO_WAIT must be 0 or 1, got '${TEST_SAFE_NO_WAIT}'" ;;
esac

workers="${TEST_SAFE_MAX_WORKERS:-2}"
case "$workers" in
  1 | 2) ;;
  *) die "TEST_SAFE_MAX_WORKERS must be 1 or 2, got '$workers'" ;;
esac

here=${BASH_SOURCE[0]%/*}
[ "$here" != "${BASH_SOURCE[0]}" ] || here=.
here=$(cd "$here" && pwd)
heavy_run="$here/heavy-run"
throttle=(ionice -c3 nice -n 10)

mode=files
case "${1:-}" in
  lint)
    case "$#:${2:-}" in
      1:) lint_cmd=(pnpm exec tsx scripts/lint-changed.ts --worktree) ;;
      2:--all) lint_cmd=(pnpm exec tsx scripts/lint-changed.ts --worktree --all) ;;
      *) die "'lint' takes only --all" ;;
    esac
    mode=lint
    ;;
  changed)
    shift
    mode=changed
    ;;
esac

if [ "$mode" = lint ]; then
  cmd=("${lint_cmd[@]}")
else
  test_timeout=(--testTimeout=15000)
  hook_timeout=(--hookTimeout=30000)
  for arg in "$@"; do
    case "$arg" in
      --maxWorkers* | --max-workers* | --minWorkers* | --min-workers*)
        die "set TEST_SAFE_MAX_WORKERS=1 instead of passing $arg"
        ;;
      # vitest refuses a repeated option rather than taking the last one, so a caller's flag replaces the default.
      --testTimeout* | --test-timeout*) test_timeout=() ;;
      --hookTimeout* | --hook-timeout*) hook_timeout=() ;;
      # vitest.config.ts already scales both further under coverage, and a flag here would lower them.
      --coverage | --coverage.*)
        test_timeout=()
        hook_timeout=()
        ;;
    esac
  done
  if [ "$mode" = files ]; then
    # A token after a flag may be that flag's value (--config <path>), so only leading tokens are filters.
    case "${1:--}" in
      -*) die "name the test files you touched first, before any flag, or run 'changed'; $full_suite" ;;
    esac
  fi
  vitest="$root/node_modules/.bin/vitest"
  [ -x "$vitest" ] || die "$vitest is missing: run 'pnpm install --frozen-lockfile --offline' in this checkout first"
  run=("$vitest" run --maxWorkers="$workers" "${test_timeout[@]}" "${hook_timeout[@]}")
fi

cd "$root"
command -v node >/dev/null 2>&1 || die "node is not on PATH, and the heavy-run line runs on it"
# The marker names the line's process, which this shell becomes; the copy the line starts is its child.
if [ "${TEST_SAFE_ADMITTED:-}" != "$PPID" ]; then
  no_wait=()
  [ "${TEST_SAFE_NO_WAIT:-0}" = 0 ] || no_wait=(--no-wait)
  TEST_SAFE_ADMITTED=$$ exec "$BASH" "$heavy_run" run --cpu "$workers" \
    --mem "${TEST_SAFE_MEMORY_MAX:-6G}" --label test-safe "${no_wait[@]}" -- bash "$here/test-safe.sh" "${orig_args[@]}"
fi
"$BASH" "$heavy_run" enter || exit 2
unset TEST_SAFE_ADMITTED HEAVY_LINE_ADMISSION

list() {
  "${throttle[@]}" "$vitest" list --filesOnly "$@"
}

if [ "$mode" = files ]; then
  # vitest runs whatever the other names match and passes, so a mistyped path would drop its tests silently.
  unmatched=()
  for arg in "$@"; do
    case "$arg" in -*) break ;; esac
    found=$(list "$arg") || die "vitest could not list the test files for '$arg'"
    [ -n "$found" ] || unmatched+=("$arg")
  done
  [ "${#unmatched[@]}" -eq 0 ] || die "these names match no test file: ${unmatched[*]}"
  cmd=("${run[@]}" "$@")
elif [ "$mode" = changed ]; then
  git rev-parse --verify -q origin/main >/dev/null || die "'changed' compares with origin/main, which this checkout lacks: git fetch origin main"
  selected=$(list --changed=origin/main) || die "vitest could not list the tests for the changed files"
  if [ -z "$selected" ]; then
    echo "test-safe: no host test imports a file this branch changed" >&2
    exit 0
  fi
  all=$(list) || die "vitest could not list the test files"
  # vitest selects every test when a package.json, its config or a setup file changed.
  [ "$(wc -l <<<"$selected")" -lt "$(wc -l <<<"$all")" ] || die "the changed files reach every host test; $full_suite"
  mapfile -t files <<<"$selected"
  echo "test-safe: running the ${#files[@]} test files that import a changed file" >&2
  cmd=("${run[@]}" "${files[@]}" "$@")
fi

exec "${throttle[@]}" "${cmd[@]}"
