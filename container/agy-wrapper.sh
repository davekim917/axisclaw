#!/bin/sh
# What `agy` runs in the image. These start no agent, so they work where the runner's source is not mounted.
real=/usr/local/libexec/agy
[ $# -eq 1 ] && case $1 in --version | --help | -h | help | changelog | models) exec "$real" "$1" ;; esac
bun /app/src/cli/agy.ts "$@" || exit 2
# exec leaves agy its own stdin, signals and exit code.
exec "$real" "$@"
