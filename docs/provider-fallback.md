# Provider fallback

What happens when a group's provider account stops answering, and how it comes back.

A group declares its fallback in `container.json`:

```json
"providerFallback": { "provider": "codex", "effort": "medium" }
```

Without that declaration nothing below happens — the outage stays loud, which is
the right answer for a group that never opted in.

## The recovery ladder

A failing turn walks these in order, inside the container, and stops at the first
one that works. Each rung is a different claim about what is broken.

| Rung                   | Claim                                           | What it does                                                                                       |
| ---------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 1. Credential rotation | _this account_ is spent                         | Replays the same batch on the next OAuth slot / API key, around the whole ring                     |
| 2. Model drop          | this _model tier_ is spent, the account is fine | Replays once on the group's configured model, with the pin dropped                                 |
| 3. Provider fallback   | the provider is spent                           | Reports `provider_unavailable`; the host records a window and respawns the session on the fallback |

Rung 2 exists because a provider account's quota is not one pool. Measured
2026-09-21 22:35Z: a group pinned to `claude-fable-5-1[1m]` was rejected on
window `seven_day_overage_included` across all four OAuth slots, and the session
was rerouted to Codex — while two sibling sessions of the same agent group ran
`claude-opus-5[1m]` to completion seconds later on the ordinary `seven_day`
window. The account was never out; only the pinned tier was.

Rung 1 replays the _same_ model on every credential, so a model-scoped window
rejects the entire ring and is indistinguishable from a dead account. Rung 2 is
what tells them apart, and it needs no table of window names: it simply asks the
provider a second question.

The drop is one attempt on one credential, not a second ring pass. If the
group's own configured model is rejected too, the account really is spent and
rung 3 is correct.

**None of this is Claude-specific.** A Codex group pinned to a rate-limited
`gpt-*` model drops to its configured Codex model by the same path before
falling back to Claude.

### Codex: skipping an account that is already spent

A Codex container can only learn that an account is at its quota by starting an
app-server on it, so every fresh container used to start on the primary, read
the wall, and start a second app-server on the next account. Rung 1 now reports
the spent account to the host (`codex_account_exhausted`, with the reset the
app-server measured when it has one), and until then the host tells every
container that mounts that account when its mark ends (`CODEX_RESTING_HOMES`), so
that the container starts on the next one.

