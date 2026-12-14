#!/usr/bin/env bash

preflight_failure() {
  local file="$1" rc="$2" timeout="$3" reason digest
  reason="$(awk '/[^[:space:]]/ { last = $0 } END { printf "%s", last }' "$file")" || return 1
  [ -n "$reason" ] || reason="preflight command exited $rc with no output"
  [ "$rc" -ne 124 ] || reason="preflight timed out after ${timeout}s: $reason"

  # An unlabeled timestamp can be the name of a missing snapshot.
  digest="$(
    set -o pipefail
    printf '%s' "$reason" | jq -Rsej '
      def token(pattern; replacement):
        gsub("(?<![\\w./-])(?>" + pattern + ")(?![\\w/-]|\\.[\\w])"; replacement);
      def hm: "(?:[01][0-9]|2[0-3]):[0-5][0-9]";
      token("checked at [0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])[T ]" + hm +
            "(?::[0-5][0-9](?:\\.[0-9]+)?)?(?:Z|[+-](?:[01][0-9]|2[0-3]):?[0-5][0-9])?"; "checked at <timestamp>")
      | token("[0-9]+(?:\\.[0-9]+)?(?:ms|s|m|h|d) old"; "<age> old")
    ' | sha256sum
  )" || return 1
  PREFLIGHT_FINGERPRINT="${digest%% *}"
  PREFLIGHT_REASON="$(printf '%s' "$reason" | jq -Rers '.[:300]')" || return 1
}
