# NanoClaw Agent-Runner Details

Implementation-level details for the agent-runner inside the container. See [architecture.md](architecture.md) for the high-level design.

## Separation of Concerns

The agent-runner has two layers:

1. **Agent-runner core** — owns the poll loop, message formatting, DB reads/writes, MCP tool implementations, routing, status management, media handling. This is NanoClaw-specific and shared across all providers.

2. **Agent provider** — owns the SDK interaction. Takes formatted prompts, pushes them to the SDK, yields events back. `container/agent-runner/src/providers/index.ts` lists the ones this tree registers.

The boundary: the agent-runner decides **what** to send and **what to do** with results. The provider decides **how** to talk to the SDK.

## AgentProvider Interface

Provider-wide settings (MCP servers, env, additional directories, model, effort,
assistant name) are passed to the provider **constructor** via `ProviderOptions`, not
per query. `QueryInput` carries only what changes turn to turn: the prompt, the
continuation token to resume, the working directory, and system context to inject.

```typescript
interface AgentProvider {
  /** True if the SDK handles slash commands natively and wants them passed
   *  through raw. When false, the poll-loop formats them like any chat message. */
  readonly supportsNativeSlashCommands: boolean;

  /** Register shared memory through the provider's native session-start mechanism. */
  registerMemorySessionHook(hook: MemorySessionHookRegistration): void;

  /** Optional. Called after each completed exchange so providers whose harness
   *  keeps no on-disk transcript can persist it themselves. Claude (the SDK
   *  writes its own .jsonl) omits this. */
  onExchangeComplete?(exchange: ProviderExchange): void;

  /** Start a new query. Returns a handle for streaming input and output. */
  query(input: QueryInput): AgentQuery;

  /** True if the error means the stored continuation is invalid (missing
   *  transcript, unknown session) and should be cleared. */
  isSessionInvalid(err: unknown): boolean;

  /** Optional pre-resume maintenance: given the stored continuation, return a
   *  reason string to drop it and start fresh (e.g. transcript too large/old to
   *  cold-resume before the host idle ceiling), or null to keep resuming. */
  maybeRotateContinuation?(continuation: string, cwd: string): string | null;
}

interface ProviderOptions {
  assistantName?: string;
  mcpServers?: Record<string, McpServerConfig>;
  env?: Record<string, string | undefined>;
  additionalDirectories?: string[];
  model?: string; // alias (sonnet/opus/haiku) or full model ID
  effort?: string; // low | medium | high | xhigh | max
}

interface QueryInput {
  /** Initial prompt, already formatted by the agent-runner into a string. */
  prompt: string;

  /** Opaque continuation token from a previous query. The provider decides
   *  what it means (session ID, thread ID, or nothing). */
  continuation?: string;

  /** Working directory inside the container. */
  cwd: string;

  /** System context to inject; the provider translates it into whatever its
   *  SDK expects (preset append, full system prompt, per-turn injection). */
  systemContext?: { instructions?: string };
}

interface McpServerConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
}

interface AgentQuery {
  /** Push a follow-up message into the active query. */
  push(message: string): void;

  /** Signal that no more input will be sent. */
  end(): void;

  /** Output event stream. */
  events: AsyncIterable<ProviderEvent>;

  /** Force-stop the query (e.g., container shutting down). */
  abort(): void;
}

type ProviderEvent =
  | { type: 'init'; continuation: string }
  | { type: 'result'; text: string | null; isError?: boolean }
  | { type: 'error'; message: string; retryable: boolean; classification?: string }
  | { type: 'progress'; message: string }
  | { type: 'activity' };
```

### What the interface does NOT include

