# agy (Antigravity CLI) in the agent image

agy joins the image as the CLI the agy provider will run. No provider selects it yet, so it is installed but nothing
in the fleet executes it. Every behaviour below is new to the fleet.

## docker:agy none → 1.5.16

Source: https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.16

- the binary installs only when its bytes match the asset digest GitHub records for the release, on amd64 and arm64 · not covered: an image build property, checked by `sha256sum -c` in the Dockerfile itself
- the installed binary reports the pinned version · not covered: an image build property, checked by an exact `agy --version` match in the Dockerfile itself
- agy replaces its own binary when an update is available unless `AGY_CLI_DISABLE_AUTO_UPDATE` is set; the image sets it · not covered: nothing runs agy until the provider lands, which brings its live-path test
- a later release bump reads its pinned digests from the GitHub release document · test: src/container-updates.test.ts
- `-r` and `--resume` are new aliases for `--conversation` · not covered: no provider runs agy yet
- user-global skills are discovered in `~/.agents/skills`, with `~/.gemini` skills winning a name collision · not covered: no provider runs agy yet
- model quota refreshes periodically during turns of a minute or longer · not covered: no provider runs agy yet
- Auto mode allows creating or editing files outside the workspace inside a version-controlled repository, or when the change only adds content · not covered: no provider runs agy yet
- `pluginControls.pluginsDisabled` in managed admin settings keeps built-in plugins enabled · not covered: no provider runs agy yet
- `agy acp` forwards subagent permission requests, form prompts and questions to the editor instead of stalling 60 seconds · not covered: the ACP server is not used by this install
- the interactive terminal shows a live step checklist under the status line · not covered: the interactive terminal UI is not used by this install
- the status line times thinking and each running tool separately · not covered: the interactive terminal UI is not used by this install
- full-screen (altscreen) mode keeps the prompt bar anchored at the bottom · not covered: the interactive terminal UI is not used by this install
- failed and timed-out shell commands show a red status dot · not covered: the interactive terminal UI is not used by this install
- the hardware cursor tracks a typed write-in answer, including IME composition · not covered: the interactive terminal UI is not used by this install
- `agy` over SSH on macOS reuses an unlocked login Keychain sign-in · not covered: macOS only
- `/swarm` board wakeups are attributed to `"system"` · not covered: `/swarm` is not used by this install
- Remote Control voice dictation transcribes into the message box · not covered: Remote Control is not used by this install
- voice dictation no longer fails or stalls in long conversations · not covered: voice dictation is not used by this install
- Remote Control opens, plays and downloads media files up to 200 MB · not covered: Remote Control is not used by this install
- Remote Control restores the mobile home screen's scroll position · not covered: Remote Control is not used by this install