The mark is keyed by the container login, so every group shares it. It lasts until the reported reset, at most a week, or an hour when
none was reported; then containers start on the account again, until one of
them finds it still spent and renews the mark. Host-side `codex exec` runs keep
their own marks in the same shape (`codex-exec.sh`, from the usage-limit
message's "try again at" time).
It lives in host memory (`src/codex-accounts.ts`); a host restart forgets
it, which costs one extra app-server start. With every account marked, the
container starts on the primary and the ladder above runs as usual.

### Codex: host sessions on the daemon

A host Codex session that is not a `codex exec` run (an interactive TUI, a Codex
Anderton or worker on the managed app-server daemon) holds its account for its
whole life, so it fails over by resuming its conversation on another account,
not by rerunning a prompt. A rollout carries the whole conversation and no
account binding, so the host's second account lives in `~/.codex-host-secondary`,
a home that shares `~/.codex`'s store:

- `auth.json` links to `~/.codex-secondary/auth.json`. Codex writes a refreshed
  token through the link into its target, so both homes stay on one credential.
  No container mounts either home (see [container logins](#codex-container-logins)).
- `sessions/`, `archived_sessions/` and `thread-writer-locks/` link to
  `~/.codex`'s. A thread resumes under either home with no copy, and the
  shared writer locks make codex itself refuse a second process on one thread
  (`already has an active writer`).
- Its `config.toml` sets `sqlite_home = "/home/ubuntu/.codex"`, so codex keeps
  one thread index, queue and goals for both homes. A per-home index would
  disagree after a `thread/revert`, which repoints only the reverting home's row
  at the new rollout, and that row is what a resume opens.
- It also turns off `background_paginated_rollout_migration` and
  `local_thread_store_compression` (both off by default in codex 0.172), so
  only `~/.codex` may rewrite the shared rollouts.

A home on `~/.codex`'s `sessions/` is used only when its `archived_sessions/`,
`thread-writer-locks/`, `hooks/`, `hooks.json` and `rules/` resolve to
`~/.codex`'s and its `sqlite_home` is `~/.codex`. Otherwise it is refused, naming
the entry: a partial setup lets two processes write one conversation. The check
reads `sqlite_home` as a bare TOML key; a quoted key (`"sqlite_home" = …`) reads
as absent, and the home is refused.

`codex-exec.sh --move-thread <id>` refuses while a codex holds the thread's
writer lock and marks the account the thread last ran on. That is `$CODEX_HOME`,
else the home the thread last opened on through the shim (a record under
`~/.local/state/codex-exec/threads/`, written when it opens, not when a move
names a home), else `~/.codex`. With no record, the move exits 2 and asks for
`CODEX_HOME` when `~/.codex` is marked or a new session has started away from
`~/.codex` since the thread began. It then prints the next
account sharing its `sessions/` that passes the same hook check (run in the
thread's directory, under the options the resume will get) with no unexpired
mark. An account is its `auth.json`, so `~/.codex-host-secondary` and
`~/.codex-secondary` share one mark, and a mark only grows: one with no reset
time keeps a known later reset. `--locate-thread` names the home whose managed
daemon has the thread open (its pid in `app-server-daemon/daemon.pid` holds the
writer lock), `--mark-limited` records a limit a daemon
session found, and `--is-limited` says whether a mark is still live. A usage
limit counts only as codex's own error (its structured kind where the output
carries one, else a message starting "You've hit your usage limit"), never words
a tool printed.

The rotation shim's directory also holds `codex-move <id>`, which does that and
reopens the conversation with `codex resume` under the new home. A thread that
holds a Codex Anderton's role (a codex claim under `~/.claude/anderton/`) is
handed instead to the one agent-anderton install `installed_plugins.json`
records, whose `codex-anderton.sh --move` runs from the claim's repository, so
its claim and watch follow it. It refuses, before marking any account, when
no recorded install has a launcher, more than one does, or it has no `--move`;
when two codex claims name the thread; when a claim file that contains the
thread id cannot be parsed (one that does not is skipped, with a note); when a
claim file cannot be read at all, since it may be the thread's own (rare: it
blocks every move until the file is fixed); and when the claim's root is not
the project that holds it. Without jq a thread moves as before unless a
claim file contains its id. The directory also holds
`codex-accounts`, the same modes under a name agent-anderton finds on PATH: its
watch moves a Codex worker whose turn failed at the limit, once the old daemon
has unloaded it, and reopens the worker's pane on the new home's daemon. A new
interactive session, and `codex resume <id>`, through the shim start on the
`--start-home` account, only ever one on `~/.codex`'s store, never
`~/.codex-secondary`. A resume's hooks are checked in the thread's
saved directory. `codex resume` with no id, `--last` and `--all` stay on the
current account: codex picks among that account's own conversations for them.
`~/.codex` is in the ring too, so a moved session can move back.

### Codex: choosing the host account

`codex-use primary|secondary|status`, in the rotation shim's directory, is the
host's account switch, as `/login` is Claude's: `primary` is `~/.codex`,
`secondary` is `~/.codex-host-secondary`. The choice is one file,
`~/.local/state/codex-exec/account`. Choosing marks no account limited and signs
none in or out. With no file, everything above holds unchanged.

Until it is switched back:

- `codex exec` through the shim, root `-c`, `--enable`, `--disable` and
  `--strict-config` before `exec` included, starts on the chosen account when `CODEX_HOME` is unset or names
  one of the host's accounts (`~/.codex`, `~/.codex-host-secondary`,
  `~/.codex-secondary`). A run from inside a running Codex session (a Codex
  Anderton's or worker's tool shell) inherits that session's home, so it follows
  the switch too. A usage limit still reruns it once on the other account and
  marks the chosen one; the next run starts on the choice again.
- `exec resume` (by id or `--last`) and `exec fork` open on the chosen account
  too. They run once, as before: a usage limit is not rerun. A resume by id that
  succeeds records the account as the thread's home; one that fails drops a
  record naming another home, which no longer holds. A fork records nothing: its
  parent thread did not open there.
- A new interactive session, a bare `app-server` and `codex resume <id>` through
  the shim start on it. So does `--start-home` from any of those homes, so a new
  Codex Anderton or worker (agent-anderton passes its origin home as
  `CODEX_HOME`) starts on the chosen account's daemon. `--start-home` judges
  hooks in its working directory, so a caller runs it where the session will
  open. A usage-limit mark made
  before the choice never overrides it; one the chosen account took since moves
  a new session to the other account while that one is unmarked, as without a
  choice, so a parked worker still fails over. `--move-thread` and `codex-move`
  judge the chosen account's marks the same way.
- Any other `CODEX_HOME` (a probe's scratch home, a container's) still wins.
  Through the shim, an interactive session, an `app-server` and a resume given
  an explicit `CODEX_HOME` start there, so a daemon launched for one home stays
  on it.

A session already running keeps its account: a TUI's or a daemon's own turns
stay on the account it started on for its whole life, with the threads it has
open. A TUI moves to the chosen account at its next `codex resume <id>`. A thread
loaded in a daemon stays there until that daemon unloads it; `codex-move <id>`
still moves one live thread now, and marks the account it leaves.

`codex "<prompt>"` and `codex resume` with no id (`--last`, `--all`, the
picker) stay on `~/.codex`, as they do for marks. A root option `exec` does not
take (`-a`, `--search`, `-m` before `exec`) sends the run straight to codex,
saying so: no rerun and no choice.

All of this needs the rotation shim first on `PATH` in the shell that runs
`codex`. A login profile that prepends the native binary's directory after the
shim's runs every `codex` unwrapped; check with `type -a codex`.

A chosen home is used only as a fallback would be. It must hold an `auth.json`,
pass the shared-store check above, and dispatch every hook `~/.codex` does, in
the run's directory (`-C`/`--cd`'s when given) and under its options. Options
the check cannot reproduce (`-p`/`--profile`, `--add-dir`, an unknown flag)
keep the run off the choice, as they keep it off a fallback. Otherwise the run stays on its origin
and prints `CHOSEN ACCOUNT NOT USED` with the reason. `codex-use` makes the same
checks before it records a choice and changes nothing when one fails. Inside a
container a choice is neither read nor written.

