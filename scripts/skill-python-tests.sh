#!/usr/bin/env bash
# Runs container skills' Python tests. `all` runs every suite (the nightly);
# `changed` runs only the suites whose paths changed since the merge base with
# origin/main, as scripts/lint-changed.ts reads changes, and every suite when
# this script itself changed. The social-content-studio tests take about five
# minutes of ffmpeg work, too long to run on every PR.
set -euo pipefail

case "${1:-}" in
  all) mode=all ;;
  changed) mode=changed ;;
  *) echo "usage: $0 all|changed" >&2; exit 2 ;;
esac
base=""
if [ "$mode" = changed ]; then
  base="$(git merge-base HEAD origin/main)"
  if ! git diff --quiet "$base" HEAD -- scripts/skill-python-tests.sh; then base=""; fi
fi

# A suite runs when any of its paths changed.
changed() { [ -z "$base" ] || ! git diff --quiet "$base" HEAD -- "$@"; }

ran=0
for dir in container/skills/*/scripts; do
  compgen -G "$dir/test_*.py" >/dev/null || continue
  skill="${dir%/scripts}"
  if ! changed "$skill"; then
    echo "skill-python-tests: $skill unchanged since ${base:0:12}, not run"
    continue
  fi
  echo "skill-python-tests: $skill"
  python3 -I -m unittest discover -s "$dir" -p 'test_*.py'
  ran=$((ran + 1))
done

# smoke-test's *.test.py suites have their own runner, which the nightly shell
# lane already runs as a *.test.sh. smoke_lane_api.py loads agent-browser's
# redactor by path, and the owner-dispatch suite checks ncl.ts's --json output
# against node, so a change to either selects them too.
smoke=container/skills/smoke-test/scripts/smoke-python-suites.test.sh
if [ "$mode" = changed ]; then
  if changed container/skills/smoke-test container/skills/agent-browser/scripts/ab-net-redact.py container/agent-runner/src/cli/ncl.ts; then
    echo "skill-python-tests: $smoke"
    bash "$smoke"
    ran=$((ran + 1))
  else
    echo "skill-python-tests: $smoke unchanged since ${base:0:12}, not run"
  fi
fi
echo "skill-python-tests: $ran suite(s) run"
