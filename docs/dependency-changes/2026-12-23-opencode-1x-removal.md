# OpenCode 1.x leaves the image and the runner

Every OpenCode group runs OpenCode 2, and nothing in this repo starts the 1.x CLI or its SDK any more. See the [removal inventory](../specs/opencode-2-migration/plan.md).

## docker:opencode, @opencode-ai/sdk 1.18.34 → none

Source: none; the CLI and its SDK are removed, not upgraded.

- a group or session that still names the `opencode` provider is refused at spawn, naming `opencode2`, and never handed to its fallback · test: src/session-claim-spawn.test.ts
- the runner refuses the same name before it builds a provider · test: container/agent-runner/src/providers/contract.test.ts
- the pull request pre-check asks OpenCode 2 alone and exits with its reason when it cannot, instead of running `opencode run` · test: scripts/precheck-opencode.test.ts
- a container no longer has an `opencode` command · not covered: a script an agent wrote for itself that calls it fails with "command not found"; headless OpenCode is `bun /app/src/providers/opencode2-headless.ts run`

Reclassified: @opencode-ai/sdk · removed from the runner
Reclassified: docker:opencode · removed from the image
Reclassified: provider-opencode · its only packages, the 1.x CLI and SDK, leave with it; OpenCode 2 has its own live path, provider-opencode2