- **Message formatting** — the agent-runner formats messages before passing to the provider. The provider receives a ready-to-send prompt string.
- **Hooks** — Claude-specific. The Claude provider registers hooks internally (PreToolUse, PostToolUse, PreCompact, SessionStart). Other providers don't need them.
- **Tool allowlists** — Claude uses `allowedTools` + `disallowedTools`. Other SDKs use their own equivalents. Each provider configures this internally.
- **Session persistence** — the agent-runner stores one opaque `continuation` token per provider (see [Session Resume](#session-resume)) and passes it back as `QueryInput.continuation`. What it means is provider-private; Claude persists its own `.jsonl` transcript on disk keyed by the continuation (session ID).
- **Sandbox configuration** — provider-specific. Each provider configures its own sandbox internally.

### Provider event semantics

- **`init`** — emitted once per query when the provider establishes or resumes a session. The agent-runner captures `continuation` and persists it for future resume.
- **`result`** — emitted when the agent produces a complete response. May be emitted multiple times per query (e.g., Claude's multi-turn with subagents). `isError` is set when the SDK flagged the turn as an error (e.g. a non-retryable billing error) so the poll-loop still surfaces the text instead of dropping it. The agent-runner writes each result to messages_out.
- **`error`** — emitted on failure. `retryable` indicates whether the agent-runner should retry. `classification` is optional detail (e.g., 'quota').
- **`progress`** — optional, for logging. The agent-runner logs these but doesn't act on them.
- **`activity`** — a liveness signal. Providers MUST yield it on every underlying SDK event (tool call, thinking, partial message) so the poll-loop's idle timer stays honest during long tool runs.

## Provider Implementations

The Codex section below shows the shape of the provider interface; the provider's own source is the authority.

### Claude Provider

Wraps `@anthropic-ai/claude-agent-sdk`'s `query()`.

The provider takes its settings (`mcpServers`, `env`, `additionalDirectories`,
`model`, `effort`, `assistantName`) in its constructor via `ProviderOptions`; `query()`
only reads the per-turn `QueryInput`.

```typescript
class ClaudeProvider implements AgentProvider {
  readonly supportsNativeSlashCommands = true;
  // ...constructor stores options.mcpServers, .env, .additionalDirectories,
  //    .model, .effort, .assistantName...

  query(input: QueryInput): AgentQuery {
    const stream = new MessageStream(); // AsyncIterable<SDKUserMessage>
    stream.push(input.prompt);

    const sdkResult = sdkQuery({
      prompt: stream,
      options: {
        cwd: input.cwd,
        additionalDirectories: this.additionalDirectories,
        resume: input.continuation,
        pathToClaudeCodeExecutable: '/pnpm/claude',
        systemPrompt: input.systemContext?.instructions
          ? { type: 'preset', preset: 'claude_code', append: input.systemContext.instructions }
          : undefined,
        // No explicit `allowedTools` list — `allowedTools` is an auto-allow
        // list, not an include-filter, and this query already runs under
        // `bypassPermissions`, so every tool the SDK surfaces (including
        // any registered MCP server's tools) is open by default.
        // `disallowedTools` is the only thing that narrows the surface.
        disallowedTools: SDK_DISALLOWED_TOOLS,
        env: this.env,
        model: this.model,
        effort: this.effort,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        settingSources: ['project', 'user', 'local'],
        mcpServers: this.mcpServers,
        hooks: {
          PreToolUse: [{ hooks: [preToolUseHook] }],
          PostToolUse: [{ hooks: [postToolUseHook] }],
          PostToolUseFailure: [{ hooks: [postToolUseHook] }],
          PreCompact: [{ hooks: [createPreCompactHook(this.assistantName)] }],
          SessionStart: [{ matcher: 'compact', hooks: this.compactionContext.map(createCompactionContextHook) }],
        },
      },
    });

    let aborted = false;
    return {
      push: (msg) => stream.push(msg),
      end: () => stream.end(),
      // Abort doesn't call into the SDK — it flips a flag the event generator
      // checks and ends the input stream so the query drains and stops.
      abort: () => {
        aborted = true;
        stream.end();
      },
      events: translateEvents(sdkResult, () => aborted),
    };
  }
}
```

`translateEvents` is an async generator that yields `{ type: 'activity' }` for **every**
SDK message (so the idle timer stays honest) and maps recognized messages to `ProviderEvent`:

- `system`/`init` → `{ type: 'init', continuation: session_id }`
- `result` → `{ type: 'result', text, isError }` — `text` is `result.result`, or the joined `result.errors[]` on error subtypes (billing/quota), so the notice still reaches the user; `refused` is set from `stop_reason: "refusal"`. An error result with `api_error_status: 529` is thrown as `transient_overload` instead, so the poll-loop waits and retries
- `system`/`model_refusal_fallback` → `{ type: 'model_fallback', from, to }` when the session itself moved to another model after a safety refusal; the poll-loop tells the person once. The thread stays on that model until its next query
- `system`/`api_retry` → `{ type: 'error', retryable: true }`
- `system`/`rate_limit_event` → `{ type: 'error', retryable: false, classification: 'quota' }`
- `system`/`compact_boundary` → `{ type: 'activity' }`, and an entry in the turn's `context.compactions`. Never a `result`: that made the agent send its last message again
- `system`/`task_notification` → `{ type: 'progress', message }`
- when the `aborted` flag is set → the generator returns immediately

**Claude-specific behavior inside the provider:**

- `MessageStream` for async iterable input (push-based follow-ups)
- Resume via the SDK `resume` option keyed on the stored `continuation` (the SDK session ID) — no separate resume-at cursor
- **Changed instructions on resume**: the CLI replays the system prompt a session started with, so a new `append` alone never reaches a resumed session. `query()` compares the current instructions with what the session was last told (`told_instructions:claude` in `session_state`) and puts a difference ahead of the next prompt that is not a slash command: the whole text when the rules changed, only the Active Runtime block when just the model or effort did. OpenCode 2 uses the same helper for its Active Runtime block
- No explicit `allowedTools` list — enumerating one only risks silently dropping a new SDK built-in the next time the CLI adds one, and the query already runs under `bypassPermissions`, so every tool the SDK surfaces (including any registered MCP server's tools) is open by default; `SDK_DISALLOWED_TOOLS` blocks SDK builtins that collide with NanoClaw's own scheduling/interaction model (CronCreate/Delete/List, ScheduleWakeup, AskUserQuestion, Enter/ExitPlanMode, Enter/ExitWorktree)
- **PreToolUse hook** records the current tool + its declared timeout to `container_state` (so the host sweep widens its stuck tolerance while a long Bash runs) and, as defense-in-depth, blocks any `SDK_DISALLOWED_TOOLS` call that slips through. It does **not** sanitize bash env vars — there is no such hook.
- **PostToolUse / PostToolUseFailure** hooks clear the in-flight tool
- **Credential ring**: every Claude caller in a container reads its slots through `providers/claude-credential-ring.ts`, so the rotation set is the group's own set and nothing else. A refused token reaches the provider as an error `result` (`is_error`, `api_error_status: 401`), never as a thrown error. Under OAuth the provider skips that slot for the container's life and rethrows so `poll-loop` rotates and retries the turn; a durable continuation retries in place the same way. Each rotation off a refused token records it in `session_state` with the time it is usable again, and a respawn starts on the first slot whose token is not still held there and that the host has not marked spent (see [provider-fallback.md](provider-fallback.md#claude-skipping-a-slot-whose-account-is-spent)). A lone token, API-key auth and a ring that has refused every slot still end in the plain error result. Sub-agents and the CLI's side calls share the parent's process and token, so the parent's next call carries the failure.
- **Credentials in container shells**: a container's shell can use every provider's credentials, whatever provider it runs on (agy's is a file: [agy-login.md](agy-login.md)). The Claude logins are not in its environment: `index.ts` takes them out of `process.env` before the first script or CLI starts, and only the Claude provider gets them. `claude -p` works from every shell: `/pnpm/claude` is `container/claude-review-wrapper.sh`, which asks the runner for an account over a local socket (`container/agent-runner/src/cli/account-service.ts`) and starts the real CLI on it, with no other Claude credential in its environment. The answer comes from `container/agent-runner/src/providers/claude-accounts.ts`, which the runner's own session uses too: the slots in their order, those that refused a call last until their reset. When the API refuses an account before any inference (limit reached, plan ended, login refused), the launcher moves to the next one, and the runner remembers the refusal in session state and reports a spent account to the host. A run that did work is never replayed. Where there is no runner to ask (an image check), the CLI signs in with what its environment holds. A headless run starts cold: it gets its folder and its prompt, the memory hook stays silent for it, and the runner's own MCP server, which a Codex, agy or OpenCode CLI reads from the config of the agent that started it, offers it no tool. Every Claude an agent starts runs under the command guard ([isolation-model.md](isolation-model.md)). A headless run may start another, and that one may not: the launchers of all four CLIs count the levels in `NANOCLAW_HEADLESS_DEPTH` and refuse the third (`container/agent-runner/src/cli/headless-depth.ts`), so a run that starts itself cannot fill the container. `codex exec` moves through the Codex accounts the same way ([provider-fallback.md](provider-fallback.md#codex-an-agents-own-codex-exec)). Headless OpenCode is `opencode run|models` (`container/agent-runner/src/providers/opencode2-headless.ts`): each call starts its own OpenCode 2 server under the container's managed policy at `/etc/opencode`, with fresh state, the gateway placeholder key and the runner's request hook; a bare `opencode2` keeps none of these. An `opencode2` container has the runner's own policy; the host stages a headless one for other providers, except for a wiki actor or a group that excludes the workflow guard. A staging failure is logged as an error and never stops the spawn. Where there is no policy, or the workgroup has no OpenCode key, the launcher refuses with one line, and `opencode available` says so in advance. Beyond that, our Claude and OpenCode children strip only `MCP_HEADER_ONLY_SECRET_VARS`; Codex children strip nothing (pre-existing, tracked separately) — see `container/agent-runner/src/providers/secret-env.ts`
- **Resource telemetry** samples cgroup v2 `memory.current`, `memory.peak`, `memory.max`, and `memory.events` every 15 seconds into `container_state`; the host sweep logs increases in `oom_kill`
- **PreCompact** hook archives the transcript to `conversations/` before compaction
- **SessionStart** hook (`compact`) puts the memory index, capabilities, destinations and live task list back inside a main-thread compaction (`registerCompactionContext`), so the next request has them. On Codex the image's own hook chain does it (`container/codex-system/hooks.json`, `codex-hooks/cli.ts SessionStart`), for the main thread of the runner's own session only: Codex starts no such hook for a sub-agent, and a headless run gets nothing. A hook that fails is logged on the host as a warning; a part that can't be read (a broken task list, a missing index) is only said to the agent, as on Claude. The Codex provider reports the compaction as `compacted` with `restored`, which only advances the memory epoch. A provider without such a hook emits `compacted` instead and the poll-loop pushes the same text as a prompt; on Claude that prompt can become a turn of its own and an extra message to the person
- `maybeRotateContinuation` drops an oversized/aged transcript (default caps 12 MB / 14 days, both operator-overridable) so a cold container isn't killed reloading days of `.jsonl` before the host idle ceiling. The first prompt after it opens with a reset notice and a recap of the thread; `isSessionInvalid` clears a continuation whose transcript is gone
- `additionalDirectories` for multi-directory access

### Codex Provider

Codex publishes a `CodexItem` operation to `container_state` while one or more
native items are active. This extends the host sweep ceiling from 30 minutes to
a bounded hour during silent subagent/tool work; completion, failure, provider
cleanup, and replacement-container startup all clear the state.

Wraps `@openai/codex-sdk`.

```typescript
class CodexProvider implements AgentProvider {
  query(input: QueryInput): AgentQuery {
    const codex = new Codex(this.buildOptions(input));
    const thread = input.continuation
      ? codex.resumeThread(input.continuation, this.threadOptions(input))
      : codex.startThread(this.threadOptions(input));

    const abortController = new AbortController();
    let pendingFollowUp: string | null = null;

    return {
      push: (msg) => {
        // Codex doesn't support streaming input.
        // Store the follow-up and abort the current turn.
        pendingFollowUp = msg;
        abortController.abort();
      },
      end: () => {
        /* no-op — Codex turns end naturally */
      },
      abort: () => abortController.abort(),
      events: this.run(thread, input.prompt, abortController, () => pendingFollowUp),
    };
  }

  private async *run(thread, prompt, abortController, getPendingFollowUp): AsyncIterable<ProviderEvent> {
    let currentPrompt = prompt;

    while (true) {
      try {
        const streamed = await thread.runStreamed(currentPrompt, {
          signal: abortController.signal,
        });

        let continuation: string | undefined;
        let resultText = '';

        for await (const event of streamed.events) {
          if (event.type === 'thread.started') {
            continuation = event.thread_id;
            yield { type: 'init', continuation };
          }
          if (event.type === 'item.completed' && event.item.type === 'agent_message') {
            resultText = event.item.text || resultText;
          }
          if (event.type === 'turn.failed') {
            yield { type: 'error', message: event.error.message, retryable: false };
            return;
          }
        }

        yield { type: 'result', text: resultText || null };

        // Check if a follow-up was queued during this turn
        const followUp = getPendingFollowUp();
        if (followUp) {
          currentPrompt = followUp;
          // Reset for next iteration
          continue;
        }

        return;
      } catch (err) {
        if (abortController.signal.aborted && getPendingFollowUp()) {
          // Aborted because of follow-up — restart with new prompt
          currentPrompt = getPendingFollowUp();
          abortController = new AbortController();
          continue;
        }
        throw err;
      }
    }
  }
}
```

**Codex-specific behavior inside the provider:**

- `developer_instructions` for system prompt (loaded from CLAUDE.md)
- `git init` in workspace (Codex requires a git repo)
- Abort+restart pattern for follow-up messages
- `sandboxMode`, `approvalPolicy`, `networkAccessEnabled` from env vars
- Conversation archiving (Codex doesn't have PreCompact)

### OpenCode Provider

`opencode2` (`container/agent-runner/src/providers/opencode2.ts`) drives a private `opencode2 serve` with `@opencode/client` over authenticated loopback HTTP and SSE. The host writes its models, tool policy, MCP servers and plugins into a read-only config at `/etc/opencode` (`src/providers/opencode2.ts`). Sessions resume by ID, follow-ups are pushed into the running session, and spend goes through a journal in the runner database. Design and limits: [the OpenCode 2 plan](specs/opencode-2-migration/plan.md).

## Agent-Runner Core

Everything below is handled by the agent-runner, not the provider.

### Poll Loop

```
┌─────────────────────────────────────────┐
│                                         │
│  1. Query messages_in for pending rows  │
│     WHERE status = 'pending'            │
│     AND (process_after IS NULL          │
│          OR process_after <= now())     │
│                                         │
│  2. If rows found:                      │
│     a. Set status = 'processing'        │
│     b. Format messages by kind          │
│     c. Strip routing fields             │
│     d. Call provider.query(prompt)      │
│     e. Process provider events          │
│     f. Write results to messages_out    │
│     g. Set status = 'completed'         │
│                                         │
│  3. While query is active:              │
│     - Continue polling messages_in      │
│     - New messages → provider.push()    │
│                                         │
│  4. When query finishes:                │
│     - Back to step 1                    │
│     - If no messages, sleep + re-poll   │
│                                         │
└─────────────────────────────────────────┘
```

**Concurrent polling during active query:** While the provider is running a query, the agent-runner continues polling messages_in on a short interval (~500ms). New pending messages are formatted and pushed into the active query via `provider.push()`. This lets follow-up messages arrive while the agent is processing — Claude handles this natively, Codex/OpenCode handle it via abort+restart internally.

**Idle behavior:** When no messages are pending and no query is active, the agent-runner sleeps briefly (1s) and re-polls. The container stays warm until the host kills it (idle timeout).

**Idle detection exceptions:** The container should NOT be considered idle when:

- An `ask_user_question` tool call is pending (waiting for user response in messages_in)
- The agent is actively working (tool calls in progress, subagents running)

The agent-runner signals "busy" status to the host. The mechanism for this is provider-specific — for Claude, the query AsyncGenerator is still yielding events. For others, the agent-runner can write a heartbeat or status indicator to the session DB that the host checks before killing.

**Durable work continuation.** Immediate follow-through is explicit tool state, not parsed prose. `continue_work({task})` stores a versioned task in `session_state.work_continuation`; `cancel_continuation()` removes it. A result is tied to the continuation ID whose prompt launched it, so completion cannot erase a replacement queued during that work. The runner starts queued work only after the current result was delivered and the prompt FIFO is empty; already-arrived user input therefore runs first and may cancel the task. A running row records the runner ID, preventing the same process from injecting it twice, while a fresh process may recover it. Real inbound resets the chain and recovery counters without silently deleting the task. Clean completion compare-clears the matching ID; errors or a stream ending without that result requeue it. Plain future-tense text and `NEXT:` have no control effect. The chain cap is 50. The host authorizes up to two recovery attempts before spawn. The host counts launches against each unclaimed authorization in the same write that marks its container running. It counts both direct launches and launches from the memory queue. Waiting for admission costs nothing. The sweep spaces retries at least ten minutes apart. The fifth launch exhausts the budget. If that runner leaves the work unclaimed, the host stops retrying it and saves the session and task in a separate central alert before any later launch. The sweep retries delivery even if new work replaces the continuation. Successful delivery clears the alert’s task text and keeps a receipt. Chat work parks for real input when those attempts run out. In an isolated task session, a scheduled fire cannot rearm a spent claim. The sweep (while stopped) or runner ends and logs that claim or work whose recorded source row is gone. The runner checks again before claiming a queued continuation, including during an open query. A live attempt keeps its conversation. Time offline never consumes an authorized retry.

**Reaped with work only on disk.** Ending a turn while "waiting on CI" without `continue_work` leaves nothing to resume, and the 15-minute chat idle reap kills the container. The reap is not delayed. Instead the runner snapshots every checkout under `/workspace/worktrees` before its first turn (changed paths with a status/blob/stat identity, and the unpushed commits of every local branch) and, at each turn end, writes `session_state.worktree_in_flight`: the paths that are new or changed against that snapshot (deletions included) and the unpushed commits it did not start with, per checkout, bounded and best-effort (a failure or a spent time budget clears the record; submodule changes are not tracked). When the reap fires, the host reads that record; if it is non-empty and stamped at or after the killed container started (the instant in its name, which survives a host restart's adoption), it queues a deferred `reap-respawn-<spawn ms>` wake naming each checkout, its branch, the pushed upstream head and up to 20 changed files, and the fresh container must post done / lost / next — the same contract as a ceiling respawn, capped at two since the last real inbound and parked with the other recovery wakes when a continuation budget is spent. The host never runs git on container-writable checkouts. Gated by `NANOCLAW_SELF_HEAL` like the other self-heal wakes. `container/agent-runner/src/worktree-in-flight.ts`, `src/modules/sweep-continuation/reap-respawn.ts` **Killed with the task list unfinished.** Three parts keep a killed session's list truthful and wake only a session that is really stopped. (1) `update_task_list` items take a fourth status, `waiting`, with `waiting_on` naming who or what the agent cannot move the item without; it renders as `◷ … (waiting on …)`, and a list whose open items are all waiting carries `waiting on …` instead of `stopped` in its interrupted label. (2) When a container is killed, `settleTaskListOnKill` replaces the runner's label only with the one thing the host knows for certain (`armedWaitAt`, `src/task-list-host.ts`): `paused · next check <time in the group's timezone>` when the agent armed a `wait` that has not come due; otherwise the runner's own label stands, as it does for a closed or archived session. An unanswered card is not labelled: whether it holds up an item is the agent's to say, so "waiting on a person" is said only by the agent marking items `waiting`. Answering a card after its container was killed still takes effect: a module approval runs its action on the host, which needs no container, and a `request_choice` answer, a module approval's reject (a gate's included) and a stored secret are written to the session as a triggering message that the host wakes a fresh container to read. Three answers wake nothing: an `ask_user_question` click (see that tool below); an approve on a gate filed by a container the host knows is gone (`filedByEarlierContainer`), which runs nothing and closes the card as declined; and a OneCLI credential answer, which goes to the gateway, not to a session. The host never labels a list as resuming: whether a pending row will run is decided by the sweep and by the runner's own selector, which the host cannot import, so it is not forecast. A label the host composes is host literals and host-formatted times only, `todos as of <time>` included, rendered from the record's `updatedAt`; nothing the container wrote sits under a state the host vouches for. The list therefore reads `stopped` for the interval before a queued wake resumes it. (3) The reap wake above takes a second kind of evidence: a `session_state.task_list` record that is open, was last touched during the killed container's life and has an item that is neither done nor `waiting` (a status the host does not know counts as owed). It applies to three kills and no others (an allowlist: the chat idle reap, an absolute-ceiling kill, after that path's own wake decision, and the `provider_unavailable` kill, where the row is written after the old container exits and before the fallback respawn is requested; like every such row it is not triggering until the sweep's due admission, so the fallback container takes it within a sweep interval, not on its first poll). A task session is never woken this way: its series fires again by itself. The wake is withheld only on a fact read directly, never on a reading of what is pending, because a wrongly withheld wake strands the work and a redundant one costs a single capped turn: the ceiling branch reported queuing its own wake for this kill, or, when the list is the only evidence, a `work_continuation` is saved (the sweep resumes it while it has recovery budget; with the budget spent the session stays stopped until another inbound, as it did before the list counted), the agent armed a `wait` that has not come due (`getNextScheduledWakeAt`, keyed on the id prefix and system kind the `wait` action writes), or the session cannot take a wake. Work recorded only on disk has no other path back, so nothing stored withholds its wake: with worktree evidence the chat idle reap accepts the same records, decides the same way and, when the list adds nothing, writes the same note as it did before the list counted. An open card does not withhold either: the woken agent marks the items it holds up `waiting`, after which there is no evidence and no further wake. A due message, a claimed batch, an acknowledged trigger and any other future row do not withhold it, so a wake can arrive beside a message that was already going to wake the session. The note names up to five items and asks for each to be marked done, done now, scheduled with `wait`/`continue_work`, or marked `waiting`; a message is required only when work was lost or an ask was never made, unless worktree evidence is also present. The `wait` fact is the same one the label reads. Every decision logs one `Kill follow-up decided` line with `killReason`, `evidence` and `outcome`.

### Message Formatting

The agent-runner transforms messages_in rows into a prompt string. The provider receives a ready-to-send string — it doesn't know about message kinds or routing.

**Routing field stripping:** `platform_id`, `channel_type`, `thread_id` are never included in the prompt. They're stored as context for writing messages_out.

Every kind renders to a single self-contained XML element. The `id` attribute is the
message's `seq` (the agent-facing message ID it passes to `edit_message` / `add_reaction`).
The `from` attribute is the origin destination name (resolved from the routing fields via
the destination map), so the agent always knows where a message came from — routing fields
themselves are never shown.

- **`chat`** — one `<message>` per row:

  ```xml
  <message id="5" from="family" sender="John" time="Jan 1, 10:00 AM">Check this PR</message>
  ```

  A reply carries a `reply_to` attribute and an inline `<quoted_message from="…">…</quoted_message>`.

  A message routed from genuine platform ingress also carries `platform_msg_id="…"`
  (e.g. a Slack `ts`) so the agent can cite the exact message it answered; it is
  absent on host notes, system rows, spawn envelopes, and any message this host
  itself synthesized (the CLI admin transport, Discord slash commands, `ncl
  messaging-groups send`, CLI's own "plain chat") — the field is host-only,
  stamped only from `main.ts`'s `onInbound` for non-CLI adapters, and stripped
  from every other write (`src/host-origin.ts` `PLATFORM_MSG_ID_FIELD`).

- **`chat-sdk`** — same `<message>` shape, fields extracted from the serialized Chat SDK
  message. Attachments are appended inline: `[image: screenshot.png — saved to /workspace/…]`
  or `[image: screenshot.png (https://signed-url…)]`. Images/PDFs that Claude handles
  natively are also passed as content blocks (see Media Handling below).

- **`task`** — a `<task>` element, script output first when present:

  ```xml
  <task from="scheduler" time="Jan 1, 9:00 AM" current_time="Thursday, January 1, 2026 at 9:01 AM">Script output:
  {"data": …}

  Instructions:
  Review open PRs</task>
  ```

  `time` is the occurrence's scheduled slot — `scheduled_for`, falling back to
  `process_after` and then the row's creation timestamp for rows written before
  that column existed. This matters for a recurring series: the successor row is
  inserted the moment the previous run completes, so its creation timestamp
  belongs to the PREVIOUS occurrence.

  `scheduled_for` rather than `process_after` because the two diverge under a
  retry. A crashed provider turn is put behind a retry deadline by rewriting
  `process_after`, which is a "don't touch me until", not a new slot — reading
  it here told the agent a 9:00 run was scheduled for 11:47, and anything
  date-windowed or idempotent keyed off that time lost its occurrence identity
  across the retry. See [db-session.md §2.1](db-session.md).

  `current_time` is generated when the task reaches the agent, so relative
  instructions such as "today" stay correct after a pause, a delayed run, a
  host restart, or a ceiling respawn. Both render in the agent group's
  timezone.

- **`webhook`** — a `<webhook>` element wrapping the JSON payload:

  ```xml
  <webhook from="github" source="github" event="pull_request">{"action": "opened", …}</webhook>
  ```

- **`system`** — host action result, rendered as `<system_response>`:
  ```xml
  <system_response from="host" action="create_agent" status="success">{"agent_group_id": "ag-456"}</system_response>
  ```

**Batch formatting:** All pending messages are combined into one prompt. The prompt opens
with a self-closing `<context timezone="<IANA>" />` header (so the agent interprets every
timestamp — and every time it schedules — in the user's zone), then the chat messages
concatenated as consecutive `<message>` blocks, then any task/webhook/system elements,
joined by blank lines:

```xml
<context timezone="America/Los_Angeles" />
<message id="2" from="family" sender="John" time="10:00">Check this PR</message>
<message id="4" from="family" sender="Jane" time="10:01">Already on it</message>
```

There is **no** outer `<messages>` envelope — an earlier revision wrapped multi-message
batches that way, but the Claude Agent SDK answered the wrapped shape with a synthetic
"No response requested." stub instead of calling the API (#2555). Dropping the wrapper made
the single-message path just the N=1 case of the same concatenation.

**Command detection:** Messages starting with `/` are checked against a command list. Recognized commands bypass formatting and are passed raw to the provider (for Claude's slash command handling) or intercepted by the agent-runner (for NanoClaw-level commands like session reset). Only a message addressed to this agent is a command, and one that opens with a file path isn't. While a turn answers a person, `/clear` and `/kill` stop it. Any other command waits until the turn and its background work are done, then opens a query of its own. A dispatched scheduled task is stopped only by `/kill` or a person's message; `/clear` waits for it too.

### Routing

When the agent-runner picks up messages_in rows, it captures the routing fields from the batch:

```typescript
interface RoutingContext {
  platformId: string | null;
  channelType: string | null;
  threadId: string | null;
  inReplyTo: string | null; // messages_in.id of the triggering message
}
```

When writing messages_out (either from provider results or MCP tool calls), the agent-runner copies this routing context by default. The agent never sees routing fields — it just produces text. The routing is implicit: "respond to whoever sent the message."

MCP tools that target a named destination (`send_message` / `send_file` with a `to`
argument) resolve routing through the session's destination map instead of the default
reply context — including agent-to-agent sends, which are just a `to` pointing at an
`agent`-type destination.

### Status Management

`inbound.db` is a read-only mount inside the container, so the agent-runner never writes
`messages_in`. It tracks processing status in the `processing_ack` table in the
container-owned `outbound.db`; the host reads `processing_ack` and mirrors completion
back onto `messages_in.status`.

```
processing_ack: (no row) → processing → completed
```

- **Pick up:** `INSERT OR REPLACE INTO processing_ack (message_id, status, status_changed) VALUES (?, 'processing', now())` for each claimed row (`markProcessing`). Pending queries skip any row already present in `processing_ack`.
- **Complete:** same upsert with `status = 'completed'` (`markCompleted`). Every consumed batch ends here — error outcomes included. On a provider error the poll-loop writes an error **chat message** to `messages_out` (so the user sees it), then still acks the batch completed; errors surface as messages, not as an ack status. (A `markFailed` helper exists in `messages-in.ts` but currently has no callers.)
- The host's `syncProcessingAcks` mirrors acked ids onto `messages_in.status = 'completed'`. Its stale/retry policy is driven off the `.heartbeat` file mtime and the `processing_ack` claim timestamps. On startup the agent-runner clears leftover `processing` acks (crash recovery) so orphaned claims re-process.

### MCP Tools

The agent-runner runs an MCP server (stdio) that exposes NanoClaw tools to the agent. The
tool modules use the same two-DB connection layer as the rest of the runner
(`container/agent-runner/src/db/connection.ts`): they read the host-written `inbound.db`
at `/workspace/inbound.db` **read-only** (destinations, session routing, question
responses, task lists) and write to the container-owned `outbound.db` at
`/workspace/outbound.db`. There is no shared single-file connection and no WAL — both files
are `journal_mode=DELETE` because WAL's memory-mapped `-shm` file does not stay coherent
across the VirtioFS host↔container mount.

#### send_message

Send a chat message to a named destination. Agents address destinations by name, never by
raw platform/channel/thread IDs — the destination map (`destinations` table in `inbound.db`,
written by the host) resolves the name to routing fields.

```typescript
{
  name: 'send_message',
  params: {
    text: string,    // message content (required)
    to?: string,     // destination name (e.g. "family", "worker-1").
                     // Optional when the agent has exactly one destination.
    thread_key?: string, // stable incident/topic id — see "Keyed threads" below
    continue_thread?: string, // with thread_key: an existing thread the key adopts — see "Keyed threads"
  }
}
```

Implementation: `resolveRouting(to)` looks up the destination. With no `to`, it defaults to
the session's own reply routing (`session_routing`); if the destination resolves to the same
channel the session is bound to, the session's `thread_id` is preserved so the reply lands
in-thread, otherwise `thread_id` is null. A send that carries `continue_thread` never inherits
the session's thread, so a session bound to one thread can post into another thread of its own
channel. The tool then writes a `messages_out` row with
`kind: 'chat'` and content `{ text }` (`{ text, threadKey }` when a `thread_key` was given),
and returns the new `seq` as the message id.

##### Keyed threads

`thread_key` names the incident or topic a post belongs to. The runner trims it and refuses
anything over 128 characters or outside `[A-Za-z0-9._:-]` (first character alphanumeric);
the host re-checks the same rule and delivers a row with a malformed key as if it had none.

On the host (`deliverMessage`, `src/delivery.ts`), a row with a `threadKey` and no explicit
`thread_id` looks the key up in `thread_key_anchors`, keyed by (agent group, resolved
messaging group — so the adapter instance counts — key):

- **Found** → post under `<platform_id>:<anchor message id>`, and bump `last_used_at`. No day
  rotation, so an incident that spans midnight stays in one thread.
- **Not found**, or unused for 30 days → post at root and record the returned message id
  (for an oversize post, the bridge returns the first chunk's id). Recording also prunes
  every key unused for 30 days.
- **Threaded post fails** → post at root; the record is replaced by the new root, dropped if
  the root post returned no id, and kept if the root post threw too.
- Bookkeeping writes after a post has landed are logged on failure, never thrown, so a
  database hiccup can't make delivery re-post the message.

On Discord a report's thread opens on the first post under the anchor and hides after 24 hours
of inactivity. A workstream's opens on the root post itself and gets 1 week, because until a
thread exists the channel's thread list does not show the work. A post is a workstream when it
is keyed and either has `purpose: "handoff"` (the opening post of the work, sent before any
dispatch) or comes from a dispatched work session (`ncl tasks dispatch`). A key alone is not
enough: report series such as dbt alerts post their own keys. A dispatch given `--thread-key`
runs in the key's thread session, so replies there reach the work, and a session with its own
room never runs a task row and a person's message in one query
([keyed-task-dispatch.md](keyed-task-dispatch.md#work-bound-to-a-keyed-thread)).

`continue_thread` (content `continueThread`, runner-validated only together with `thread_key`)
lets the **not found** case adopt an existing thread instead of opening a new root: the
encoded id `search_threads` prints, a bare thread id, or a Discord/Slack link. The row is
container-written, so the host (`src/continue-thread.ts`) resolves it against the
destination's own `platform_id` and adopts it only when it has already seen that thread on
the resolved messaging group — a session bound to (messaging group, thread), or an archived
message on the same `channel_type` + `platform_id` in it. Adopted → post there and record the
thread as the key's anchor, so later posts under the key follow it. Unconfirmed → a warn log
and the ordinary root post. A live anchor always wins and the argument is ignored.

A keyed post takes precedence over both unkeyed anchors — the rolling per-session day anchor
for task sessions (`task_thread_anchors`, rotated by `anchorRotationKey` in
`src/db/task-thread-anchors.ts`, opt-out `ncl tasks … --thread-anchor false`) and the
in-memory per-turn anchor — and neither reads nor writes them. Edits and reactions carrying a
key (`edit_message`/`add_reaction` accept the same optional `thread_key`) follow the same rule as under the day anchor: the anchor message itself is addressed at
root, anything else through the thread, and nothing is recorded. Keying on the agent group
rather than the session means a task session closed by the spent-session GC and recreated
keeps its open incidents. The archive stores every anchored post (keyed, day, or turn) under
the thread it landed in, so `read_thread` finds it. Posts under one key are serialized
in-process, so two sessions can't both open the same new key. Otherwise unkeyed rows behave
as before.

How long a thread a task session's posts open stays visible after its last message is the
series' `ncl tasks update --id <series> --thread-hide 1h|1d|3d|1w` (`""` clears it), stored in
the task content beside `threadAnchor`. Unset, a Discord bot thread hides after a day and a
workstream thread (a keyed handoff or dispatched work) after a week. Only Discord threads hide;
Slack ignores the setting.

A watcher mints the key from something that changes when the incident does — e.g.
`<job>-<first failing run of the current failure streak>`, so a recovery followed by a new
failure naturally yields a new key and a new top-level post.

#### send_file

Send a file to a named destination (same destination model as `send_message`).

```typescript
{
  name: 'send_file',
  params: {
    path: string,          // file path (relative to /workspace/agent/ or absolute) (required)
    to?: string,           // destination name; optional if the agent has one destination
    text?: string,         // optional accompanying message
    filename?: string,     // display name (default: basename of path)
    thread_key?: string,   // as send_message
    continue_thread?: string, // as send_message
  }
}
```

Implementation:

1. Resolve routing via `resolveRouting(to)` (as `send_message`)
2. Generate a message ID and create `/workspace/outbox/{messageId}/`
3. Copy the file into that outbox directory
4. Write a `messages_out` row (`kind: 'chat'`) with content `{ text, files: [filename] }` (plus `threadKey` and `continueThread` when given)

#### send_card

Post a display card: a native Slack or Discord message built from a json-render spec.

```typescript
{
  name: 'send_card',
  params: {
    spec: { root: string, elements: Record<string, { type, props, children }> },
    fallbackText: string, // required: what search, history, the mobile app and the terminal show
  }
}
```

Implementation: refuse when the session has no conversation (a task session with no routing), else write a `messages_out` row (`kind: 'chat-sdk'`, content `{ type: 'card', spec, fallbackText }`) in the current conversation and wait up to 30 s for the host's verdict. The host checks the spec against the catalog in `src/channels/card-spec.ts` and the target platform's caps; on Slack it also renders the card with the converter the adapter posts with and refuses what Slack would refuse, drop or show as text, or cut from a Text, Field or subtitle. A title, button label or alt text past its cap is shortened with an ellipsis. On Discord the card is a Components V2 message: a Table goes out as monospaced text in a code block, and a Chart as a PNG the host draws (`src/channels/card-chart.ts`) and uploads with the message. It refuses a line break or a code fence in a Table cell, which would break that text, more than 10 Charts, a Chart when the host has no font to label it, and what Discord would reject: more than 4,000 characters of text, more than 40 components, an Image alt over 1,024 characters, a link button label over 80 characters or a URL over 512. Both platforms left-align every Table column, and the guide says `align` is ignored. Only the root element may be a Card. A rejected spec posts nothing, and the tool returns every issue so the agent can fix the spec and call again. A posted card is archived as its fallback text. The catalog leaves out `Button`, because a click back to the agent belongs to `request_choice`. The tool description is generated from that catalog (`pnpm card-guide:generate`, `container/agent-runner/src/mcp-tools/card-guide.generated.ts`).

#### ask_user_question

Send an interactive question and wait for the user's response. This is a **blocking tool call** — the tool doesn't return until the user responds.

```typescript
{
  name: 'ask_user_question',
  params: {
    title: string,         // short card title, e.g. "Confirm deletion"
    question: string,
    options: (string | { label: string; selectedLabel?: string; value?: string })[],
    timeout?: number,      // seconds (default: 300)
  }
}
```

Implementation:

1. Generate a `questionId` and normalize each option to `{ label, selectedLabel, value }`
2. Write a `messages_out` row with `kind: 'chat-sdk'` and content `{ type: 'ask_question', questionId, title, question, options }`
3. Poll `inbound.db` (read-only) for a pending `messages_in` row whose content carries the matching `questionId` (`findQuestionResponse`), skipping any already in `processing_ack`
4. When found, `markCompleted` the response row (a `processing_ack` write in `outbound.db`) and return its `selectedOption` as the tool result
5. If the deadline passes, return a timeout error as the tool result

The agent's execution is paused at this tool call. The provider's query keeps running (Claude holds the tool call open). The agent-runner polls for the response in a separate loop.

Only that waiting call can read the answer. A click after the call has returned (its timeout) or after its container stopped reaches no one: the host writes it as a non-triggering `system` row, which no turn's prompt includes, and wakes nothing (`src/modules/interactive/index.ts`). An answer that may come later belongs to `request_choice`.

#### request_choice

Post a card of buttons and return immediately. Unlike `ask_user_question` this is **not** blocking: the answer arrives later as a chat message, possibly after the container has exited.

```typescript
{
  name: 'request_choice',
  params: {
    title: string,
    question: string,
    options: { label: string; value: string; style?: 'primary' | 'danger' | 'default' }[], // 1..10, unique values
    to?: string,          // channel destination name; the card posts top-level there
    key?: string,         // ≤128 of [A-Za-z0-9._:-]; a newer card with the same key supersedes this one
    approvers?: string[], // namespaced user ids; narrows who may answer to these owners/admins (the install owner always may)
  }
}
```

Implementation:

1. Validate, generate a `choiceId`, and write a `messages_out` row with `kind: 'system'` and content `{ action: 'request_choice', choiceId, title, question, options, key?, approvers?, to?, channelType?, platformId? }`. With `to`, the container resolves the destination name into routing; without it, the session must have a conversation (a task session must pass `to`). A system row never counts against the chat budget, so a muted task can post a card. Return the `choiceId`
2. On the host, `src/modules/interactive/choice.ts` refuses `approvers` that are not owners/admins of the agent group, refuses a `choiceId` that already has a pending approval (any agent group), re-authorizes `to` routing with the same destination check an outbound message gets, and opens an approvals-backed card (`pending_approvals`, no expiry): in the session's own thread, or top-level in the destination. With a `key`, the group's older open card under that key is then retired (edited to "Superseded by a newer ask", row removed)
   Any card the approvals primitive posts into a group conversation (`deliveryTarget: 'thread'`: this card, the bash/destructive gates) then gets one DM, best-effort and never awaited by the post: a copy of the card itself (same approval id, title, question and buttons), then "This is a copy of <message link>; answering it anywhere closes it everywhere." If the copy cannot be posted, the DM is the link alone: "Your call is needed: <title> — <message link>". It is sent to the session's latest platform-flagged human (`chat-sdk`, `author.isBot === false`) when that person can answer the card, otherwise to the first reachable user who can (the same rule a click meets), with a line naming who asked; a session with no human on record (a scheduled run, only bots) sends it to that first reachable answerer with no such line. No pointer DM for a card already in a DM, an admin-DM card, or a card that already has a recorded copy. Every other person who can answer the card (the same click rule, so the owner on most named cards, never on a post-as-person card) then gets the same copy, one per person and only in the card's own Slack team: an owner's rows on other platforms are not linked as one person, and a non-Slack bot can span tenants, so a non-Slack card gets no copies. Those copies go out whatever happened to the first DM, after an approvals-channel post too, each only if that person can still answer the card at that moment. A copy is recorded only while the card is open; one that lands while an answer holds the card waits for it, and is kept if the card opens again and closed otherwise. An admin-DM card and a OneCLI credential card get those copies too, beside the first reachable approver's DM. `copyToOtherAnswerers`. The copy is recorded on the approval row (`card_copies`), and a click counts on the card or on a recorded copy matched by channel, conversation and message id together, so a card an agent posts with the same approval id still counts for nothing. The same authority check applies to both. Every edit of the card (an answer, a rejection, an expiry) goes to the card and each copy, and a copy recorded after the card was answered is closed when it lands. `src/modules/approvals/card-pointer.ts`, `card-copies.ts`
3. The bridge does not edit the card on click (`src/answer-cards.ts`). Only a user with admin privilege on the agent group (and on the `approvers` list, if one was given) can answer; any other click changes nothing. The first authorized click wins; once its answer is delivered the host edits the card to "✅ label — name". A click whose answer cannot be delivered leaves the card open
4. The answer is written by `notifyAgent` into the session a typed reply in the card's thread would reach (resolved as the router does, created if absent), falling back to the asking session when the card's channel is not wired to the agent group, and that session is woken: `choice_response choice_id=<id> approval_id=<aid> value=<v> label=<l> user_id=<channel:handle> user_name=<name>` (fixed key order, each value percent-encoded). Anyone can type that line, and a host note can echo text it was sent, so the agent acts on it only inside a message marked `origin="host"` AND `event="choice_response"`: the host strips the host-only `origin` and `event` content fields from every inbound write except `notifyAgent`'s (`WriteSessionMessageOptions.hostOrigin`), only the choice relay sets `event`, and the runner renders both attributes from those fields alone

#### edit_message

Edit a previously sent message.

```typescript
{
  name: 'edit_message',
  params: {
    messageId: string,     // integer ID as shown to the agent
    text: string,          // new content
  }
}
```

Implementation: write a `messages_out` row with `operation: 'edit'`, the message ID, and new text.

#### add_reaction

Add an emoji reaction to a message.

```typescript
{
  name: 'add_reaction',
  params: {
    messageId: string,     // integer ID as shown to the agent
    emoji: string,         // emoji name (e.g., 'thumbs_up')
  }
}
```

Implementation: write a `messages_out` row with `operation: 'reaction'`.

#### Agent-to-agent sends (no dedicated tool)

There is no `send_to_agent` tool. Agents and channels share one destination namespace, so
messaging another agent is just `send_message(to="<agent-name>")` where the named
destination is of type `agent`. `resolveRouting` maps it to a `messages_out` row with
`channel_type: 'agent'` and `platform_id` set to the target agent group id; the host
validates the send and routes it into the target session's `inbound.db`.

#### ncl tasks

Schedule, inspect, and modify one-shot or recurring tasks.

```bash
ncl tasks create --prompt "..." --process-after "2026-01-15T09:00:00" --recurrence "0 9 * * *"
ncl tasks list
ncl tasks update <series_id> --prompt "..."
ncl tasks cancel <series_id>
```

Implementation: the host writes `messages_in` task rows into the agent group's system session (`thread_id = system:tasks`). The host sweep wakes that system-session container when a task is due. The task agent chooses its destination at fire time by emitting `<message to="name">...</message>` or using `send_message`.

Each scheduled fire starts a fresh provider conversation (the `/clear` reset without its notice); only the continuation resets, never the session row or its `thread_id`. A thread-bound series (`--thread` / `--thread-id`) starts fresh too — the thread is where it posts, not a conversation it resumes. A fire resumes the stored conversation when its series is marked `--continuous`, a keyed `ncl tasks dispatch` event, or a retry of an interrupted fire (`tries > 0`); or while the session still holds a live `continue_work` or a pending `wait` wake, so that work resumes in the conversation that set it; or when a non-task row shares its batch. `wait` wakes and `continue_work` resumes are not scheduled fires. Keep a series' state in files; mark it `--continuous` only if a fire relies on what earlier fires said. `container/agent-runner/src/fresh-context-task.ts`

#### create_agent

Create a long-lived companion sub-agent. The `name` becomes a destination the creating
agent can address. (There is no `register_agent_group` tool — this replaced it.)

```typescript
{
  name: 'create_agent',
  params: {
    name: string,           // human-readable name; also the destination name (required)
    instructions?: string,  // CLAUDE.md content for the new agent (role, personality)
  }
}
```

Implementation: fire-and-forget. Writes a `messages_out` row with `kind: 'system'`,
`action: 'create_agent'`, `requestId`, `name`, and `instructions`. The container is
untrusted and does not gate itself; the host authorizes by CLI scope — trusted owner groups
(scope `global`) create directly, confined groups require admin approval
(`src/modules/agent-to-agent/create-agent.ts`) — then creates the entity rows and notifies
the agent via a chat message when the agent is ready.

#### Self-modification: install_packages, add_mcp_server

Two fire-and-forget system-action tools let an agent extend its own runtime (both require
admin approval, applied host-side):

- **`install_packages`** — `{ apt?: string[], npm?: string[], reason?: string }`. Package
  names are validated at the tool boundary and re-validated on the host. On approval the
  host rebuilds the per-agent image and restarts the container.
- **`add_mcp_server`** — `{ name, command, args?, env? }`. Wires an existing third-party MCP
  server into the agent's `container.json`; on approval the host updates the config and
  restarts (no rebuild — Bun runs the TS directly).

Both write a `messages_out` row with `kind: 'system'` and the matching `action`, then return
immediately; the host notifies the agent when approval resolves.

#### Guard-coverage boundary: the destructive classifier sees Bash only

The shared destructive-command classifier (`block-destructive-core.ts`, consumed by the
Claude PreToolUse hook, codex-guard, opencode-guard, and the pre-task script classifier)
evaluates **Bash command strings only**. Calls made through MCP tools are never string-
classified — an MCP server that can delete data executes on its own authority once wired.

This is a deliberate boundary, not a gap to patch with string matching: MCP tools are
**trusted by registration, not by call**. The enforcement point is `add_mcp_server` being
HOLD-gated (admin approval per server, above) plus the review of what each approved server
can do — so approve a server for what its _worst_ tool can do, not its typical use. Adding
per-call classification of MCP arguments would give false safety: arguments are opaque
JSON with server-specific semantics, and a classifier that can't see meaning can't gate it.

### Media Handling

#### Inbound (messages_in → agent prompt)

The agent-runner inspects attachments in chat/chat-sdk messages and handles them based on type and provider capability:

**Provider-native content blocks:**

| Type                                      | Claude                        | Codex / OpenCode |
| ----------------------------------------- | ----------------------------- | ---------------- |
| Images (JPEG, PNG, GIF, WebP)             | Native image content block    | Save to disk     |
| PDFs                                      | Native document content block | Save to disk     |
| Audio                                     | Native audio content block    | Save to disk     |
| Other files (code, data, video, archives) | Save to disk                  | Save to disk     |

**"Save to disk"** means: download to `/workspace/downloads/{messageId}/`, reference in the prompt text:

```
<message sender="John" time="10:00">
  Check this spreadsheet
  [file available at: /workspace/downloads/msg-123/data.xlsx]
</message>
```

The agent can use tools (Read, Bash) to access saved files.

For channels where direct download isn't possible (e.g., WhatsApp buffered streams), the channel adapter serves the media via a local URL. The agent-runner downloads from that URL.

**Content block construction (Claude):** The agent-runner builds multi-part `MessageParam` content: `[{ type: 'image', source: { type: 'base64', media_type, data } }, { type: 'text', text: '...' }]`. The prompt passed to the provider is not a plain string in this case — the `QueryInput.prompt` field needs to support structured content for Claude. The provider's `query()` method handles the format-specific construction.

**Content block construction (Codex/OpenCode):** Everything is text. File references are inlined in the prompt string. The provider receives a plain string prompt.

#### Outbound (agent → messages_out)

Handled via the `send_file` MCP tool (see above). The agent explicitly decides to send a file — the agent-runner doesn't scan output for file references.

### Pre-Agent Scripts (Tasks)

For `task` kind messages with a `script` field in the content:

1. Agent-runner writes the script to a temp file
2. Executes with `bash` (timeout: `NANOCLAW_TASK_SCRIPT_TIMEOUT_MS`, default 120s — the flat 30s it replaced killed a working 56s watcher script into an auto-pause; host path shares the same knob via `config.TASK_SCRIPT_TIMEOUT_MS`)
3. Parses last line of stdout as JSON: `{ wakeAgent: boolean, data?: unknown }`
4. If `wakeAgent === false`: mark message as completed, don't invoke the provider
5. If `wakeAgent === true`: enrich the prompt with script output, then invoke the provider

### Transcript Archiving

The agent-runner archives conversation transcripts before context compaction. For Claude, this is handled via the PreCompact hook (provider-internal). For other providers that don't have hooks, the agent-runner archives after each query completes based on the provider's output.

Archive location: `/workspace/agent/conversations/{date}-{summary}.md`

### Session Resume

The agent-runner tracks a single opaque `continuation` token per provider:

- Captured from `ProviderEvent { type: 'init', continuation }` and persisted to the
  `session_state` table in `outbound.db` under the key `continuation:<provider>` (keyed per
  provider because a continuation is provider-private — a Claude session id is meaningless to
  another provider).
- Passed back as `QueryInput.continuation` on the next query. For Claude that becomes the
  SDK `resume` option; the SDK reloads its on-disk `.jsonl` transcript for that session id.

Because it lives in the session folder's `outbound.db`, the continuation survives container
teardown and restart — a fresh container reads it back and resumes. `/clear` deletes the row
to start a clean session. Before resuming, `maybeRotateContinuation` may archive and drop an
oversized/aged transcript (so a cold container isn't killed reloading it), and
`isSessionInvalid` clears a continuation whose backing transcript has gone missing.

### Container Startup

The agent-runner receives configuration via:

- **`container.json`:** The provider name, model, assistant name, MCP servers, and other NanoClaw config are read from `/workspace/agent/container.json` (materialized by the host from the `container_configs` table), not from environment variables. See `container/agent-runner/src/config.ts`.
- **Environment variables:** provider-specific vars only (API keys, model overrides), `TZ`.
- **Fixed mount paths:** Host-written `inbound.db` (read-only) at `/workspace/inbound.db` and container-owned `outbound.db` at `/workspace/outbound.db`. Agent group folder at `/workspace/agent/`. System prompt from `/workspace/agent/CLAUDE.md` and `/workspace/global/CLAUDE.md`.

The agent-runner reads config, creates the provider, and enters the poll loop. No stdin, no initial prompt — messages are already in the session DB.

### Provider Factory

```typescript
type ProviderName = 'claude' | string;

function createProvider(name: ProviderName, config: ProviderConfig): AgentProvider {
  // Trunk registers 'claude'; additional providers self-register when installed via skills.
  const factory = providerRegistry.get(name);
  if (!factory) throw new Error(`Unknown provider: ${name}`);
  return factory(config);
}
```

The provider name comes from the `provider` key in `/workspace/agent/container.json` (defaulting to `'claude'`), which the host materializes from the `container_configs` table — set it with `ncl groups config update --provider`. It is not an environment variable.

`ProviderConfig` contains provider-specific settings (API keys, model overrides, etc.) passed via environment variables — not via the interface. Each provider reads what it needs from `env`.

## A Model Switch Drops the Sticky Effort

An action that sets or clears the session's sticky model (chat or voice `-m`, `-m ''`, `change_model`, and the runner
retiring a pin whose model is out of quota) also sets the
sticky effort: to the effort the same action carries, or, when it carries none, to nothing, so the next turn runs the
group or channel default, else the model's default (`switchStickyModel`,
`container/agent-runner/src/modules/mailbox/session-state.ts`, one transaction). Nothing else decides it: not the
stored model, the batch, or ultracode, so applying the same rows again after a restart lands in the same state. By
design, repeating `-m` on a thread already pinned to that model resets the effort unless the message also carries
`-e`. Rows apply in order, so `-e low` then `-m fable` ends at fable's default. `-m` never touches the ultracode
flag. Task pins and pure task wakes are untouched. The reply's status line shows the model and effort in force.

## Status Subtext

A long-lived thread drifts: `-m`/`-e` were set twenty turns ago and nobody remembers what took
effect. Every reply an agent posts **into its own conversation** carries a small, de-emphasized
line naming what produced it:

```
opus-5 · xhigh · 142k context
```

**What it is made of.** `container/agent-runner/src/turn-status.ts` holds three facts and renders
them; missing parts are simply omitted. Model and effort both come from the provider's RESOLVED
values — `modelInForce` and `AgentQuery.resolvedEffort` — never from what the turn requested. For
model that is because an unpinned turn requests nothing. For effort the stakes are higher:
`querySettings.effort` is user intent only (`applyFlagBatch`'s stated contract), so a group
carrying its effort in `container.json` requests nothing and the line would show no effort at
all, and an effort the resolved model cannot support is clamped away by the provider, so the line
would name a level the turn never ran at. `resolvedEffort` is a REQUIRED field on `AgentQuery`
for the same reason `resolvedModel` is — an optional one is a forgettable one — and `null` is a
real answer meaning "this turn runs with no effort setting". `ultracode` displaces the effort level it forces, because printing `xhigh`
would hide the orchestration half of that setting.

**Which subagents are counted.** When subagents worked for the message being answered, the line ends with
their count, for example `3 subagents: 2x sonnet-5, haiku-4-5`. The count begins when a new message is taken
up (`publishReplyRoute` in poll-loop), not at a `result`: Claude folds a message pushed into a running
turn into that turn, so a busy thread can go hours without one. A subagent from an earlier message counts
again once it does something. A `wait` wake, a retry or a continuation keeps the count of the message it
carries on, as long as the container lives and no other message came in between.

**Where the context figure comes from.** Each provider reports a finished number rather than raw
fields, because the arithmetic is provider-specific and getting it wrong is silent:

| Provider | Source | Occupancy |
|---|---|---|
| Claude | assistant message `usage` | `input + cache_read + cache_creation` — Anthropic's three prompt counters are **disjoint** |
| Codex | `thread/tokenUsage/updated` → `last` | `totalTokens`, which is Codex's own `tokens_in_context_window()`. `cachedInputTokens` is a **subset** of `inputTokens` here, so summing them double-counts |
| OpenCode | assistant `message.updated`, turn session only | `input + cache.read + cache.write` — disjoint, like Anthropic |

It is a LATEST-WINS reading of the most recent request, never a per-turn delta. This is why it
does **not** ride `TurnUsageInfo`: that seam's numbers go through `toTurnDelta`, and context
occupancy is an absolute reading that must not be differenced.

**Whose voice gets stamped.** One decision function, `stampStatusSubtext`
(`container/agent-runner/src/turn-status.ts`), called through `withStatusSubtext` at each call site
that writes agent-composed text: `sendToDestination` and `deliverErrorResult` (poll-loop), and
`send_message`, `send_file` and `edit_message` (`mcp-tools/core.ts`). Not inside `writeMessageOut`:
`db/messages-out.ts` is a byte-identical upstream shim, and a marker on the row could not reach the
mailbox anyway. `send_message` is *the* reply path on a default install (outcome reporting is on
unless a group disables it), and it runs in the MCP subprocess, so the turn's state rides a
persisted session-state snapshot rather than module memory.

Two gates, both of which must pass. The row must be marked `agentReply`, an explicit opt-in, because
`kind: 'chat'` is broader than "text the agent composed": the runner posts its own `/clear` notice
as chat, and no turn authored that. A `send_file` row is marked when it carries a caption, since
the caption is agent text and is often the whole report with the file attached; a bare file is not.
And the destination must resolve to the session's own conversation, so a cross-destination send (a
sibling agent's DM, another channel, or a message the operator asked the agent to relay on their
behalf) goes out clean. `add_reaction` and the runner's own infra notices are never stamped.

*Known gap, accepted:* "post in THIS thread, as me" resolves to the origin and is stamped. No
routing fact distinguishes it from a normal reply. A suppress flag on the sending tool was
rejected as the worse failure: an agent that forgets to pass it stamps the operator's words.

**Rendering is per platform and opt-in.** An adapter declares `renderSubtext` on its bridge
config; one that does not gets no subtext at all, because a full-size line of telemetry under
every reply is worse than no line.

- **Slack** — a Block Kit `context` block. A Slack message carries either `markdown_text` **or**
  `blocks`, never both, so `src/channels/slack-subtext.ts` wraps the adapter's Web client and
  rewrites the finished payload into `[{type:'markdown'}, {type:'context'}]`. It wraps the client
  rather than `postMessage` so the adapter's mention resolution and emoji normalization still
  run. A drift guard in `slack-subtext.test.ts` fails if the vendored adapter renames either seam.
- **Discord** — `-# ` at line start (Discord's native subtext). Ordinary message markdown, so no
  payload surgery.

The bridge reserves the footer's room *before* splitting an oversize reply, so an appended footer
cannot push the final chunk past the platform's cap, and stamps the last chunk only.

**Opting out.** On for every group by default. `ncl groups config update --id <group> --status-subtext off`
writes `"statusSubtext": false` into that group's `container.json` (no DB projection — nothing on
the host reads it) and takes effect at the next restart. Turning it back `on` erases the key
rather than writing `true`, so only a deliberate opt-out is ever recorded. A config the runner
cannot read fails **closed**: the flag exists so a group can ask for silence, and honouring that
ask is what matters when we cannot tell which group we are.

## Agent-Runner Properties

- MCP server is a separate Node process spawned by the provider (via `mcpServers` config)
- The MCP server binary is shared across providers — same tools, same DB access
- CLAUDE.md loading (global + per-group) — agent-runner reads and passes as `systemPrompt`
- Additional directories discovery (`/workspace/extra/*`)
- Logging via stderr (`[agent-runner] ...`)

## Container restart and kill follow-up

`ncl groups restart --id <group-id> [--rebuild] [--message <text>]`. With `--message` the host writes an `on_wake` row and respawns via `onExit`. Without one, a host call requests a wake on exit only for sessions with due mailbox work, and an in-container call just stops the calling session, leaving the next wake to normal routing or the sweep (which can also resume a saved continuation). From the host it restarts the group's active sessions that have a running container or a pending adoption, skipping non-active sessions even when their container still runs; in-container, `--id` auto-fills, only the calling session restarts, and `--rebuild` is refused (`install_packages` rebuilds by itself). `wait` wakes in-thread, same session; a task from `ncl tasks create` runs in its own task session, though a keyed dispatch can run in the existing thread session. Whether a scheduled fire starts a fresh conversation is decided in `container/agent-runner/src/fresh-context-task.ts`.

**`on_wake` closes a race**: only picked up on a fresh container's *first* poll, so a dying container still in its SIGTERM grace period can't steal it — `killContainer`'s `onExit` guarantees the old process is gone first. **Ceiling kills are accounted for publicly**: the 30-min idle ceiling (`ABSOLUTE_CEILING_MS`) killing resumable work queues a deferred `ceiling-respawn-*` wake; the fresh container must post done/lost/next (narration is never recovery evidence), capped at `WORK_CONTINUATION_RESUME_MAX_ATTEMPTS` (2) — `decideCeilingFollowUp` in `src/host-sweep.ts`. The 15-min chat idle reap and the ceiling hold off only while `heldAwakeUntilMs` (`src/modules/sweep-container-health/held-awake.ts`: an awaited approval gate, an open live preview) says so; while wakes are queued for memory, an idle chat container is ended before its 15 minutes, longest idle first and only if that starts a queued wake, unless one of those holds, a turn, claim, due row, saved continuation, undelivered runner row, a `wait` due within 15 minutes or unfinished or unreadable recorded work applies, or its provider does not report background work (`handOverIdleSlots`, `src/modules/sweep-idle-reap/index.ts`); before either idle stop of a container this host spawned, the host looks once more and closes the session's inbox in the same transaction (`closeInboxIf`; not when the reap owes unfinished work a wake), the runner takes no row while it is closed, adoption stops such a container instead of taking it over, and only a spawn that proved it gone opens the inbox again (`openInboxForNextContainer`); otherwise the reap stays unconditional, but if the killed container's last turn end recorded uncommitted or unpushed topic-checkout work it made itself (runner-side baseline diff, `container/agent-runner/src/worktree-in-flight.ts`; the host never runs git on those checkouts), it gets a `reap-respawn-*` wake under the same contract and cap. A task list touched during the killed container's life with an item neither done nor `waiting` is second evidence for that wake, which then also follows a ceiling kill that queued nothing and a `provider_unavailable` kill; it is withheld only on a fact (that path's own ceiling wake, or, when the list is the only evidence, a saved continuation or a `wait` not yet due), never on a guess at what a pending row will do, and nothing stored withholds the worktree wake (`followUpKill`, `src/modules/sweep-continuation/reap-respawn.ts`); an armed `wait` alone turns the list's kill label from `stopped` into `paused · next check` (`settleTaskListOnKill`).

Boot stops only a container it cannot adopt — over the memory admission budget, a duplicate for its session, or a session that cannot take a wake — and only those interrupted sessions get a deduped `host-restart-*` note (`src/host-restart-warn.ts`).

## Related Documents

- **[architecture.md](architecture.md)** — High-level architecture (session DB schema, central DB, channel adapters, message flow)
- **[api-details.md](api-details.md)** — Channel adapter interface, message content examples, host delivery logic
