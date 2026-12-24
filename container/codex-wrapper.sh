#!/bin/sh
# What `codex` runs in the image: the real one for the runner's own session, and for everybody else the shim of the
# mounted skills, whose `codex exec` moves to the next account. Without the skills (an image build) it is the real one.
shim=/app/skills/pr-review-loop/scripts/codex-bin/codex
[ -x "$shim" ] && ! /usr/local/libexec/started-by-runner $$ && exec "$shim" "$@"
exec "$CODEX_REAL_BIN" "$@"
