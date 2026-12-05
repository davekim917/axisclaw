#!/usr/bin/env bash
# ci-full.yml's coverage inputs, each taken from the attempt its job last ran in; an artifact from any other attempt is
# a different test run, so a missing one fails here instead of being replaced by an older one. <jobs.json> is the jobs
# API's runs/<id>/jobs?filter=all. A rerun lists every job under the new attempt, but a job it did not rerun keeps the
# start and finish times of the attempt that ran it, so the earliest attempt with the latest entry's times is the one.
#
#   ci-full-coverage-inputs.sh host <jobs.json> <reports dir> <blob dir>
#   ci-full-coverage-inputs.sh container <jobs.json> <reports dir> <lcov dir>
#
# <reports dir> holds the downloaded artifacts, one directory per artifact name: host-tests-blob-<shard>-<attempt>
# holding vitest's blob-<shard>-<shards>.json, and container-coverage-<attempt> holding lcov.info.
set -euo pipefail

die() {
  echo "::error title=Coverage inputs::$*"
  exit 1
}

[ "$#" = 4 ] || die "usage: $0 host|container <jobs.json> <reports dir> <dest dir>"
mode=$1 jobs=$2 reports=$3 dest=$4

# One "<name>\t<attempt it ran in>\t<conclusion>" line per job.
ran=$(jq -r 'if .total_count != (.jobs | length) then error("the jobs list is paginated") else . end
  | .jobs | group_by(.name)[]
  | max_by(.run_attempt) as $latest
  | [.[] | select(.started_at == $latest.started_at and .completed_at == $latest.completed_at) | .run_attempt] | min
  | [$latest.name, ., $latest.conclusion] | @tsv' "$jobs") || die "cannot read the jobs in $jobs"

case "$mode" in
  host)
    rows=$(printf '%s\n' "$ran" | sed -nE 's/^host-tests \(([0-9]+)\)\t([0-9]+)\t(.*)$/\1 \2 \3/p')
    [ -n "$rows" ] || die "the jobs API lists no host-tests job"
    shards=$(printf '%s\n' "$rows" | wc -l)
    have=$(printf '%s\n' "$rows" | cut -d' ' -f1 | sort -n | tr '\n' ' ')
    want=$(seq 1 "$shards" | tr '\n' ' ')
    [ "$have" = "$want" ] || die "the host-tests jobs are shards $have; a $shards-shard matrix is $want"
    mkdir -p "$dest"
    while read -r shard attempt conclusion; do
      [ "$conclusion" = success ] || die "host-tests ($shard) ended $conclusion in attempt $attempt"
      blob="$reports/host-tests-blob-$shard-$attempt/blob-$shard-$shards.json"
      [ -f "$blob" ] || die "host-tests ($shard) last ran in attempt $attempt, and $blob is missing"
      cp "$blob" "$dest/"
    done <<<"$rows"
    ;;
  container)
    row=$(printf '%s\n' "$ran" | sed -nE 's/^container-tests\t([0-9]+)\t(.*)$/\1 \2/p')
    [ -n "$row" ] || die "the jobs API lists no container-tests job"
    read -r attempt conclusion <<<"$row"
    [ "$conclusion" = success ] || die "container-tests ended $conclusion in attempt $attempt"
    lcov="$reports/container-coverage-$attempt/lcov.info"
    [ -f "$lcov" ] || die "container-tests last ran in attempt $attempt, and $lcov is missing"
    mkdir -p "$dest"
    cp "$lcov" "$dest/"
    ;;
  *) die "unknown mode $mode" ;;
esac
