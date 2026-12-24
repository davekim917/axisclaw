#!/bin/sh
# Exits 0 when process $1 is one the container's runner started for itself: its Claude or agy session. The runner is
# the first child of PID 1; whatever an agent starts, orphans included, comes after it. A task script is a child of the
# runner too, in a session (setsid) of its own, which `exec` keeps.
stat_field() { read -r stat <"/proc/$1/stat" && set -- "$2" ${stat##*) } && shift "$1" && echo "$1"; }
PARENT=2 SESSION=4

read -r runner _ 2>/dev/null </proc/1/task/1/children
starter=$(stat_field "$1" $PARENT)
# The image's claude command may be a shell around the CLI.
case $(readlink "/proc/$starter/exe") in */dash | */bash | */sh)
  tr '\0' ' ' <"/proc/$starter/cmdline" | grep -q '^[^ ]*sh /pnpm/claude-real ' && starter=$(stat_field "$starter" $PARENT) ;;
esac
[ -n "$runner" ] && [ "$starter" = "$runner" ] && [ "$(stat_field "$1" $SESSION)" = "$(stat_field "$runner" $SESSION)" ]
