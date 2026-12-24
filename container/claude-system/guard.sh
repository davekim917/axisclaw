#!/bin/sh
# Claude Code's managed hook: judges the tool calls of every Claude an agent starts in the container (`claude -p`) with
# the two guards Codex runs under. The runner's own session has its guards in the runner, so its calls pass here.
# Exec-form hooks: this script's parent is the CLI itself.
/usr/local/libexec/started-by-runner "$PPID" && exit 0

plugin=/workspace/plugins/bootstrap/plugins/workflow-agents/hooks/codex-guard.sh
case $1 in
  runner) set -- /usr/local/bin/bun --config=/etc/codex/hook-bunfig.toml --no-env-file /app/src/codex-hooks/cli.ts PreToolUse headless ;;
  # Without bootstrap the runner's chain decides alone; it refuses where this host should have it.
  plugin)
    [ -d /workspace/plugins/bootstrap ] || exit 0
    [ -f "$plugin" ] || { echo "guard.sh: $plugin is missing" >&2; exit 2; }
    set -- /bin/bash "$plugin" PreToolUse ;;
  *) echo "guard.sh: unknown guard '$1'" >&2; exit 2 ;;
esac
exec /usr/bin/env -u BUN_OPTIONS -u BUN_INSPECT -u BUN_INSPECT_CONNECT_TO -u BUN_INSPECT_NOTIFY -u BUN_INSPECT_PRELOAD -u BUN_RUNTIME_TRANSPILER_CACHE_PATH -u NODE_OPTIONS -u NODE_PATH -u LD_PRELOAD -u LD_AUDIT -u LD_LIBRARY_PATH -u SKIP_FILE_PROTECTION "$@"