`codex-exec.sh --move-thread` without `CODEX_HOME` asks for it for an
unrecorded thread while the choice is `secondary`, or when the choice changed
after the thread began. `codex-use status` prints the choice and each account's
mark: homes and times, never a token.

### Codex: an agent's own `codex exec`

In the agent image `codex` is `container/codex-wrapper.sh`: the real CLI for the
runner's own session, and the rotation shim from the skills mount for everybody
else, whatever provider the agent runs on. So `codex exec` goes through
`codex-exec.sh`. When the account is refused (limit reached, plan ended, login
refused) it tries the next `~/.codex-fallback-N` that is not resting, after
proving the preceding attempt took no action and the fallback dispatches the
same guard chain. The runner's session moves on for the same refusals
(`providers/codex-refusal.ts`) and both share one memory of the resting accounts
and one order (`providers/codex-accounts.ts`): round the ring from the account in
use, resting ones last. That memory starts with the host's marks
(`CODEX_RESTING_HOMES`), and it reports a spent account or a refused login to the
host. `codex app-server` from an agent's shell keeps to one account; like `codex
exec` it counts a headless level and has none of the agent's NanoClaw tools. The host
stages a peer's fallback as a bare credential, so the runner gives each one the
runtime home's config, generated guard chain and plugins under its own path
(`setupCodexFallbackRuntimes`); one it cannot build is left for the wrapper to
refuse. With no skills mount, plain codex runs.

### Codex: container logins

The default container ring uses `~/.codex-containers-primary` followed by
`~/.codex-containers-secondary`. An enrolled workgroup can put its own
container-only login first. A refresh rotates the refresh
token, so a login copied into a container, or shared with a host session, signs
every other holder out the first time one of them refreshes it.

The host session logins are one explicit list, from a plain directory listing (a path that cannot be inspected stays protected and never fails a spawn):

- `~/.codex`, `~/.codex-secondary` and `~/.codex-host-secondary`;
- every other `~/.codex*` directory outside the reserved container login homes.

Nothing else is enforced. A `CODEX_HOME=` in a systemd unit or drop-in (`/etc/systemd/system`, `/run/systemd/system`, `/etc/systemd/user`, `~/.config/systemd/user`), in `~/.config/environment.d`, or in the host process's environment that does not begin with a listed home is logged at boot, after `.env` is loaded (`A CODEX_HOME outside the host Codex home list`, with the file and line number only, never the line itself, which may carry other secrets). That home has no mount or duplicate-login protection: keep host logins under a `~/.codex*` name.

Each one, and the real target file of its `auth.json` (the file, not its directory), is protected. A spawn refuses a container login that is the same file, or carries the same refresh token, as any of them.

Each login home keeps its `auth.json` alone in `credential/`, with the home's
own `auth.json` a relative link to it:

```
~/.codex-containers-primary/
  auth.json -> credential/auth.json
  credential/          (0700; mounted read-write at /home/node/.codex-logins/1)
    auth.json
    auth.lock          (created by Codex)
  .maintenance.lock    (host-owned lease; never mounted)
  ...                  (the rest of the home never reaches a container)
