# agy login

Every agy group, and every `agy --print` an agent of another provider runs, uses one Google account kept for agy alone.
The host holds agy's own login file, every spawn copies it into that session's `~/.gemini`, and agy refreshes its
tokens there itself. Code: `src/providers/agy-login.ts` (the login), `src/providers/agy.ts` (the copy at spawn).

## The exception

Credentials otherwise live only in the OneCLI vault and never inside a container. This login is the one exception,
decided by the owner on 2026-12-01: the account exists for agy and nothing else, so a container holding its full
`cloud-platform` grant reaches only what that account owns, while a host-side refresher with two injected bearers was
one more thing to keep from breaking. The owner also confirmed that the account has no Google Cloud access (no
projects, no roles). On 2026-12-24 the owner extended it to every agent container, so that any agent can run agy
headless. Any process in any agent container can read the copy; that is the accepted cost. The exception covers this
login only. It is not a pattern for any other credential. agy signs in to Google itself: its login never sits behind a
proxy that answers for it, a relay or an API shim, which Google forbids.

## Where it lives

- **Host:** `data/agy-login/.gemini/antigravity-cli/antigravity-oauth-token`, in the format agy writes for itself. A
  spawn refuses a file open beyond mode 0600, or a directory from `data/agy-login` down open beyond 0700.
- **Each session:** `data/agy-login/sessions/<session-id>/antigravity-oauth-token`, 0600 in 0700 directories, written
  again from the host file at every spawn, owned by the user the container runs as (the host user under `--user`, else
  the image's uid 1001; a uid-1000 host with the default image is unsupported and its agy spawns are refused with that
  reason). Only that session's container binds it, over `~/.gemini/antigravity-cli/antigravity-oauth-token`; the
  session directory holds only the empty mountpoint, so session mounts, rescue archives and moves never carry it. The
  copy is deleted when the container exits, when a spawn fails, and at host boot for a container that ended meanwhile.
- **Who gets none:** another provider's container that is spawned without the command guard (a wiki actor's, or any on a
  host without bootstrap), and one on a host with no login, or with one the host refuses to read (logged as `agy login omitted from container`; that spawn goes on).
- **Never copied further:** no additional mount may reach `data/agy-login` (`src/modules/mount-security/index.ts`), and
  the host backup (`scripts/host-backup.ts`) leaves it out, matched on the configured path and, while the data directory
  keeps the name `data`, on its real path.
- **Network:** agy's calls go through the OneCLI gateway like any container's, trusting its CA; nothing is injected on
  agy's hosts. A group with a GCP service-account key bypasses the gateway for `googleapis.com`, agy's API included, as
  every provider does.

## `agy` in another provider's container

`agy --dangerously-skip-permissions --print "<prompt>"` starts cold. Its `~/.gemini` is emptied at every spawn and holds
the login and the command guard, but no instructions, memory or MCP servers of the group: agy gets its prompt, the
directory it runs in and the container's plugin skills (`~/.agents/skills`), as `codex exec` does. In an agy group's
container it runs on that group's own `~/.gemini`, in a new conversation. agy takes whatever follows `--print` as the
prompt, so the prompt goes right after it.

In every container `agy` is a launcher (`container/agy-wrapper.sh`) around the binary. It refuses in one line where
there is no login, or where the guard would not cover the run: a workspace `hooks.json` at or above the directory or an
`--add-dir`, which can switch the guard off; `--agent`, whose definition can leave the hooks out; and remote sessions.
An agent that starts the binary by its own path skips that check, not the guard itself. The launcher
also puts `--print --dangerously-skip-permissions "<prompt>"` in the order agy takes.

## Logging in

In a host terminal, as the account kept for agy (paste the code back when asked):

```bash
umask 077 && mkdir -p <install>/data/agy-login && HOME=<install>/data/agy-login AGY_CLI_DISABLE_AUTO_UPDATE=true agy acp --login
```

The next agy spawn copies the new login. A running container keeps its copy until it restarts
(`ncl groups restart --id <group>`).

## Refresh and revocation

- **No rotation.** Refreshing this grant returns no new refresh token, and agy keeps the refresh token it was given when
  it refreshes a copy, so every copy stays valid and copies never race each other.
- **What ends it.** Google stops honoring a refresh token when the account revokes agy's access, when the token goes six
  months unused, or when the account holds more than 100 refresh tokens for agy's OAuth client: every new agy login
  with the account mints one and the oldest is dropped without notice. Keep agy logins with this account to this host.
- **What happens then.** agy fails its first turn with `authentication failed or timed out`; in the stream-json mode the
  runner uses it does not wait for a code. The runner reports `provider_login_refused`, the host pages the owner with
  the login command (once per login file), and a group with a `providerFallback` moves to it for the usual back-off.
  A missing or unreadable host file refuses every agy spawn, paged once with the same command.

## Moving off the host-side refresher (deploy runbook, one time)

An install that imported agy logins with the retired `ncl integrations add-agy` holds the grant in `data/mcp-oauth/` and
two OneCLI bearers per login. Until step 4, a new spawn of a group that declares those bearers still carries them,
refreshed as before; that window of minutes is accepted. The renewal pages watch those rows like any integration
(`src/modules/mcp-oauth/alerts.ts`), once per state, until step 4 removes them: a row whose grant Google revokes moves
to `needs_login` and pages needs_login and expired; a row that merely stops renewing pages expired, overdue and failing.
So run steps 2 to 5 right after the restart.

1. **Restart only when no agy container runs:** `docker ps --format '{{.Names}}'` shows none for an agy group.
2. **Let the host seed the login:** the first agy spawn writes the host file from the imported main row's refresh token
   if it does not exist (`seedAgyLoginFromLegacyGrant`). With several imports it takes the one
   `NANOCLAW_AGY_FLEET_LOGIN` names, and refuses if that import or its bundle is missing, or if any imported agy bundle
   is unreadable. It never replaces a login that appears meanwhile. Send any agy group a message.
3. **Verify the host file reads:** that group replies; `logs/nanoclaw.log` has `agy login seeded from the imported
   grant`; `logs/nanoclaw.error.log`, where the warn-level spawn refusal lands, has no `agy refused to start` since the
   restart (`pnpm exec tsx scripts/log-window.ts --since <restart time> --match 'agy refused to start'` reads both);
   `stat -c '%a' data/agy-login/.gemini/antigravity-cli/antigravity-oauth-token` prints `600`; and, since this first
   live spawn is the check for any other token state agy writes under its `~/.gemini` (which the session tree holds;
   the evidence so far covers only the bound file), `rg -l refresh_token data/v2-sessions/<group>/<session>/agy` lists
   no file. Stop here if any check fails: the imported grant is still the only copy.
4. **Remove each imported row**, listed by
   `pnpm exec tsx scripts/q.ts data/v2.db "SELECT name FROM mcp_oauth_integrations WHERE redirect_uri = 'https://antigravity.google/oauth-callback'"`:

   ```bash
   ncl integrations remove --name <name> --delete-secret
   ```

   It drops the bearer from the owning group's `container.json` and its workgroup before deleting it, and refuses,
   changing nothing, while another group or workgroup still declares it. Check: the query above returns no rows.
5. **Check a fresh spawn answers on the login alone:** restart an agy group (`ncl groups restart --id <group>`) and send
   it a message. It replies, and `logs/nanoclaw.error.log` has no `agy refused to start` since step 4.
6. **Delete `NANOCLAW_AGY_FLEET_LOGIN` from `.env`:** nothing else reads it. The `<group>-agy` and
   `<group>-noslack-agy` OneCLI agents are no longer used by any spawn and can be deleted.
