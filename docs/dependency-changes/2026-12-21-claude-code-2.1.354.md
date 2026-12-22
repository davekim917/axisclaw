# Claude Code 2.1.354 and Agent SDK 0.3.354 for Opus 5.6 and Sonnet 5.6

The container CLI moves so the fleet can run Claude Opus 5.6 and Sonnet 5.6: 2.1.353 has neither id in its binary and 2.1.354 adds both. The SDK moves in lockstep. Behaviour changes that reach the runner's headless SDK session (`bypassPermissions`, settings sources project/user/local, local plugins, the SDK hooks it registers, MCP servers passed at query start, subagents, the spawn env from `src/claude-spawn-defaults.ts`) or its `claude -p` wrapper each get a bullet; bug fixes to them are grouped. Terminal UI, IDE, desktop, cloud-session, Remote Control, Code Review, self-hosted runner, gateway, Bedrock/Vertex/Foundry, sandbox, auto-mode and permission-prompt entries do not run in a container.

## docker:claude-code 2.1.353 → 2.1.354

Source: https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md (2.1.354)

- adds Claude Opus 5.6 and Sonnet 5.6 and makes them the CLI's own Opus and Sonnet defaults; the fleet sets both words itself through `ANTHROPIC_DEFAULT_OPUS_MODEL` and `ANTHROPIC_DEFAULT_SONNET_MODEL` · test: src/claude-spawn-defaults.test.ts
- a session started on 5.5 and resumed on 5.6 keeps the system prompt it started with and carries its history; when the API answers "bound to a different conversation", the CLI resends without earlier thinking (not in the changelog, observed on 2.1.354) · test: container/agent-runner/src/providers/claude-live-path.test.ts
- effort starts at `medium` on the 5.6 models and a level or auto-compact window saved for 5.5 does not carry over; the runner sends an effort on every query · test: container/agent-runner/src/providers/claude.spawnEndToEnd.test.ts
- the same entry, for the compaction window: the fleet sends `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in the spawn env · test: src/claude-spawn-defaults.test.ts
- (breaking) Sonnet 5.6 gives an error if `CLAUDE_CODE_EXTRA_BODY` sets thinking to `disabled` or `between_tools`; the runner sends adaptive thinking on every query · not covered: nothing in the repo sets the variable, and no test sets it; the migration doc's Detect step looks for it in groups and settings
- the default Opus now requires 30-day data retention unless the organization is confirmed for zero retention · not covered: an account property; a real Opus 5.6 turn on a subscription login went through
- on Enterprise plans the 5.6 models are off until an admin turns them on · not covered: an account property
- saved 5.5 model picks move to 5.6 · not covered: applies to the CLI's own saved `/model` pick; containers pass the model through the SDK and env
- skills and commands with `model: opus` or `sonnet` no longer fall back to the session's model when only an older version is allowed, and a skill's one-turn `model` no longer sticks after a resume · not covered: model choice inside the CLI
- "conversations on the default model sometimes switching models when the login expired" is fixed · not covered: the runner always names a model
- `claude -p --json-schema` no longer reports success when the content filter stopped the reply (regression in 2.1.353), and returns structured output for an `--agent` with a `tools` list; the wrapper's review form passes `--json-schema` · not covered: needs a filtered reply
- `claude -p` no longer exits before a woken background subagent reports, stops background work after 10 minutes while a wakeup is pending, stays open after background work ends, prints nothing on SIGTERM, or exits 1 when a usage-limit update follows the result; the wrapper returns the CLI's output and exit code unchanged · not covered: no test runs the wrapper with background work
- prompt cache misses after a restart, caused by a chart hint in the system prompt that came and went, are fixed for `claude -p` and SDK sessions · not covered: cache behaviour inside the CLI
- `mcp_tool` hooks retry when their server restarts, managed `PostToolUse` hooks cannot turn a failed call into a success, and `SubagentStop` hooks can no longer block structured output · not covered: the runner registers no `mcp_tool`, managed or `SubagentStop` hook
- `/goal` takes up to 8,000 characters, stops sooner once met, says when only a limit ended it, and no longer starts Claude again after a stop · not covered: the runner sets no goal; a person can type `/goal` in chat, and no test does
- `enforceAvailableModels` keeps the previous default model when the list allows it but not the new one, and `forceLoginOrgUUID` with `forceRemoteSettingsRefresh` stops some sessions whose login belongs to another organization · not covered: the image's managed settings set only `allowManagedModsOnly`
- plugins installed from npm need npm 7 or later · not covered: the runner passes local plugin paths
- @-mentions leave out some symlinks that lead outside the project · not covered: CLI-side; no test mentions a symlink
- remaining entries that reach the headless session are bug fixes with no contract the runner relies on: subagent results and worktree clean-up, "more subagents than can run at once", transcript-save warnings, damaged-image and NUL-byte recovery, Grep/Glob partial-result notes, fast mode staying on, a leftover `.oauth_refresh.lock`, SessionStart hooks on a read-only config folder, `NODE_OPTIONS=--use-system-ca`, memory in long turns · not covered: each needs the failure it fixes reproduced inside the real CLI; the live-path test covers the session end to end (container/agent-runner/src/providers/claude-live-path.test.ts)
- the rest are terminal, IDE, desktop, cloud, Windows, sandbox, auto-mode or third-party-provider changes · not covered: those surfaces do not reach the runner

## @anthropic-ai/claude-agent-sdk 0.3.353 → 0.3.354

Source: https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md (0.3.354)

- parity with Claude Code 2.1.354, which carries Opus 5.6 and Sonnet 5.6 (the CLI entries above) · test: container/agent-runner/src/providers/claude-live-path.test.ts
- `query()` no longer ends before a just-woken background subagent reports; a string prompt no longer stops background work after 10 minutes, except in queries with `hooks` or SDK MCP servers · not covered: the runner passes a message stream and holds the query open itself (`hasBackgroundWork`)
- `outputFormat`, `forkSession`, `promptSuggestions` and `persistSession: false` fixes and changes · not covered: the runner passes none of these options
- `@`-mentions and `ultrathink` were ignored in all but the last of several queued messages when one carried content blocks; now each counts, so a queued chat message containing either word acts on it · not covered: no test queues mixed messages through the real CLI
- `/fast on` after `setModel()` now switches the model · not covered: the runner sends no `/fast` and reopens the query for a new model
- Grep and Glob output carry `stoppedByMessage`, and `timedOut` is also true for an interrupted search · not covered: the runner does not read these tools' results
- `fastMode` in `settings` runs fast on Opus 5.6 on Google Cloud's Agent Platform · not covered: the fleet does not use that platform
