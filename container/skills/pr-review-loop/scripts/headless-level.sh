#!/usr/bin/env bash
# Sourced by codex-exec.sh and the codex shim before a codex that runs an agent starts. In an agent container the run is one headless
# level deeper than what started it, as the claude and agy launchers count them, and past the last level it is refused.
if [ -f /app/src/cli/headless-depth.ts ]; then
  (cd / && bun --no-env-file --config=/dev/null /app/src/cli/headless-depth.ts codex) || exit 2
  export NANOCLAW_HEADLESS_DEPTH=$((${NANOCLAW_HEADLESS_DEPTH:-0} + 1))
fi
