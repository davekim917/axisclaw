#!/bin/sh
# Eligibility uses a dedicated non-match status. Runtime/load failures must not
# silently send a review through the original CLI without credential rotation.
bun --no-env-file /app/src/cli/claude-review.ts --nanoclaw-review-eligible "$@"
eligible=$?
# The runner's own session is level 0; every other run is one deeper than what started it.
/usr/local/libexec/started-by-runner $$ || export NANOCLAW_HEADLESS_DEPTH=$((${NANOCLAW_HEADLESS_DEPTH:-0} + 1))
case $eligible in
  0) exec bun --no-env-file /app/src/cli/claude-review.ts --nanoclaw-review "$@" ;;
  64) CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="${CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:-1}" exec /pnpm/claude-real "$@" ;;
  65) exit 2 ;;
  *) echo 'claude review launcher: unavailable' >&2; exit 2 ;;
esac
