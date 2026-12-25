#!/bin/sh
# What `agy` runs in the image. These start no agent, so they work where the runner's source is not mounted.
real=/usr/local/libexec/agy
[ $# -eq 1 ] && case $1 in --version | --help | -h | help | changelog | models) exec "$real" "$1" ;; esac
# The guard hook inherits this environment, in the launch check as well, and this would switch file protection off. A
# .env in the working directory must not bring it back.
unset SKIP_FILE_PROTECTION
# agy takes what follows --print as the prompt, so a permissions flag typed between it and the prompt moves to the front.
[ "$2" = --dangerously-skip-permissions ] && case $1 in --print | -p) case $3 in [!-]*) p=$1 f=$2 && shift 2 && set -- "$f" "$p" "$@" ;; esac ;; esac
bun --no-env-file /app/src/cli/agy.ts "$@" || exit 2
# The runner's own session is level 0; every other run is one deeper than what started it.
/usr/local/libexec/started-by-runner $$ || export NANOCLAW_HEADLESS_DEPTH=$((${NANOCLAW_HEADLESS_DEPTH:-0} + 1))
# exec leaves agy its own stdin, signals and exit code.
exec "$real" "$@"
