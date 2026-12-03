# Container Codex CLI update

## docker:codex 0.170.0 → 0.172.0

Source: https://github.com/openai/codex/releases/tag/rust-v0.171.0 and https://github.com/openai/codex/releases/tag/rust-v0.172.0

- Real app-server initialization, streamed turns, relaunch, and saved-thread resume · test: container/agent-runner/src/providers/codex-live-path.test.ts
- 0.171.0 GPT-6.2 Sol and Astra join the model catalog, with Sol first · not covered: the transport fixture serves its own model catalog
- 0.171.0 The terminal workspace defaults on with searchable documents, images, and subagent transcripts · not covered: terminal workspace
- 0.171.0 The terminal composer supports configurable undo and redo of text and attachments · not covered: terminal composer
- 0.171.0 Noninteractive clients can start or resume through a remote app server · not covered: remote exec transport
- 0.171.0 Terminal commands expose local remote control and pairing · not covered: remote pairing
- 0.171.0 An experimental flag enables MCP-defined terminal status lines · not covered: terminal status lines
- 0.171.0 Terminal thread switching retains drafts, queued input, and interrupted input with their original thread · not covered: terminal input state
- 0.171.0 Changing directories preserves the permission profile · not covered: working-directory changes
- 0.171.0 Late turn completions preserve approvals for newer turns · not covered: overlapping approval events
- 0.171.0 Steering a turn preserves earlier edits in its aggregate diff · not covered: steering and diff aggregation
- 0.171.0 Terminal scrolling, caret position, and redraw dimensions are corrected · not covered: terminal rendering
- 0.171.0 Enterprise MCP sign-in accepts identity providers that omit a refresh token · not covered: enterprise MCP identity
- 0.171.0 Source builds use Rust 1.99.1 · not covered: source toolchain
- 0.171.0 XML dependencies and security advisory exceptions are updated · not covered: standalone CLI dependency internals
- 0.172.0 Terminal search and transcripts can open saved-thread and agent links · not covered: terminal navigation
- 0.172.0 Tab completes supported slash-command arguments · not covered: terminal completions
- 0.172.0 Keyboard shortcuts jump among groups in the agent command center · not covered: terminal navigation
- 0.172.0 Optional stdio MCP servers with cached tools start at first use by default · not covered: MCP lazy startup
- 0.172.0 Connected app tools can select an approval reviewer individually · not covered: app tool approvals
- 0.172.0 App-server setup and sign-in offer Amazon Bedrock Runtime · not covered: Bedrock authentication
- 0.172.0 Noninteractive resume restores saved sandbox settings, working directory, and workspace roots by default · not covered: the transport fixture uses app-server resume
- 0.172.0 Cross-platform remote threads retain workspace and sandbox paths · not covered: cross-platform remote transport
- 0.172.0 Response streams surface provider errors immediately and include API spend-limit scope · not covered: provider error streams
- 0.172.0 Interrupted parent turns retain pending child replies · not covered: child agent interruption
- 0.172.0 Terminal answer choices support page navigation when they overflow the view · not covered: terminal rendering
- 0.172.0 Cloud replies completed after history loads update inline · not covered: Cloud transcript hydration
- 0.172.0 The bundled OpenAI docs skill adds GPT-6.2 migration guidance · not covered: bundled skill content
- 0.172.0 Code Mode uses gRPC for every host connection · not covered: Code Mode transport
- 0.172.0 Python formatting and SDK type generation check dependency hashes · not covered: upstream contributor tooling