```

A container's Codex homes (`/home/node/.codex` on the first login,
`/home/node/.codex-fallback-1` on the second) are session-owned directories whose
`auth.json` and `auth.lock` link into the mounted credential directory. So every
container on a login refreshes one file, through Codex's rename-into-place save,
under one lock. Rollouts stay in the session's own homes.

Every spawn removes credential leftovers from the session's Codex homes before the session tree is mounted, whatever the provider. Those are:

- a copied `auth.json`;
- host-refresh temps (`.auth.json.refresh-*`);
- Codex's own save temps (`.auth-*`).

Only files and links by those names are removed; a directory named like one is left alone.

Session rescue archives leave the same files out.

**API key.** A provider=codex group whose primary login has never been signed in
(no home, or no `auth.json` anywhere in it, and at most the empty `credential/` a
first sign-in leaves when it stops before staging) runs on `OPENAI_API_KEY` when the
host has one, as before container logins: no login is mounted and its Codex home
has no `auth.json`. Without a key it is refused, naming the fix. That is judged
under the login's lease, so a first sign-in still running makes the spawn busy, not
refused.

**Admission.** No mount may reach a host Codex path. The final mount set of every
spawn is checked, and `src/modules/mount-security/` refuses an additional mount
unconditionally when it is, sits inside, contains (`/` included) or aliases a
protected path. The managed ring can mount a login's `credential/`. For a
workgroup login, that mount is allowed only in its own workgroup's primary slot.

**The maintenance lease.** `<home>/.maintenance.lock` is an `flock`. A spawn
takes it **shared** while it checks that login and keeps it until `docker ps` lists
its container running (or the launch fails), so a re-login's drain always sees it.
Spawns hold it side by side. A migration and a re-login take it **exclusive**. A
spawn never waits on it: a fallback or peer login whose lease is busy is skipped
for that spawn, and a provider=codex spawn whose primary is busy is deferred to the
sweep (logged, no owner alert), so a re-login never ties up shared spawn capacity.
A lease file that cannot be opened is an `Unsafe codex login` refusal like any
other.

**Migration.** A freshly logged-in home (a plain `auth.json`, no `credential/`),
or one with a re-login's install left staged, is changed by the first spawn that
needs it, under the lease held exclusive, and only once no running container
mounts any part of the home (structured `docker inspect`). The file gets a second
name under `credential/` (a hard link, so no token byte is read or rewritten),
then the home's own name is swapped atomically for the link, and each directory
change is fsynced. Both steps are logged. A settled home is only checked, never
changed: its `auth.json` must be exactly the link `credential/auth.json`, and
every entry in `credential/` a regular file (an entry that vanishes while it is
checked, a Codex save temp, is ignored). The login is read once, through a
no-follow, non-blocking descriptor that must be a regular file under 1 MiB holding
a ChatGPT sign-in (access and refresh tokens) or an API key; `{}` is refused.

Every check runs before the first change. Any other shape is refused with an
`Unsafe codex login …` error that names the fix. The refused shapes:

- no login at all;
- a link anywhere but `credential/auth.json`;
- two different logins in the two places;
- a second hard link;
- a non-regular entry in `credential/`;
- a file that is not a Codex login;
- a sign-in shared with a host session;
- a container still mounting the home during a move.

A refused primary fails a provider=codex spawn, a refused fallback is skipped with
a warning, and a Claude or OpenCode container gets no Codex login (a malformed
login never fails their spawn). Each refusal is also sent to the owner once
(`Codex container login refused: <home>`), since a failed spawn otherwise only
logs and retries.

**Signing a container login in again.** Use
`pnpm exec tsx scripts/codex-container-login.ts <primary|secondary|workgroup:ID> [--device-auth]`.
It takes the lease exclusive, waits for every running container that mounts the
login to exit, and finishes any install a crash left staged. Then it runs `codex
login` (file store) in a scratch home inside the login home. It validates the new
`auth.json` (a single regular file, a ChatGPT sign-in, not a host session's) and
the destination's layout, but never reads the old login: a broken old login, or
one that duplicates a host sign-in, is exactly what it replaces. It stages the new
file in `credential/`, makes the home's `auth.json` the link, writes a new
`.login-generation` and only then renames the staged file over
`credential/auth.json`. An interruption at any point leaves the old login or a
staged one that the next run (or spawn) finishes. Never run
`CODEX_HOME=~/.codex-containers-… codex login`: it unlinks the home's link,
revokes the old grant and writes a second login that the next spawn refuses.
The lease is held at most `NANOCLAW_CODEX_LOGIN_LEASE_SEC` (default 15 minutes),
the wait for containers included. Its holder runs in its own session, so a
suspended sign-in (Ctrl-Z) still loses it at the limit and Codex spawns resume;
on resuming, the script kills `codex login` and installs nothing. A login whose
containers take longer than that to exit needs a longer limit or a retry. A run
removes any `.relogin-*` scratch home a killed run left behind.
Inside a container, the `codex` shim refuses `codex login` and `codex logout` on a
home linked to a shared container login (`codex login status` still works), since
either would revoke the grant every other container on that login uses.

#### Give a workgroup its own primary

From the host NanoClaw checkout with this feature deployed, sign in with the
workgroup's ChatGPT account. Substitute the exact lowercase workgroup slug for
`example-retail`. It must start with a letter and use only lowercase letters,
digits and hyphens.

```bash
pnpm exec tsx scripts/codex-container-login.ts workgroup:example-retail --device-auth
```

The login tool sets the device flow's `CODEX_HOME` to a scratch directory
inside the selected home and installs the sign-in under the maintenance lease.
The helper writes `ring.json` atomically and reports enrollment after it is in place.
The default ring uses the workgroup login first, then the shared primary and
secondary. Add `--workgroup-only` to enroll without shared fallbacks. A re-login keeps
an existing ring policy. Use `--replace-ring` to write the policy selected by
the command, with `--workgroup-only` for a workgroup-only ring or without it for the
default. The policy also supports an explicitly ordered list of shared slots.
Changes take effect at the next spawn. The ring also applies to provider
fallbacks to Codex and to peers that are already eligible for Codex. Wiki
sessions keep their single-login policy and use the workgroup primary when
enrolled. Legacy `container.json.codexAuthFallbacks` is ignored. An enabled
workgroup whose sign-in is missing or refused gets the existing primary-login
refusal behavior and owner alert. Codex spawns wait for a busy workgroup primary
to become available. A peer that spawns during the lease starts without Codex.
The shared logins are available for rotation after the primary is admitted.
The host hook updater skips the dedicated workgroup home. Each container builds
and verifies its own Codex config and hook trust through the usual staging path.
Managed host Codex commands refuse a workgroup login selected via `CODEX_HOME`.
The host configuration scan flags such a setting. When native container Codex
reports a refused sign-in, the owner receives an alert tied to that login even
if a shared fallback completes the turn.

For verification, send a Codex turn in a fresh non-wiki session. In the NanoClaw host log,
`Workgroup Codex login staged` records the session ID, which account home each
container slot uses, and the initial slot. Check actual account use in
`data/v2-sessions/<agent-group-id>/<session-id>/outbound.db` after the turn.

```bash
pnpm exec tsx scripts/q.ts "data/v2-sessions/$group_id/$session_id/outbound.db" \
  "SELECT DISTINCT account, credential_set, subscription_type FROM rate_limit_samples
   WHERE credential_set LIKE 'codex:%' AND account IS NOT NULL;"
