#!/usr/bin/env bash
# busctl for tests of memory-scope.sh. It appends its argv to $SCOPE_LOG and answers as the user manager would.
# - StartTransientUnit moves the caller, by writing the new scope's cgroup to $MEMORY_SCOPE_ROOT/proc/self/cgroup, and
#   creates that cgroup's directory under $MEMORY_SCOPE_ROOT/sys/fs/cgroup.
#   SCOPE_START changes that: refuse fails the call as systemd does, hang never answers, and quiet answers without
#   moving the caller.
# - GetUnit answers with the unit's path. With SCOPE_LATE_MOVE set, it first moves the caller, as a queued start that
#   ran in the meantime would have.
# - The Job property is SCOPE_JOB (default 0, nothing pending), and CancelJob succeeds.
printf '%s\n' "$*" >>"$SCOPE_LOG"
move() {
  printf '0::/user.slice/user-%s.slice/user@%s.service/app.slice/%s\n' "$UID" "$UID" "$1" >"$MEMORY_SCOPE_ROOT/proc/self/cgroup"
  mkdir -p "$MEMORY_SCOPE_ROOT/sys/fs/cgroup/user.slice/user-$UID.slice/user@$UID.service/app.slice/$1"
}
case "$2:$6" in
  call:StartTransientUnit)
    case "${SCOPE_START:-ok}" in
      refuse)
        echo "Call failed: Access denied" >&2
        exit 1
        ;;
      hang) exec sleep 30 ;;
      ok) move "$8" ;;
    esac
    echo 'o "/org/freedesktop/systemd1/job/7"'
    ;;
  call:GetUnit)
    if [ "${SCOPE_START:-ok}" = refuse ]; then
      echo "Call failed: Unit $8 not loaded." >&2
      exit 1
    fi
    [ -z "${SCOPE_LATE_MOVE:-}" ] || move "$8"
    echo "o \"/org/freedesktop/systemd1/unit/$8\""
    ;;
  get-property:*) echo "(uo) ${SCOPE_JOB:-0} \"/org/freedesktop/systemd1/job/${SCOPE_JOB:-0}\"" ;;
esac
