# Container Codex CLI update

## docker:codex 0.177.3 → 0.177.4

Source: https://github.com/openai/codex/releases/tag/rust-v0.177.4, https://github.com/openai/codex/compare/rust-v0.177.3...rust-v0.177.4 (the release notes list no changes; the compare holds one change, openai/codex#67501, plus the version bump)

- Real app-server initialization, streamed turns, relaunch, and saved-thread resume · test: container/agent-runner/src/providers/codex-live-path.test.ts
- 0.177.4 Composer-prediction forks (`thread/sample` with thread source `composer_predictions`) no longer inherit the source turn's cyber access program, and the prediction-only checks that could reject them (source turn and model match, shared model catalog, auth owner still current) are removed from `thread/sample` and the HTTP and WebSocket request paths (openai/codex#67501). Ordinary turns keep the access program they were started with. No protocol type, config key, flag or default changes · not covered: NanoClaw never calls `thread/sample` or sends a `composer_predictions` thread source; the runner's app-server turns and `codex exec` do not take the removed path