```

Match the account ID to the workgroup login. The initial slot is
`codex:.codex` unless an earlier account is already marked exhausted, and
additional slots indicate rotation. An empty query means account use is
unverified. To restore the shared ring on future spawns, move `ring.json`
aside. Keep this home out of host Codex configuration.

**Cutover.** A container started before this layout keeps its old mounts (a host
login file-bound in, or a session copy) until its own next spawn. Nothing stops it
early: in-flight work is never interrupted. The `codex-login-cutover` sweep duty
lists this install's containers (bounded at 60 s) and reads their mounts from
structured `docker inspect` every 10 minutes. It checks each for a host-login bind
and for credential leftovers in the session tree it mounts at `/workspace`, and
logs a verdict: clear, stragglers, or unknown when the listing fails or times out,
or a record is missing. While the verdict is not clear, it DMs the owner, naming
each container and its last heartbeat. The DM goes a day before the next host
login falls due for refresh (its access token's expiry less five minutes;
advisory, since a 401 refreshes earlier), or at once when no host login shows a
future refresh time; the refresh time is read before the check, so a slow check
cannot carry a finding past it. Confirmed stragglers alert at once, once per
window for each container, so one confirmed later still alerts. An `unknown`
verdict that confirms none alerts once per window, and only on the third in a
row, checked again on the next sweep ticks, or at once within 45 minutes of the
refresh. The count of unknowns in a row is kept on disk beside the alerts sent,
so a host restart does not reset it. Every one is logged at WARN with its cause.

**Quota reports.** Each spawn gives every login it mounts a fresh login id
(`NANOCLAW_CODEX_LOGIN_IDS`, keyed by Codex home), bound to the login's current
sign-in generation (`<home>/.login-generation`, rewritten by every install), and
the container quotes it on `codex_account_exhausted`. Only an id issued to that
session for the current sign-in marks a login, and a mark lapses when the login is
signed in again. Owner alerts and quota reports resolve the same binding. The
host retains the most recent 10,000 bindings in its central DB, so a container
adopted after a host restart can keep reporting with the IDs it received at spawn.
IDs issued before this migration have no persisted binding.

### Claude: skipping a slot whose account is spent

A Claude container rotates its OAuth ring on a refused turn, but a fresh
container used to start on the primary even while its account sat at the
weekly wall, so every new session spent its first turn on a refusal. When a
slot is refused at an account-wide window (`five_hour` or `seven_day`; a
model-scoped window leaves the account serving other models), the runner
reports it (`claude_account_exhausted`, with the window's `resetAt`), and the
host tells later containers that forward that token which slots are marked
(`CLAUDE_SPENT_SLOTS`).

An account the API turns away is skipped the same way: its plan ended or a
payment is past due (any 402), it is on hold or must be verified, its
organization is disabled, or its credit balance is empty. No reset comes with
such a refusal, so the mark lasts an hour; containers that start after it try the account again, and
a refusal renews the mark. A group parked on its fallback comes back only when
that window ends. The runner reads the refusal from the CLI's structured error
first and from its wording only where there is nothing else (`isAccountRefusal`,
`claude-review-classification.ts`). When every account is turned away and no
fallback is declared, chat gets one sentence saying so.

The session also records, in its own `session_state`, each token it was
refused on (by the same hash the host's marks use) and when it is usable again:
the reported reset (capped at a week), or an hour from the refusal when none
was reported. A server overload records nothing, and a token that serves a turn
drops its record. A respawned container starts on the first slot in ring order
that is neither marked by the host nor still inside its recorded time, so a
session that rotated off slot 1 goes back to it once slot 1's limit has reset;
when every slot is held, the host's marks alone decide. A running container
never moves back on its own, but when its account is refused it moves on in the
same order, so it passes an account that a `claude -p` in the container found
spent. Because the record is
keyed by token rather than slot name, a token replaced in `.env` (which the next
spawn picks up) starts with no refusal held against it.

The mark is keyed by a hash of the token, so groups that share a token share
the mark. It lasts until the reported reset, at most a week, or an hour when
none was reported. It lives in host memory (`src/claude-accounts.ts`), and a
wrong or lost mark costs one refused turn, after which the runner rotates as
before. Each rotation posts a status row (`Claude credential rotating (…) →
slot N/M`, or `Claude account was turned away, so another one is used → slot
N/M`). When an account was turned away, the host's log line for the mark names the
slot and carries the CLI's own sentence. A retry after a refusal that came before any tool call omits the
instruction to check for side effects, since there are none.

An app-server that does not answer `initialize` within 30 seconds is replaced
once before the turn fails, because that failure reaches rung 3 and moves the
whole group to its fallback provider for 15 minutes.

An app-server that answers `initialize` but not `thread/resume` (60 seconds) is
stuck on that one saved conversation, not out of service. The runner treats it
like a thread Codex no longer knows: it drops the saved thread id, replays the
turn on a fresh Codex thread with a recap of the chat, and tells the agent its
conversation memory was reset and to catch up from the thread and its durable
notes. No `provider_unavailable` is reported. If the fresh thread fails too,
that failure walks the ladder as usual.

### What the user sees

When rung 2 succeeds, one line says so — the turn was answered by a different
model than the one pinned, and nothing else in the transcript reveals that:

> ⚙️ claude-fable-5-1[1m] is out of quota — ran this turn on the group's default
> model instead. Its window resets Sep 24, 12:00 PM. The pin is cleared; re-pin
> with `-m claude-fable-5-1[1m]` when you want it back.

A **sticky** pin is cleared, so the rest of the session stops paying that
recovery on every message. A one-off `-m` is not (there is nothing stored to
clear, and the line says nothing about re-pinning).

## Coming back

Normally: nothing. The window in `provider_health` ages out and the next spawn
returns to the primary — no cron, no probe, no operator action. Cooldowns
escalate on the failure streak (15m → 30m → 1h → … → 6h cap). Only a completed
turn clears the streak: the runner reports its first answered turn per
container (and again after any outage it reported) as `provider_turn_completed`,
and the host clears that provider's window and streak when they predate the
turn. A spawn that picks the primary clears nothing, because the primary has
not answered yet.

A container already running on the fallback does not wait for its next spawn.
A busy thread can keep one container alive for a day, long past the window, so
the host sweep restarts it once the primary has no availability window (the
`provider-fallback-return` duty, `src/modules/sweep-provider-return/`). It acts
only between turns — nothing due, no claim, no provider call and no
continuation turn in flight, re-read in the same mailbox window as the restart's
wake row. As with every sweep kill, a turn that starts in the moment between
that read and the kill is cut off; its claimed message is reset and retried on
the fresh container. It runs after provider self-heal in the same
exclusive chain, so a container self-heal restarts is not restarted twice. The
fresh container wakes on an `on_wake` row telling the agent why it was
restarted and that, back on the primary, its conversation memory does not cover
the fallback period. Only when the primary completes that turn does the thread
get one line, posted by the runner:

> ⚙️ claude is available again — this thread has moved back from codex.

A return whose first turn fails says nothing in the thread. The sweep tells a fallback container
from a primary one by the `NANOCLAW_PROVIDER_FALLBACK_APPLIED` marker in the
container's own env, so an adopted container started by an earlier host is
judged the same way.

If the primary is still failing, that turn re-records the outage and the
session goes back to the fallback. The streak keeps growing across these
returns, so an outage with no measured reset costs a busy fallback session one
restart and one failing turn after 15m, then 30m, 1h and so on up to the 6h
cap, and no thread line; a quota window with a measured reset holds the session
on the fallback until that reset.

**The operator override.** Typing `-m <a primary-provider model>` while the
session is serving from the fallback now asks for the primary back. The
container cannot route itself — the provider is chosen at spawn, from
`provider_health`, which only the host writes — so the request travels as a
`provider_retry_primary` row; the host clears that group's window, resets the
failure streak, and respawns the session.

Only a **freshly typed** `-m` does this. The same pin read out of
`session_state` on every later turn is not a request for anything, and would
otherwise hold the group in a re-probe loop for the whole window.

If the primary really is still spent, the cost is one failing turn: the outage is
re-recorded from 15m and the session goes straight back to the fallback. The
override keeps resetting the streak because it is a typed, one-off request: the
pending `-m` is claimed once, so it cannot drive a loop on its own.

## Where it lives

| Piece                               | File                                                       |
| ----------------------------------- | ---------------------------------------------------------- |
| Rungs 1–3, the chat lines           | `container/agent-runner/src/poll-loop.ts`                  |
| Answered-turn report, return line   | `container/agent-runner/src/provider-turn-completed.ts`    |
| Codex resume timeout → fresh thread | `container/agent-runner/src/providers/codex-app-server.ts` |
| Availability windows, backoff       | `src/db/provider-health.ts`                                |
| Spawn-time routing decision         | `src/provider-fallback.ts`                                 |
| Return of a live fallback session   | `src/modules/sweep-provider-return/index.ts`               |
| `provider_unavailable` handler      | `src/modules/provider-fallback/handler.ts`                 |
| `provider_retry_primary` handler    | `src/modules/provider-fallback/retry-primary.ts`           |
| `provider_turn_completed` handler   | `src/modules/provider-fallback/turn-completed.ts`          |
| `codex_account_exhausted` handler   | `src/modules/provider-fallback/codex-account.ts`           |
| Spent Codex accounts, start pick    | `src/codex-accounts.ts`                                    |
| `claude_account_exhausted` handler  | `src/modules/provider-fallback/claude-account.ts`          |
| Spent Claude accounts, start pick   | `src/claude-accounts.ts`                                   |

The three provider actions are session-scoped and act only on the reporting
session's own agent group: one records a window, the other two clear one.
`codex_account_exhausted` accepts only a Codex home mounted into the reporting
group, and its mark reaches every group that mounts the same host account.
`claude_account_exhausted` accepts only the fingerprint of a token the
reporting group still forwards, and its mark reaches every group that forwards
the same token.
