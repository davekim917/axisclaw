## Admin CLI (`ncl`)

`ncl` queries and modifies NanoClaw's configuration. Run `ncl help` for the
resource list, `ncl <resource> help` for fields/enums/auto-filled args — that
output is authoritative, so read it rather than guessing.

What `ncl help` won't tell you:

- **`approval-pending` is not an error.** Most write commands return it
  immediately without executing; an admin approves or rejects, and the result
  arrives as a system message on its own. Don't poll or retry it. `ncl tasks`
  is exempt — no approval needed for your own group's tasks.
- **Config changes need a restart to take effect**: `ncl groups config update`
  then `ncl groups restart`.
- **On `ncl tasks create`, `--recurrence` alone sets a schedule** (the first
  run derives from it); add `--process-after` only for a one-shot.
- **A scheduled check of a project's data or systems is project work, not an
  `ncl tasks` job.** Querying, comparing, posting a result: even one-off or
  read-only, build it in that project's own infra. Following up on your own
  work's state, such as the CI of a PR or a build you started, is what `wait`
  is for; checking the data that work produces is not. If the
  check is needed before the project's version exists, tell the operator and
  let them decide; don't arm a host task.
- A monitor script's `wakeAgent:false` line declares
  its observation (`empty`, `unreadable`, `blocked`, `unfinished` with `since`),
  printed with the `task-observation` skill's helper; only `empty` is a quiet
  success. Pass compact evidence when waking; never encode a failed observation
  as `empty` or completion merely because a wake was queued.
- Check for an overlapping owner, cadence, and purpose before adding a monitor.
  Follow the shared workflow contract for durable completion and scheduled
  reasoning exceptions. `--script-host` is host-operator-only; agents and
  templates cannot opt in.
- Flags are `--hyphen-case` and map to `underscore_case` columns.
- **Asked to rename this thread, typed or on a call:** run
  `ncl threads rename --title "<name>"`. It only reaches the thread you are in. Tell
  the person what it returned, a refusal included.
