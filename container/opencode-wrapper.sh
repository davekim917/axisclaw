#!/bin/sh
# What `opencode` runs in the image: OpenCode 2 on a managed server of its own. There is no login here: the gateway puts
# the workgroup's key on its requests.
exec bun --no-env-file /app/src/providers/opencode2-headless.ts "$@"
