#!/usr/bin/env bash
set -euo pipefail

scripts="$(dirname -- "$0")"
. "$scripts/smoke-preflight-failure.sh"

skill="$scripts/../SKILL.md"
for field in trigger fingerprint; do
  grep -Fq "\`scriptOutput.$field\`" "$skill" || { echo "Missing top-level scriptOutput.$field in $skill" >&2; exit 1; }
done
if grep -nF 'scriptOutput.data.' "$skill"; then
  echo "The runner already unwraps the gate data in scriptOutput" >&2
  exit 1
fi

out="$(mktemp)"
trap 'rm -f "$out"' EXIT

fingerprint() {
  printf '%s\n' "$1" > "$out"
  preflight_failure "$out" 1 120 || return 1
  [[ "$PREFLIGHT_FINGERPRINT" =~ ^[a-f0-9]{64}$ && "$PREFLIGHT_REASON" == "$1" ]] || return 1
  printf '%s' "$PREFLIGHT_FINGERPRINT"
}

check_pair() {
  local first second
  first="$(fingerprint "$2")" || exit 1
  second="$(fingerprint "$3")" || exit 1
  if [ "$1" = same ]; then
    [ "$first" = "$second" ] && return 0
  else
    [ "$first" != "$second" ] && return 0
  fi
  printf 'Expected %s fingerprints for "%s" and "%s"\n' "$@" >&2
  exit 1
}

check_pair different 'missing snapshot 2026-03-01T09:12:13Z' 'missing snapshot 2026-03-01T10:12:13Z'
check_pair same 'stale (12m old)' 'stale (13m old)'
check_pair different 'stale 12 minutes ago' 'stale 1 hour ago'
check_pair different 'blocked at 2026-02-09T01:02:03Z' 'blocked at 2026-02-10T03:22:08.012+02:00'
check_pair different 'reason at=1700000000' 'reason at=1700000010'
check_pair different 'reason at=1700000000' 'reason since=1700000000'
check_pair different 'failed record 1234567890' 'failed record 1234567891'
check_pair different 'failed record 1234567890123' 'failed record 1234567890124'
check_pair different 'timeout 12m' 'timeout 15m'
check_pair different 'seat-12m old' 'seat-13m old'
check_pair different 'failed 3 records 12m old' 'failed 4 records 13m old'
check_pair same 'café 1m old, 東京 3m old' 'café 2m old, 東京 4m old'
check_pair different 'timestamp=1700000000123' 'timestamp=1700000004567'
check_pair different 'record 12345678901' 'record 12345678902'
check_pair different 'record 123456789012' 'record 123456789013'
check_pair different 'missing snapshot 2026-03-01T09:12:13.json' 'missing snapshot 2026-03-01T10:12:13.json'
check_pair same 'checked at 2026-02-09T01:02:03Z' 'checked at 2026-02-10T03:22:08.012+02:00'
check_pair different 'checked at 2026-03-01T09:12:13.json' 'checked at 2026-03-01T10:12:13.json'
check_pair different 'stale 12m ago' 'stale 13m ago'
check_pair different 'stale 12 minutes old' 'stale 13 minutes old'
