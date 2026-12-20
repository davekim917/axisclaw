---
name: fleet-control
description: Prove what the live fleet does by driving a real turn on a test agent group and reading the records it leaves. Use after every deploy or host restart, after every provider or model switch, and on every "agent X didn't do Y" report, before reading logs. Host session only.
---

# Fleet control

A probe sends a real message into a test agent group's session through the router, waits for the turn and judges it
from the records: routed, reply delivered, `turn_usage` with the expected provider and model, an optional named
tool row, and no 401/403 naming the group. Test groups have folders starting `fleet-probe-`, one per provider, each
wired to its own CLI messaging group, so nothing posts to a chat platform. The probe refuses any other group.

```bash
pnpm exec tsx scripts/fleet-probe.ts --group fleet-probe-codex          # one group; exit 0 pass, 1 fail, 2 could not run
pnpm exec tsx scripts/fleet-probe.ts --all                              # every test group, one after another
pnpm exec tsx scripts/fleet-probe.ts --group fleet-probe-claude --expect-tool schedule_wake \
  --text "Call wait with minutes 1, then reply."                        # also prove a tool wrote its row
```

`ncl fleet-probe` takes the same flags and prints the same verdict; the script only adds the exit code.

## When

- **After a deploy or restart:** the host probes every test group three minutes after boot and writes the result to
  `probes` in `logs/post-deploy-inbound.json`, paging only on a failure. Read it there before probing again. A probe
  answered by a container from before the boot (`containerAtStart: "running"`) proves the old runner, not the new one.
- **After a provider or model switch:** switch the matching test group the same way first, probe it with
  `--expect-model <resolved id>`, and only then switch the real groups.
- **On "agent X didn't do Y":** find the capability in `docs/feature-map/`, probe the test group on X's provider
  with that entry's `--expect-tool` where it has one, then read the records the entry names for X's own session. A
  passing probe and a failing X points at X's config, grants or thread, not the provider or the host.

## Reading a verdict

Each check says what it saw. `reply` failing with quoted text is usually a provider error the agent relayed;
`usage` failing with `seen: none` means no turn completed; `routed` failing means the wiring or an access gate
dropped the message. The reply check proves the host's delivery loop recorded the reply delivered on the CLI channel;
platform delivery is the per-platform verdict in the same report. A failing probe never blocks or rolls back a
deploy: deciding what to do with it is yours.
