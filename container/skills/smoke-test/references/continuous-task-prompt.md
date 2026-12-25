# Continuous develop task — coordinator prompt template

Template for the recurring scheduled task registered to the coordinator agent.
Angle-bracket values are deployment configuration; the deployed prompt in the
task row stays short and defers to the group's standing instructions plus this
skill. Register it with `quietStatus: true` and `chatLimit: 8`.

`chatLimit: 1` physically drops the verdict — the contract is the root post,
one reply per browser lane whose evidence became durable, the verdict, and the
fix hand-off, and a budget of 1 cannot carry that. See the posting contract in
the skill; around 8 fits it.

The deterministic pre-task gate has already run. Its JSON is in
`scriptOutput`. Follow the coordinator's standing instructions and read the
`/smoke-test` skill before acting. The outer agent routes/logs/publishes; its one retained
qualified provider-native owner performs all technical analysis, coverage,
checks and preliminary/synthesis. New bounded Codex owners use
`fork_turns: "none"` plus self-contained role/scope/evidence/acceptance context.
Reuse the same available handle across lanes and corrections; follow the
standing recorded-recovery rule when continuity is unavailable.

If `scriptOutput.trigger` is not `develop_build_settled`, do not smoke an
unknown build. Diagnose only the watcher evidence named by the trigger and use
the task's single allowed chat send for one concise
`<coordinator name> — watcher blocked` root in the QA channel, plain words, no log-style tag. A
`gate_misconfigured` trigger names the missing `SMOKE_GATE_*` values in the
deployed wrapper. Do not claim product coverage.

For `develop_build_settled`:

1. Treat `runId`, `sourceSha`, `backendDeploySha`, `frontendDeploySha`,
   `previousCompletedSha`, `devUrl`, and `checkCount` as frozen inputs. Recheck
   all three SHAs immediately before the public root, before each worker starts,
   and when evidence is captured. If any differ, stop workers, void the run as
   `BLOCKED_BUILD_IDENTITY`, close the gate, and do not claim product coverage.
2. Create `<qa-run-root>/<runId>/` (default `/workspace/workgroup/qa-smoke/runs/`) and write the run
   record plus immutable coverage manifest before testing. Use the GitHub
   compare from `previousCompletedSha` to `sourceSha` to identify changed
   surfaces. Default to `audit`; expand to `full` only under the skill's
   escalation rules. Then write the completion contract before dispatch —
   **through the scaffold, never by hand**:

   ```bash
   SMOKE_LANE_ROLE=coordinator \
   bash /app/skills/smoke-test/scripts/smoke-run-scaffold.sh contract \
     <run-dir> <sourceSha> B1:browser:'<title>' S1:source:'<title>' ...
   ```

   A freehand contract drifts from what the barrier validates, and the
   barrier's failure mode is silent — it returns `ready:false` for the run's
   life while the run proceeds on self-discipline. Declare every lane the run
   is committing to; markers land at `markers/<lane-id>.json` and take their
   `sourceSha` and `generation` from the contract, never from the caller.

   Declare **coordinator lanes only**. The barrier does not wait on challenger
   output, so a challenger marker in the required set would stall the run
   forever.
3. Use the task's chat budget for the channel-root message:
   `<coordinator name> — smoke campaign started` (plain words, never a
   log-style tag), then the exact SHA, dev environment, run id, and the
   challenger hand-off as a real @-mention of the challenger's bot username
   with its independent challenge assignment and the instruction to save its own
   findings before it opens recorded evidence and to file when it is called —
   a bare name wakes nobody. Scope
   and lease owner go in the run record, not the post.
   Resolve the browser credential location from the group's standing
   instructions and mounts. Do not print or copy its values, search other agent
   folders, or reset the shared account.
4. Assign all of this side's non-overlapping manifest checks to its same retained
   `qa-smoke-worker` owner. For every user-visible changed surface, exercise
   a connected real-browser journey against the deployed dev frontend and
   capture screenshots, request evidence, console evidence, save/reload
   persistence, failure/boundary behavior, parity/polish, and cleanup. A
   backend-only result cannot clear a user-visible change.
   - **Await the retained owner inside this turn.**
     Never start a background agent and end the turn expecting its notification
     to wake you: background agents live inside the container, and the host
     reaps a scheduled-task container within seconds of the turn going idle, so
     the workers die unrun and the next fire finds no completion markers.
   - If the lanes genuinely cannot finish inside one turn, call
     `continue_work({ task })` before yielding and resume them from durable
     state on the next wake. That is the only follow-up promise the host
     honors — future-tense prose in a work log is not one.
5. Keep candidate findings and worker narration in the canonical run directory.
   Workers write their declared completion markers only after all referenced
   evidence is durable. Before this scheduled turn yields or ends, run:

   ```bash
   bash /app/skills/smoke-test/scripts/smoke-evidence-barrier.sh \
     <qa-run-root>/<runId> lanes
   ```

   Do not continue until it returns `ready:true`. Then call the challenger once
   in the run thread, with a real @-mention: all evidence is in, file within the
   challenger's window (90 minutes unless your deployment sets another), one row
   per check, `unproven` where it didn't get to one. Obtain the same owner's
   `coordinator/preliminary.md` before reading the challenger's disposition. Do not send another chat message from this scheduled turn. The
   challenger writes its independent `challenger/disposition.md` and
   `challenger/challenge.complete.json`, which names this `runId` and
   `sourceSha`, before checking only that
   `coordinator/preliminary.md` exists, then its one thread reply mentioning
   the coordinator wakes the per-thread synthesis session.
6. The per-thread coordinator synthesis session must first run the same
   evidence barrier with phase `synthesis`. If it does not return `ready:true`,
   it must wait for or recover the named missing lane; process state and
   elapsed time do not prove that a worker died. Only after the barrier clears
   may it write `synthesis.json` (the skill's machine-readable verdict files).
   Before a `GO` it asks which checks still need an answer:

   ```bash
   python3 /app/skills/smoke-test/scripts/smoke-campaign-controller.py unanswered \
     <qa-run-root>/<runId>
   ```

   While that names a check, the verdict is not `GO`: the check has no
   `supported` row from the challenger and no closed answer in `gaps`. Then it
   publishes the sole final verdict and closes the gate:

   ```bash
   bash /workspace/agent/smoke-develop-gate.sh finish \
     <sourceSha> <runId> <GO|NO_GO|HUMAN_DECISION|BLOCKED>
   ```
   It must not start a successor campaign itself. The watcher owns debounce,
   build identity, and the next wake.

Never deploy, merge, promote, test production, or let a fixer close its own
fix. The release recommendation is advisory; the release channel and humans
retain ship authority.
